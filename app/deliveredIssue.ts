// Issue left open after its feature run delivered (issue #1511).
//
// nanobpm/nano-bpm issue 3399's run opened ONE PR covering its full scope; the PR merged, but its body
// said "Part of" (the #1108 scope rule keeps partial deliveries from closing issues), so the issue
// stayed OPEN. A readiness gate on another run probed 3399 for `closed`, timed out, escalated with the
// generic timeout text, and sat there until an operator closed 3399 by hand a day later.
//
// The failure class is "a feature run reaches its terminal state, every PR it opened merged, and its
// issue is still open — with nothing left running that will ever close it". This module is the ONE
// implementation of:
//   • the terminal check the feature run makes after it settles (`checkDeliveredIssue`),
//   • the close-with-evidence the run performs when the scope classifier judges the delivery complete
//     (`closeDeliveredIssue`), and the note it posts when an operator names the remaining scope,
//   • the escalation question raised on that run otherwise (`issueOpenAfterDeliveryQuestion`), and
//   • the readiness-gate wording that says when a gate's target issue has no live run, linking the
//     target run's open escalation when there is one (`readinessTargetNote`).
import type { DataLayer } from "@nanobpm/urban";
import type { Rest } from "./deliveryPrecheck.ts";
import { parsePr } from "./prParse.ts";
import { handleOfIssueStateCommand } from "./readiness.ts";

/** The user-task element id (feature.bpmn) a run parks on when its issue is still open after every PR it
 *  opened merged and the scope classifier did not judge the delivery complete. Human-only. */
export const ISSUE_OPEN_AFTER_DELIVERY_ELEMENT = "issue-open-after-delivery";

/** Hidden marker on the close-with-evidence comment, so a retried job never posts it twice. */
export const DELIVERED_ISSUE_CLOSE_MARKER = "<!-- nano-workforce:delivered-issue-close -->";
/** Hidden marker on the operator's remaining-scope note. */
export const DELIVERED_ISSUE_REMAINING_MARKER = "<!-- nano-workforce:delivered-issue-remaining -->";

const rec = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The outcome of the terminal check. `open-after-delivery` only when the issue is an OPEN issue (not a
 *  PR) and the run opened at least one PR and EVERY one of them merged. */
export interface DeliveredIssueCheck {
  readonly state: "none" | "open-after-delivery";
  /** Canonical URLs of the run's merged PRs (empty unless `open-after-delivery`). */
  readonly prUrls: readonly string[];
}

/** Read GitHub: is `repo#issueNumber` still open while every PR in `prKeys` merged? An unparseable PR key,
 *  an unmerged PR, an empty PR list, or a closed issue all answer `none` (nothing to settle). Read errors
 *  propagate so the durable job retries instead of silently skipping the check. */
export async function checkDeliveredIssue(rest: Rest, repo: string, issueNumber: number, prKeys: readonly (string | null | undefined)[]): Promise<DeliveredIssueCheck> {
  const none: DeliveredIssueCheck = { state: "none", prUrls: [] };
  const prs = prKeys.map((k) => parsePr(k)).filter((p) => p !== null);
  if (prs.length === 0 || prs.length !== prKeys.filter((k) => typeof k === "string" && k.trim() !== "").length) return none;
  const issue = rec(await rest("GET", `repos/${repo}/issues/${issueNumber}`));
  if (!issue || issue.pull_request || str(issue.state) !== "open") return none;
  const urls: string[] = [];
  for (const pr of prs) {
    const pull = rec(await rest("GET", `repos/${pr.repo}/pulls/${pr.number}`));
    if (!pull || (pull.merged !== true && !str(pull.merged_at))) return none;
    urls.push(pr.url);
  }
  return { state: "open-after-delivery", prUrls: urls };
}

/** Split the newline-joined `deliveredPrs` process variable (message/variable payloads stay scalar). */
export function splitDeliveredPrs(v: unknown): string[] {
  return str(v)
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** The escalation question raised on the run (never blank). */
export function issueOpenAfterDeliveryQuestion(issueKey: string, prUrls: readonly string[]): string {
  const prs = prUrls.length > 0 ? prUrls.join(", ") : "(none recorded)";
  return `Issue ${issueKey} is still open after its run delivered PRs ${prs}; close it or name the remaining scope.`;
}

async function hasComment(rest: Rest, repo: string, n: number, marker: string): Promise<boolean> {
  const list = await rest("GET", `repos/${repo}/issues/${n}/comments?per_page=100`);
  return Array.isArray(list) && list.some((c) => str(rec(c)?.body).includes(marker));
}

async function postOnce(rest: Rest, repo: string, n: number, marker: string, body: string): Promise<void> {
  if (await hasComment(rest, repo, n, marker)) return;
  const posted = await rest("POST", `repos/${repo}/issues/${n}/comments`, { body });
  if (posted === null || posted === undefined) throw new Error(`comment on ${repo}#${n} was not posted (no GitHub transport)`);
}

/** The close-with-evidence comment body. */
export function deliveredIssueCloseBody(prUrls: readonly string[], reason: string | null, by: "classifier" | "operator"): string {
  const who = by === "classifier" ? "the scope classifier judged the delivery complete" : "an operator confirmed the delivery is complete";
  return [
    DELIVERED_ISSUE_CLOSE_MARKER,
    `Closing as completed: every PR this issue's feature run opened has merged, and ${who}.`,
    "",
    ...prUrls.map((u) => `- ${u}`),
    ...(reason?.trim() ? ["", reason.trim()] : []),
  ].join("\n");
}

/** Post the evidence comment (idempotent) and close the issue as completed. */
export async function closeDeliveredIssue(rest: Rest, repo: string, n: number, prUrls: readonly string[], reason: string | null, by: "classifier" | "operator"): Promise<void> {
  await postOnce(rest, repo, n, DELIVERED_ISSUE_CLOSE_MARKER, deliveredIssueCloseBody(prUrls, reason, by));
  const closed = await rest("PATCH", `repos/${repo}/issues/${n}`, { state: "closed", state_reason: "completed" });
  if (closed === null || closed === undefined) throw new Error(`closing ${repo}#${n} did not happen (no GitHub transport)`);
}

/** Record the operator's remaining-scope answer on the issue (idempotent per answer text). */
export async function noteRemainingScope(rest: Rest, repo: string, n: number, prUrls: readonly string[], note: string): Promise<void> {
  const body = [
    DELIVERED_ISSUE_REMAINING_MARKER,
    `This issue stays open after its feature run delivered ${prUrls.join(", ") || "its PRs"}. Remaining scope, per the operator:`,
    "",
    note.trim(),
  ].join("\n");
  if (await hasComment(rest, repo, n, body)) return;
  const posted = await rest("POST", `repos/${repo}/issues/${n}/comments`, { body });
  if (posted === null || posted === undefined) throw new Error(`comment on ${repo}#${n} was not posted (no GitHub transport)`);
}

/** What the settle step does, decided purely from the classifier verdict and the operator's answer. An
 *  operator answer always wins over the classifier. */
export type SettleAction = { kind: "close"; by: "classifier" | "operator" } | { kind: "remaining"; note: string } | { kind: "escalate" };

export function decideSettle(input: { complete?: unknown; resolution?: unknown; note?: unknown }): SettleAction {
  const resolution = str(input.resolution).trim();
  if (resolution === "close") return { kind: "close", by: "operator" };
  if (resolution === "remaining") {
    const note = str(input.note).trim();
    // A "keep open" answer without naming the remaining scope is not an answer: ask again.
    return note ? { kind: "remaining", note } : { kind: "escalate" };
  }
  if (input.complete === true) return { kind: "close", by: "classifier" };
  return { kind: "escalate" };
}

// ── Readiness-gate wording (issue #1511) ─────────────────────────────────────────────────────────

/** The `owner/repo#N` issue handle a readiness probe waits on to close, or null for any other probe. */
export function gateTargetHandle(probe: unknown): string | null {
  const p = rec(probe);
  if (p?.kind !== "command") return null;
  return handleOfIssueStateCommand(str(p.target));
}

/** What the app knows about a gate's target issue. */
export interface GateTargetState {
  readonly handle: string;
  /** A feature run for the target is still live in the engine. */
  readonly liveRun: boolean;
  /** The open `issue-open-after-delivery` escalation on the target's run, if any. */
  readonly openEscalation?: { readonly userTaskKey: string; readonly url?: string | null } | null;
}

/** The sentence appended to a readiness-gate timeout escalation about its target issue, or null when the
 *  target has a live run with nothing to say (the generic timeout text then stands). */
export function readinessTargetNote(t: GateTargetState): string | null {
  if (t.openEscalation) {
    const where = t.openEscalation.url ? ` (${t.openEscalation.url})` : "";
    return `Target ${t.handle} is still open after its run delivered: answer that run's "issue still open after delivery" escalation, task ${t.openEscalation.userTaskKey}${where}, to release this gate.`;
  }
  if (t.liveRun) return null;
  return `Target ${t.handle} has no live run, so this gate is unsatisfiable until someone acts: close ${t.handle}, start a run for it, or abandon this gate.`;
}

/** Compose the readiness question with the per-target notes (the base text is kept first). */
export function withReadinessTargetNotes(base: string, notes: readonly (string | null)[]): string {
  const extra = notes.filter((n): n is string => typeof n === "string" && n !== "");
  return extra.length === 0 ? base : [base, ...extra].join("\n\n");
}

// ── Poller pass: start one settle instance per merged run incarnation ──────────────────────────────

/** The BPMN process id the poller starts (resources/processes/issue-delivery-settle.bpmn). */
export const ISSUE_DELIVERY_SETTLE_PROCESS_ID = "issue-delivery-settle";
/** Transient claim held between the CAS and `createInstance`, so a concurrent pass never double-starts. */
export const ISSUE_SETTLE_CLAIM = "starting";

export interface MergedRunRow {
  feature_key: string;
  repo: string;
  issue_number: number;
  pr_key: string | null;
  /** The run incarnation's engine key — the settle is once per incarnation. */
  process_key: string;
}

/** The `issue-delivery-settle` start variables (the `IssueDeliverySettleStartIn` envelope). */
export interface IssueSettleStart {
  featureKey: string;
  repo: string;
  issue: string;
  issueNumber: number;
  prKey: string;
  agentSlaTimeout: string;
}

/** Seams for {@link pollDeliveredIssueSettle} (unit-testable). `listMerged` returns only incarnations with
 *  no `feature_issue_settles` row; `claim` inserts that row (false when another pass won). */
export interface DeliveredIssuePassDeps {
  listMerged: () => Promise<readonly MergedRunRow[]>;
  claim: (run: MergedRunRow) => Promise<boolean>;
  start: (variables: IssueSettleStart) => Promise<string>;
  install: (run: MergedRunRow, key: string) => Promise<void>;
  release: (run: MergedRunRow) => Promise<void>;
  agentSlaTimeout: string;
}

/** For every `merged` feature-run incarnation with no settle instance yet, start `issue-delivery-settle` (which reads
 *  GitHub and does nothing when the issue is already closed). Returns the feature keys started. */
export async function pollDeliveredIssueSettle(deps: DeliveredIssuePassDeps): Promise<string[]> {
  const started: string[] = [];
  for (const run of await deps.listMerged()) {
    if (!run.pr_key || !(await deps.claim(run))) continue;
    try {
      const key = await deps.start({
        featureKey: run.feature_key,
        repo: run.repo,
        issue: `${run.repo}#${run.issue_number}`,
        issueNumber: run.issue_number,
        prKey: run.pr_key,
        agentSlaTimeout: deps.agentSlaTimeout,
      });
      await deps.install(run, key);
      started.push(run.feature_key);
    } catch (err) {
      // Un-claim so the next pass retries instead of leaving the row parked on the claim forever.
      await deps.release(run);
      console.error(`[poller] issue-delivery settle ${run.feature_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return started;
}

/** Issue handles a readiness gate waits on, from its engine `readinessProbes` variable (raw JSON value as
 *  the variable search returns it). Unreadable/truncated → []. */
export function gateTargetsFromProbesVar(row: { value: string; isTruncated?: boolean } | undefined): string[] {
  if (!row || row.isTruncated) return [];
  let v: unknown;
  try {
    v = JSON.parse(row.value);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(gateTargetHandle).filter((h): h is string => h !== null))];
}

/** Issue handles (`owner/repo#N`) named in a delivery-graph wait escalation's rendered prompt. */
export function issueHandlesInText(text: string | null | undefined): string[] {
  if (!text) return [];
  return [...new Set(text.match(/\b[A-Za-z0-9][\w.-]*\/[\w.-]+#\d+\b/g) ?? [])];
}

// ── `feature_issue_settles` store (db/migrations/212) ────────────────────────────────────────────

/** Merged run incarnations with no settle row yet (an indexed anti-join, so the pass stays cheap). */
export function listUnsettledMergedRuns(data: DataLayer): Promise<MergedRunRow[]> {
  return data
    .open()
    .query<MergedRunRow>(
      `SELECT fr.feature_key, fr.repo, fr.issue_number, fr.pr_key, fr.process_key FROM feature_runs fr LEFT JOIN feature_issue_settles s ON s.feature_key = fr.feature_key AND s.run_process_key = fr.process_key WHERE fr.status = 'merged' AND fr.process_key IS NOT NULL AND s.feature_key IS NULL`,
      [],
    );
}

/** Claim an incarnation's settle once (INSERT OR IGNORE on the primary key). */
export async function claimIssueSettle(data: DataLayer, run: MergedRunRow, now = new Date().toISOString()): Promise<boolean> {
  const res = await data
    .open()
    .exec(`INSERT OR IGNORE INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at) VALUES (?, ?, ?, ?)`, [run.feature_key, run.process_key, ISSUE_SETTLE_CLAIM, now]);
  return res.changed > 0;
}

/** Install the started instance key over this pass's claim. */
export async function installIssueSettle(data: DataLayer, run: MergedRunRow, key: string): Promise<void> {
  await data
    .open()
    .exec(`UPDATE feature_issue_settles SET settle_key = ? WHERE feature_key = ? AND run_process_key = ? AND settle_key = ?`, [key, run.feature_key, run.process_key, ISSUE_SETTLE_CLAIM]);
}

/** Drop this pass's claim after a failed start so the next pass retries. */
export async function releaseIssueSettle(data: DataLayer, run: MergedRunRow): Promise<void> {
  await data
    .open()
    .exec(`DELETE FROM feature_issue_settles WHERE feature_key = ? AND run_process_key = ? AND settle_key = ?`, [run.feature_key, run.process_key, ISSUE_SETTLE_CLAIM]);
}

/** Settle instance key → feature key, for the Tasks-inbox subject link (claims and sentinels excluded). */
export async function issueSettleSubjects(data: DataLayer): Promise<Map<string, string>> {
  const rows = await data
    .open()
    .query<{ feature_key: string; settle_key: string }>(`SELECT feature_key, settle_key FROM feature_issue_settles WHERE settle_key NOT IN (?, 'pre-1511')`, [ISSUE_SETTLE_CLAIM]);
  return new Map(rows.map((r) => [r.settle_key, r.feature_key]));
}
