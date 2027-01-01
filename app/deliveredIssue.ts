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
import { type DeferredObserverDb, deferredClosedObserver, noteDeferredClosed } from "./deferredFollowUp.ts";
import { deliveredInto, issueReopenedAt, type Rest } from "./deliveryPrecheck.ts";
import { restMergeView } from "./github.ts";
import { classifyGithubError, UNREADABLE_GITHUB_RESPONSE } from "./githubTransient.ts";
import { trackingTargetFor } from "./instanceTracking.ts";
import { type DeliveryOwnerReaders, isLiveDeliveryOwner } from "./issueOwnership.ts";
import { parseIssue } from "./issueParse.ts";
import { isConfirmedMerged } from "./mergedTruth.ts";
import { parseFollowUpRefs, parseIssueMentions } from "./operatorFeedback.ts";
import type { Plan } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { handleOfIssueStateCommand } from "./readiness.ts";
import { isResolvableRepo } from "./repoEnvelope.ts";
import { serialSection } from "./serialTx.ts";

/** The user-task element id (feature.bpmn) a run parks on when its issue is still open after every PR it
 *  opened merged and the scope classifier did not judge the delivery complete. Human-only. */
export const ISSUE_OPEN_AFTER_DELIVERY_ELEMENT = "issue-open-after-delivery";

/** Hidden marker on the close-with-evidence comment. Deduplication matches the COMPLETE body (which names
 *  this delivery's PRs), so a retried job never posts it twice while a later delivery after a reopen still
 *  records its own evidence. */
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
  /** The follow-up issues the PR bodies name that the scope classifier may read ({@link followUpScopeRefs}). */
  readonly followUpRefs: readonly string[];
}

/** Thrown when GitHub gave no readable answer (no transport / a non-object body). It is ALWAYS retryable:
 *  the settle row already excludes this incarnation from future polls, so answering "nothing to settle"
 *  on an unreadable response would skip the settlement for good. */
export class DeliveredIssueUnreadableError extends Error {
  constructor(what: string) {
    super(`delivered-issue check: ${UNREADABLE_GITHUB_RESPONSE} for ${what} (no transport or malformed body); retrying`);
    this.name = "DeliveredIssueUnreadableError";
  }
}

/** `rest` with a response body that does not decode (truncated or non-JSON: a `SyntaxError`) reported as
 *  unreadable, so EVERY settlement call retries it. The generic classifier calls it permanent, which would
 *  park the settlement on a human over a blip. A retried write is safe: the comment is deduplicated and a
 *  close is re-read first. */
export function readableRest(rest: Rest): Rest {
  return async (method, path, body) => {
    try {
      return await rest(method, path, body);
    } catch (err) {
      if (err instanceof SyntaxError) throw new DeliveredIssueUnreadableError(`${method} ${path}`);
      throw err;
    }
  };
}

/** The only issue/PR `state` values GitHub returns; anything else is an unreadable body. */
const KNOWN_STATES: ReadonlySet<string> = new Set(["open", "closed"]);

/** Read GitHub: is `repo#issueNumber` still open while every PR in `prKeys` merged? An unparseable PR key,
 *  an unmerged PR, an empty PR list, or a closed issue all answer `none` (nothing to settle). Read errors
 *  — and an UNREADABLE response ({@link DeliveredIssueUnreadableError}) — propagate so the durable job
 *  retries instead of silently skipping the check. */
export async function checkDeliveredIssue(rest: Rest, repo: string, issueNumber: number, prKeys: readonly (string | null | undefined)[], deferredDb?: DeferredObserverDb): Promise<DeliveredIssueCheck> {
  const none: DeliveredIssueCheck = { state: "none", prUrls: [], followUpRefs: [] };
  const prs = prKeys.map((k) => parsePr(k)).filter((p) => p !== null);
  if (prs.length === 0 || prs.length !== prKeys.filter((k) => typeof k === "string" && k.trim() !== "").length) return none;
  const observedClosed = await deferredClosedObserver(deferredDb);
  const issue = rec(await rest("GET", `repos/${repo}/issues/${issueNumber}`));
  if (!issue) throw new DeliveredIssueUnreadableError(`${repo}#${issueNumber}`);
  // Fail closed on an unrecognised shape (e.g. `{}`): only a known state may answer "nothing to settle".
  if (!KNOWN_STATES.has(str(issue.state))) throw new DeliveredIssueUnreadableError(`${repo}#${issueNumber} (unrecognised state)`);
  if (issue.pull_request) return none;
  if (str(issue.state) !== "open") {
    await observedClosed(repo, issueNumber);
    return none;
  }
  const urls: string[] = [];
  const followUpRefs = new Set<string>();
  for (const pr of prs) {
    const pull = rec(await rest("GET", `repos/${pr.repo}/pulls/${pr.number}`));
    if (!pull || !KNOWN_STATES.has(str(pull.state))) throw new DeliveredIssueUnreadableError(pr.url);
    // The ONE REST merge normaliser: a contradictory read (`merged:false` + `merged_at`, `merged:true` on an
    // open PR) is UNKNOWN — retry it, never dispatch a close on an unconfirmed merge.
    const view = restMergeView({ merged: typeof pull.merged === "boolean" ? pull.merged : undefined, merged_at: typeof pull.merged_at === "string" ? pull.merged_at : null, state: str(pull.state) });
    if (view === null) throw new DeliveredIssueUnreadableError(`${pr.url} (contradictory merge signal)`);
    if (!isConfirmedMerged(view)) return none;
    urls.push(pr.url);
    for (const ref of followUpScopeRefs(str(pull.body), pr.repo, repo)) followUpRefs.add(ref);
  }
  return { state: "open-after-delivery", prUrls: urls, followUpRefs: [...followUpRefs] };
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

// ── Remaining scope covered by filed follow-ups (issue #2111) ─────────────────────────────────────

/** One piece of the issue's scope the merged PRs did not deliver, as the scope classifier named it. */
export interface RemainingItem {
  readonly item: string;
  /** The follow-up issue the classifier says carries the item (`owner/repo#N` or URL), if any. */
  readonly followUp: string | null;
}
/** A remaining item whose follow-up the app verified. */
export interface CoveredItem {
  readonly item: string;
  readonly url: string;
}
/** A remaining item nothing (verifiably) tracks, and why. */
export interface UncoveredItem {
  readonly item: string;
  readonly why: string;
}

const REMAINING_ITEM_MAX = 300;
const UNREADABLE_ITEM = "(the classifier returned an unreadable item)";

/** Parse the classifier's `issueRemainingItems`. Agent output is untrusted: anything malformed becomes an item
 *  with no follow-up (so it escalates), never a dropped item that would let the issue close. */
export function parseRemainingItems(v: unknown): RemainingItem[] {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) return [{ item: UNREADABLE_ITEM, followUp: null }];
  return v.map((raw) => {
    const r = rec(raw);
    // One line, no HTML comments: the text goes into a list item and must not carry a hidden marker.
    const text = (typeof raw === "string" ? raw : str(r?.item)).replace(/<!--|-->/g, "").replace(/\s+/g, " ").trim();
    if (!text) return { item: UNREADABLE_ITEM, followUp: null };
    // The follow-up stays as supplied: `parseIssue` validates it, and trimming first would turn a malformed URL valid.
    return { item: text.length > REMAINING_ITEM_MAX ? `${text.slice(0, REMAINING_ITEM_MAX - 1)}…` : text, followUp: str(r?.followUp) || null };
  });
}

/** Check every remaining item against GitHub. An item is covered only when its follow-up is a real issue other
 *  than the source, is referenced by a delivered PR's body or recorded in the run's follow-up ledger
 *  (`ledgerRefs`), and is open or closed as completed. Transient/unreadable reads throw (the job retries). */
export async function verifyRemainingItems(
  rest: Rest,
  issueKey: string,
  prUrls: readonly string[],
  items: readonly RemainingItem[],
  ledgerRefs: readonly string[],
): Promise<{ covered: CoveredItem[]; uncovered: UncoveredItem[] }> {
  const covered: CoveredItem[] = [];
  const uncovered: UncoveredItem[] = [];
  let declared: Set<string> | null = null;
  for (const { item, followUp } of items) {
    const ref = followUp ? parseIssue(followUp) : null;
    if (!ref || ref.planKey.toLowerCase() === issueKey.toLowerCase()) {
      uncovered.push({ item, why: "no follow-up issue" });
      continue;
    }
    declared ??= new Set([...(await declaredIssueRefs(rest, prUrls)), ...ledgerRefs.map((r) => r.toLowerCase())]);
    const why = declared.has(ref.planKey.toLowerCase())
      ? await followUpProblem(rest, ref.repo, ref.number)
      : "is not referenced by the delivered PRs or the run's follow-up ledger";
    if (why) uncovered.push({ item, why: `${ref.planKey} ${why}` });
    else covered.push({ item, url: ref.url });
  }
  return { covered, uncovered };
}

/** The issues a PR body names whose repos the scope classifier may read: every tracker reference
 *  (`Follow-up:` …), plus a plain mention in a repo of the issue's or the PR's owner. A mention of a third
 *  party's issue grants nothing, because broker scope also allows commenting there. */
function followUpScopeRefs(body: string, prRepo: string, issueRepo: string): string[] {
  const ownerOf = (ref: string): string => (ref.split("/")[0] ?? "").toLowerCase();
  const owners = new Set([ownerOf(prRepo), ownerOf(issueRepo)]);
  const tracked = parseFollowUpRefs(body, prRepo).map((r) => `${r.repo}#${r.number}`);
  return [...tracked, ...[...parseIssueMentions(body, prRepo)].filter((ref) => owners.has(ownerOf(ref)))];
}

async function declaredIssueRefs(rest: Rest, prUrls: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const url of prUrls) {
    const pr = parsePr(url);
    if (!pr) continue;
    const pull = rec(await rest("GET", `repos/${pr.repo}/pulls/${pr.number}`));
    if (!pull || !KNOWN_STATES.has(str(pull.state))) throw new DeliveredIssueUnreadableError(pr.url);
    for (const ref of parseIssueMentions(str(pull.body), pr.repo)) out.add(ref);
  }
  return out;
}

/** Why the follow-up cannot carry an item, or null when it can (open, or closed as completed). */
async function followUpProblem(rest: Rest, repo: string, n: number): Promise<string | null> {
  let issue: Record<string, unknown> | null;
  try {
    issue = rec(await rest("GET", `repos/${repo}/issues/${n}`));
  } catch (err) {
    const failure = classifyGithubError(err);
    if (failure.transient) throw err;
    return "could not be read";
  }
  if (!issue || !KNOWN_STATES.has(str(issue.state))) throw new DeliveredIssueUnreadableError(`${repo}#${n}`);
  if (issue.pull_request) return "is a pull request, not an issue";
  if (issue.state === "open" || issue.state_reason === "completed") return null;
  return `was closed as ${str(issue.state_reason).replace(/_/g, " ") || "an unknown reason"}`;
}

/** The follow-ups harvested from the delivered PRs (the run's follow-up ledger, app/followUps.ts). */
export function ledgerFollowUpRefs(db: { all<T>(sql: string, params?: unknown[]): T[] }, prUrls: readonly string[]): string[] {
  const refs = prUrls.flatMap((url) => {
    const pr = parsePr(url);
    return pr ? db.all<{ issue_ref: string }>("SELECT issue_ref FROM followups WHERE lower(pr_key) = lower(?) ORDER BY issue_ref", [pr.prKey]) : [];
  });
  return [...new Set(refs.map((r) => r.issue_ref))];
}

/** The sentence naming the items with no usable follow-up, appended to the escalation ("" when none). */
export function uncoveredItemsNote(uncovered: readonly UncoveredItem[]): string {
  if (uncovered.length === 0) return "";
  return `\n\nRemaining items without a filed follow-up (file one, or close the issue if it is not needed):\n${uncovered.map((u) => `- ${u.item} (${u.why})`).join("\n")}`;
}

/** Upper bound on comment pages scanned for a marker (100 per page), so a runaway thread cannot spin. */
const COMMENT_PAGE_LIMIT = 50;

/** Is `marker` in any comment on the issue? Pages through EVERY comment (a settlement comment can land
 *  past the first 100), stopping at the first match or a short page. A thread longer than the page cap
 *  throws (the job retries) rather than answering "absent" and posting a duplicate. */
async function hasComment(rest: Rest, repo: string, n: number, marker: string): Promise<boolean> {
  for (let page = 1; page <= COMMENT_PAGE_LIMIT; page++) {
    const list = await rest("GET", `repos/${repo}/issues/${n}/comments?per_page=100&page=${page}`);
    // An unreadable page cannot prove absence: throw (the job retries) rather than post a duplicate.
    if (!Array.isArray(list)) throw new DeliveredIssueUnreadableError(`comments on ${repo}#${n}`);
    if (list.some((c) => str(rec(c)?.body).includes(marker))) return true;
    if (list.length < 100) return false;
  }
  throw new Error(`${repo}#${n} has more than ${COMMENT_PAGE_LIMIT * 100} comments; cannot prove the settlement marker is absent`);
}

async function postOnce(rest: Rest, repo: string, n: number, marker: string, body: string): Promise<void> {
  if (await hasComment(rest, repo, n, marker)) return;
  const posted = await rest("POST", `repos/${repo}/issues/${n}/comments`, { body });
  if (posted === null || posted === undefined) throw new DeliveredIssueUnreadableError(`posting a comment on ${repo}#${n}`);
}

/** The close-with-evidence comment body. */
export function deliveredIssueCloseBody(prUrls: readonly string[], reason: string | null, by: "classifier" | "operator", followUps: readonly CoveredItem[] = []): string {
  const who = followUps.length > 0 ? "every remaining item has a filed follow-up" : by === "classifier" ? "the scope classifier judged the delivery complete" : "an operator confirmed the delivery is complete";
  return [
    DELIVERED_ISSUE_CLOSE_MARKER,
    `Closing as completed: every PR this issue's feature run opened has merged, and ${who}.`,
    "",
    ...prUrls.map((u) => `- ${u}`),
    ...(followUps.length > 0 ? ["", "Remaining scope, tracked separately:", "", ...followUps.map((f) => `- ${f.item} → ${f.url}`)] : []),
    ...(reason?.trim() ? ["", reason.trim()] : []),
  ].join("\n");
}

/** Post the evidence comment (idempotent per delivery: keyed on the complete body) and close the issue.
 *  The issue is re-read immediately before writing: the open check ran before the (possibly hours-long)
 *  classifier/operator step, so an issue someone closed meanwhile (e.g. as not planned) is left untouched —
 *  never re-closed as `completed` nor given misleading completion evidence. */
export async function closeDeliveredIssue(
  rest: Rest,
  repo: string,
  n: number,
  prUrls: readonly string[],
  reason: string | null,
  by: "classifier" | "operator",
  deferredDb?: DeferredObserverDb,
  followUps: readonly CoveredItem[] = [],
): Promise<void> {
  if (!(await isIssueStillOpen(rest, repo, n, deferredDb))) return;
  const body = deliveredIssueCloseBody(prUrls, reason, by, followUps);
  await postOnce(rest, repo, n, body, body);
  const closed = await rest("PATCH", `repos/${repo}/issues/${n}`, { state: "closed", state_reason: "completed" });
  if (closed === null || closed === undefined) throw new DeliveredIssueUnreadableError(`closing ${repo}#${n}`);
  // Issue #2028: nwf closed it, so its Deferred row (if any) closes now, not on the next refresh.
  if (deferredDb) await noteDeferredClosed(deferredDb, repo, n);
}

/** Does the delivery evidence PREDATE the issue's latest reopen (#1527 review)? A human who reopened the
 *  issue while classification was pending wants more work: a classifier verdict over the old merge must
 *  not close it again (the reopen-epoch rule `splitParents.ts` applies). Never reopened → fresh. Fresh
 *  only when some delivered PR merged into its own repo strictly after the reopen; unreadable reads throw
 *  (retryable). */
export async function deliveryPredatesReopen(rest: Rest, repo: string, n: number, prUrls: readonly string[]): Promise<boolean> {
  let reopened: number;
  try {
    reopened = await issueReopenedAt(rest, repo, n);
  } catch {
    throw new DeliveredIssueUnreadableError(`the timeline of ${repo}#${n}`);
  }
  if (reopened === 0) return false;
  for (const url of prUrls) {
    const pr = parsePr(url);
    if (!pr) continue;
    const pull = rec(await rest("GET", `repos/${pr.repo}/pulls/${pr.number}`));
    if (!pull) throw new DeliveredIssueUnreadableError(pr.url);
    // Freshness is judged against the repository the PR merged INTO (a cross-repo delivery, e.g. issue
    // `o/tracker#7` delivered by `o/code#101`), against the issue's own reopen time.
    if (deliveredInto(pull, pr.repo, reopened, undefined)) return false;
  }
  return true;
}

/** Re-read the issue right before a settle write/escalation: the open check ran before the (possibly
 *  hours-long) classifier/operator step. Closed → false; an unreadable answer throws (retryable).
 *  Issue #2028: observed closed also closes the issue's Deferred row (a retry after a close whose
 *  response was lost lands here), with no further GitHub call. */
export async function isIssueStillOpen(rest: Rest, repo: string, n: number, deferredDb?: DeferredObserverDb): Promise<boolean> {
  const observedClosed = await deferredClosedObserver(deferredDb);
  const state = str(rec(await rest("GET", `repos/${repo}/issues/${n}`))?.state);
  if (state === "closed") {
    await observedClosed(repo, n);
    return false;
  }
  if (state !== "open") throw new DeliveredIssueUnreadableError(`${repo}#${n}`);
  return true;
}

/** Record the operator's remaining-scope answer on the issue (idempotent per answer text). An issue closed
 *  meanwhile gets no "stays open" note. */
export async function noteRemainingScope(rest: Rest, repo: string, n: number, prUrls: readonly string[], note: string, deferredDb?: DeferredObserverDb): Promise<void> {
  if (!(await isIssueStillOpen(rest, repo, n, deferredDb))) return;
  const body = [
    DELIVERED_ISSUE_REMAINING_MARKER,
    `This issue stays open after its feature run delivered ${prUrls.join(", ") || "its PRs"}. Remaining scope, per the operator:`,
    "",
    note.trim(),
  ].join("\n");
  await postOnce(rest, repo, n, body, body);
}

/** What the settle step does, decided purely from the classifier verdict and the operator's answer. An
 *  operator answer always wins over the classifier. `follow-ups` = the classifier named remaining items and no
 *  operator answered yet: close only if every item has a verified follow-up (issue #2111). A "complete" verdict
 *  that still names items contradicts itself, so it takes that path too. Both closes need a boolean verdict: a
 *  result without one is malformed, so its item list may be partial and it escalates. */
export type SettleAction = { kind: "close"; by: "classifier" | "operator" } | { kind: "remaining"; note: string } | { kind: "follow-ups" } | { kind: "escalate" };

export function decideSettle(input: { complete?: unknown; remainingItems?: readonly RemainingItem[]; resolution?: unknown; note?: unknown }): SettleAction {
  const resolution = str(input.resolution).trim();
  if (resolution === "close") return { kind: "close", by: "operator" };
  if (resolution === "remaining") {
    const note = str(input.note).trim();
    // A "keep open" answer without naming the remaining scope is not an answer: ask again.
    return note ? { kind: "remaining", note } : { kind: "escalate" };
  }
  if (!resolution && typeof input.complete === "boolean" && (input.remainingItems?.length ?? 0) > 0) return { kind: "follow-ups" };
  if (input.complete === true && !input.remainingItems?.length) return { kind: "close", by: "classifier" };
  return { kind: "escalate" };
}

// ── Readiness-gate wording (issue #1511) ─────────────────────────────────────────────────────────

/** The `owner/repo#N` handle of an issue probe TARGET string: the legacy issue-state command, or a
 *  native issue reference (`owner/repo#N` / issue URL, via the ONE `parseIssue` grammar). */
export function issueHandleOfTarget(target: unknown): string | null {
  const t = str(target).trim();
  if (!t) return null;
  return safeIssueHandle(handleOfIssueStateCommand(t) ?? parseIssue(t)?.planKey ?? null);
}

/** The parsers check structure, not owner/repo characters: re-validate the handle against the display
 *  allowlist so a malformed (e.g. credential-bearing) target never reaches a persisted question. */
const SAFE_ISSUE_HANDLE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}#\d{1,10}$/;
export function safeIssueHandle(handle: string | null): string | null {
  return handle !== null && SAFE_ISSUE_HANDLE.test(handle) ? handle : null;
}

/** A gate's target handle plus whether it is CONFIRMED to be an issue. An `owner/repo#N` shorthand or a
 *  desugared `blockedOn` issue-state command names an issue OR a PR (the command reads `/issues/<n>`,
 *  which serves both), so such a target is ambiguous: only a native `issue`/`epic` probe or an explicit
 *  `/issues/<n>` URL confirms an issue (#1527 review). */
export interface GateTarget {
  readonly handle: string;
  readonly confirmedIssue: boolean;
}

/** Is the target's `owner/repo#N` handle written as an explicit GitHub issue URL? */
function isIssueUrl(target: unknown): boolean {
  return /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+\/?$/i.test(str(target).trim());
}

/** The typed {@link GateTarget} a readiness probe waits on, or null for any other probe. */
export function gateTargetOf(probe: unknown): GateTarget | null {
  const handle = gateTargetHandle(probe);
  if (handle === null) return null;
  const p = rec(probe);
  return { handle, confirmedIssue: p?.kind === "issue" || p?.kind === "epic" };
}

/** The `owner/repo#N` issue handle a readiness probe waits on to close, or null for any other probe:
 *  the native `{ kind: "issue" }` probe, or the legacy issue-state `command` probe. */
export function gateTargetHandle(probe: unknown): string | null {
  const p = rec(probe);
  // An `epic` probe can also be satisfied by its issue closing (readiness.ts #992 fallback), so its
  // `owner/repo#N` target is an issue handle too.
  if (p?.kind === "issue" || p?.kind === "epic") return issueHandleOfTarget(p.target);
  if (p?.kind !== "command") return null;
  return safeIssueHandle(handleOfIssueStateCommand(str(p.target)));
}

/** What the app knows about a gate's target issue. */
export interface GateTargetState {
  readonly handle: string;
  /** A feature run for the target is still live in the engine. */
  readonly liveRun: boolean;
  /** The open `issue-open-after-delivery` escalation on the target's run, if any. */
  readonly openEscalation?: { readonly userTaskKey: string; readonly url?: string | null } | null;
}

/** The navigable pointer to a target run's open issue-open-after-delivery escalation: its task key plus
 *  the Tasks inbox page (`<base>/app/pages/tasks`, the same `/app/pages/<page>` scheme every app link
 *  uses), where that task is listed and completable. */
export function deliveredIssueEscalationRef(userTaskKey: string, baseUrl: string): { userTaskKey: string; url: string } {
  return { userTaskKey, url: `${baseUrl.replace(/\/+$/, "")}/app/pages/tasks` };
}

/** Closing the target releases only a gate that waits for it to CLOSE: a `closed-by-pr-merged` gate also
 *  needs a merged closing-PR reference, so the note never promises that closing alone releases it (#1748). */
export const CLOSE_RELEASE_CAVEAT = "Closing the issue releases a gate waiting for it to close; a gate that requires a merged closing PR stays blocked until one is linked.";

/** The sentence appended to a readiness-gate timeout escalation about its target issue, or null when the
 *  target has a live run with nothing to say (the generic timeout text then stands). */
export function readinessTargetNote(t: GateTargetState): string | null {
  if (t.openEscalation) {
    const where = t.openEscalation.url ? ` (${t.openEscalation.url})` : "";
    return `Target ${t.handle} is still open after its run delivered: answer that run's "issue still open after delivery" escalation, task ${t.openEscalation.userTaskKey}${where}. ${CLOSE_RELEASE_CAVEAT}`;
  }
  if (t.liveRun) return null;
  return `Target ${t.handle} has no live run of its own, so unless a run on one of its sub-issues closes it this gate is unsatisfiable until someone acts: close ${t.handle}, start a run for it, or abandon this gate. ${CLOSE_RELEASE_CAVEAT}`;
}

/** Is the gate target `handle` still being settled automatically? A merged run's `issue-delivery-settle`
 *  instance (its classifier may still close the issue) counts as a live owner for the gate-target note,
 *  so a gate is not called unsatisfiable before that instance has decided (#1527 review). Case-insensitive:
 *  GitHub owner/repo names are. `pendingSettleFeatureKeys` = the feature keys of {@link issueSettleSubjects}. */
export function gateTargetSettlePending(handle: string, pendingSettleFeatureKeys: Iterable<string>): boolean {
  const id = handle.toLowerCase();
  for (const k of pendingSettleFeatureKeys) if (k.toLowerCase() === id) return true;
  return false;
}

/** Is the gate target `handle` live for the target note? A pending settle counts as live; otherwise the
 *  ownership probe decides, and an UNKNOWN answer (`null`) or a FAILED probe (it throws) reads as live, so
 *  a lookup error never yields a confirmed "no live run / unsatisfiable" note (#1527 review). */
export async function gateTargetLive(
  handle: string,
  pendingSettleFeatureKeys: Iterable<string>,
  probe: (handle: string) => Promise<boolean | null>,
  onError: (err: unknown) => void = () => {},
): Promise<boolean> {
  if (gateTargetSettlePending(handle, pendingSettleFeatureKeys)) return true;
  try {
    return (await probe(handle)) !== false;
  } catch (err) {
    onError(err);
    return true;
  }
}

/** The ownership probe for {@link gateTargetLive}: an ambiguous target (it may be a PR) is only judged
 *  by its issue-ownership when the app tracks it as an issue (a plan or run row). A target tracked as a
 *  PR, or not tracked at all, answers UNKNOWN (`null`), so a PR the gate can still see merge is never
 *  called unsatisfiable with issue-only advice (#1527 review). */
export async function gateTargetOwner(target: GateTarget, readers: DeliveryOwnerReaders): Promise<boolean | null> {
  if (!target.confirmedIssue) {
    if (await readers.pr(target.handle)) return null;
    if (!(await readers.plan(target.handle)) && !(await readers.run(target.handle))) return null;
  }
  return isLiveDeliveryOwner(target.handle, readers);
}

/** Compose the readiness question with the per-target notes (the base text is kept first). */
export function withReadinessTargetNotes(base: string, notes: readonly (string | null)[]): string {
  const extra = notes.filter((n): n is string => typeof n === "string" && n !== "");
  return extra.length === 0 ? base : [base, ...extra].join("\n\n");
}

// ── Poller pass: start one settle instance per merged run incarnation ──────────────────────────────

/** The BPMN process id the poller starts (resources/processes/issue-delivery-settle.bpmn). */
export const ISSUE_DELIVERY_SETTLE_PROCESS_ID = "issue-delivery-settle";
/** Prefix of the transient claim (`starting:<token>`) held between the CAS and installing the started
 *  instance key, so a concurrent pass never double-starts. The token rides into the instance as the
 *  `settleClaim` variable, so an interrupted start can be ADOPTED from the engine instead of re-created. */
export const ISSUE_SETTLE_CLAIM = "starting";
/** A claim older than this is an interrupted start (crash/restart between claim and install). */
export const ISSUE_SETTLE_STALE_MS = 15 * 60_000;
/** Is this `settle_key` a claim (not an installed instance key)? */
export const isSettleClaim = (settleKey: string): boolean => settleKey === ISSUE_SETTLE_CLAIM || settleKey.startsWith(`${ISSUE_SETTLE_CLAIM}:`);
/** The claim token of a `starting:<token>` settle key ("" for a legacy bare claim). */
export const settleClaimToken = (settleKey: string): string => (settleKey.startsWith(`${ISSUE_SETTLE_CLAIM}:`) ? settleKey.slice(ISSUE_SETTLE_CLAIM.length + 1) : "");

export interface MergedRunRow {
  feature_key: string;
  repo: string;
  issue_number: number;
  pr_key: string | null;
  /** The run incarnation's engine key — the settle is once per incarnation. */
  process_key: string;
  /** Set only for an interrupted (stale) claim being recovered: the claim's current settle key. */
  stale_claim?: string | null;
}

/** The `issue-delivery-settle` start variables (the `IssueDeliverySettleStartIn` envelope). */
export interface IssueSettleStart {
  featureKey: string;
  repo: string;
  issue: string;
  issueNumber: number;
  prKey: string;
  agentSlaTimeout: string;
  /** The originating run incarnation; the settle step closes the issue only while it still owns it. */
  runProcessKey: string;
  /** This start's claim token, so an interrupted start can be adopted (see {@link ISSUE_SETTLE_CLAIM}). */
  settleClaim: string;
}

/** Seams for {@link pollDeliveredIssueSettle} (unit-testable). `listMerged` returns incarnations with no
 *  `feature_issue_settles` row, plus stale (interrupted) claims marked by `stale_claim`; `claim` inserts —
 *  or, for a stale claim, CAS-replaces — the row with the fresh claim `token` (false when another pass won). */
export interface DeliveredIssuePassDeps {
  listMerged: () => Promise<readonly MergedRunRow[]>;
  claim: (run: MergedRunRow, token: string) => Promise<boolean>;
  /** The settle instance a previous (interrupted) start created under `token`, if any: `undefined` when the
   *  engine cannot answer (the claim is then left alone — never re-created on a guess). */
  adopt: (token: string) => Promise<string | null | undefined>;
  start: (variables: IssueSettleStart) => Promise<string>;
  install: (run: MergedRunRow, token: string, key: string) => Promise<void>;
  newToken: () => string;
  agentSlaTimeout: string;
}

/** For every `merged` feature-run incarnation with no settle instance yet, start `issue-delivery-settle` (which reads
 *  GitHub and does nothing when the issue is already closed). Returns the feature keys started (or adopted).
 *
 *  Crash safety: the claim carries a token that rides into the instance as `settleClaim`. A claim left by an
 *  interrupted start (restart between claim and install) is listed again once stale, and recovered by ADOPTING
 *  the instance its token created, before ever re-creating one. Once `start` succeeded the claim is never
 *  released (only an install retry can follow), so a failed install cannot cause a duplicate settlement. */
export async function pollDeliveredIssueSettle(deps: DeliveredIssuePassDeps): Promise<string[]> {
  const started: string[] = [];
  for (const run of await deps.listMerged()) {
    if (!run.pr_key) continue;
    if (run.stale_claim) {
      const prior = settleClaimToken(run.stale_claim);
      let adopted: string | null | undefined = null;
      try {
        adopted = prior ? await deps.adopt(prior) : null;
      } catch (err) {
        adopted = undefined;
        console.error(`[poller] issue-delivery settle adopt ${run.feature_key}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (adopted === undefined) continue;
      if (adopted) {
        await deps.install(run, prior, adopted);
        started.push(run.feature_key);
        continue;
      }
    }
    const token = deps.newToken();
    if (!(await deps.claim(run, token))) continue;
    let key: string;
    try {
      key = await deps.start({
        featureKey: run.feature_key,
        repo: run.repo,
        issue: `${run.repo}#${run.issue_number}`,
        issueNumber: run.issue_number,
        prKey: run.pr_key,
        agentSlaTimeout: deps.agentSlaTimeout,
        runProcessKey: run.process_key,
        settleClaim: token,
      });
    } catch (err) {
      // A rejected start does NOT prove nothing was created (the engine can commit and lose the response).
      // Keep the claim: once stale, the recovery path ADOPTS any instance this token created before ever
      // re-creating one, so an ambiguous failure can never yield a duplicate settlement.
      console.error(`[poller] issue-delivery settle ${run.feature_key}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    try {
      await deps.install(run, token, key);
      started.push(run.feature_key);
    } catch (err) {
      // The instance EXISTS: keep the claim (a release would let the next pass create a duplicate). The
      // stale-claim recovery adopts it by its token.
      console.error(`[poller] issue-delivery settle install ${run.feature_key} (${key}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return started;
}

/** Issue handles a parked readiness escalation waits on, from its OWN scoped `probe` variable (the raw JSON
 *  value the task's effective-variable search returns — the MI child's `probe`, or a standalone gate's).
 *  Unreadable/truncated → []. A list value is tolerated (each element is a probe). */
export function gateTargetsFromProbeVar(row: { value: string; isTruncated?: boolean } | undefined): GateTarget[] {
  if (!row || row.isTruncated) return [];
  let v: unknown;
  try {
    v = JSON.parse(row.value);
  } catch {
    return [];
  }
  const probes = Array.isArray(v) ? v : [v];
  const out = new Map<string, GateTarget>();
  for (const t of probes.map(gateTargetOf)) {
    if (t === null) continue;
    const prev = out.get(t.handle);
    out.set(t.handle, { handle: t.handle, confirmedIssue: t.confirmedIssue || prev?.confirmedIssue === true });
  }
  return [...out.values()];
}

/** Issue handle of a delivery-graph wait escalation's structured `probeTarget` variable (raw JSON value). */
export function gateTargetsFromProbeTargetVar(row: { value: string; isTruncated?: boolean } | undefined): GateTarget[] {
  if (!row || row.isTruncated) return [];
  let v: unknown;
  try {
    v = JSON.parse(row.value);
  } catch {
    return [];
  }
  const h = issueHandleOfTarget(v);
  return h ? [{ handle: h, confirmedIssue: isIssueUrl(v) }] : [];
}

/** The settle instance an interrupted start created under claim `token` (it carries the token as its
 *  `settleClaim` variable), for {@link DeliveredIssuePassDeps.adopt}. The search is narrowed by VALUE, so
 *  it is one engine read whose answer does not depend on how many settle instances are live: an unfiltered
 *  name-only search fills its 100-row page once 100 settles are live, cannot prove absence, and would leave
 *  every stale claim unrecoverable (#1534). `null` = no such instance; `undefined` = cannot tell. */
export async function adoptSettleInstance(
  engine: { searchVariables: (f: { name: string; value: string }) => Promise<readonly { name: string; value: string; processInstanceKey: string }[]> },
  token: string,
): Promise<string | null | undefined> {
  const value = JSON.stringify(token);
  const rows = await engine.searchVariables({ name: "settleClaim", value });
  const hit = rows.find((r) => r.name === "settleClaim" && r.value === value);
  if (hit) return String(hit.processInstanceKey);
  return rows.length >= 100 ? undefined : null;
}

// ── `feature_issue_settles` store (db/migrations/254) ────────────────────────────────────────────

/** Merged run incarnations with no settle row yet (an indexed anti-join, so the pass stays cheap), plus
 *  incarnations whose claim went stale (an interrupted start), marked by `stale_claim`. */
export async function listUnsettledMergedRuns(data: DataLayer, now = Date.now()): Promise<MergedRunRow[]> {
  const db = data.open();
  const fresh = await db.query<MergedRunRow>(
    `SELECT fr.feature_key, fr.repo, fr.issue_number, fr.pr_key, fr.process_key FROM feature_runs fr LEFT JOIN feature_issue_settles s ON s.feature_key = fr.feature_key AND s.run_process_key = fr.process_key WHERE fr.status = 'merged' AND fr.process_key IS NOT NULL AND s.feature_key IS NULL`,
    [],
  );
  const cutoff = new Date(now - ISSUE_SETTLE_STALE_MS).toISOString();
  const stale = await db.query<MergedRunRow>(
    `SELECT fr.feature_key, fr.repo, fr.issue_number, fr.pr_key, fr.process_key, s.settle_key AS stale_claim FROM feature_runs fr JOIN feature_issue_settles s ON s.feature_key = fr.feature_key AND s.run_process_key = fr.process_key WHERE fr.status = 'merged' AND (s.settle_key = ? OR s.settle_key LIKE ?) AND s.created_at < ?`,
    [ISSUE_SETTLE_CLAIM, `${ISSUE_SETTLE_CLAIM}:%`, cutoff],
  );
  return [...fresh, ...stale];
}

/** Claim an incarnation's settle once (INSERT OR IGNORE on the primary key), or — for a stale claim —
 *  take it over with a CAS on its current claim key. */
export async function claimIssueSettle(data: DataLayer, run: MergedRunRow, token: string, now = new Date().toISOString()): Promise<boolean> {
  const claim = `${ISSUE_SETTLE_CLAIM}:${token}`;
  const db = data.open();
  // DB-only ledger writes go through the process-wide queue: an autocommitted write issued while another
  // handler's `serialTx` is open would JOIN it and vanish with its rollback (#1527 review).
  // The run is re-verified IN the claiming statement (one atomic write): `run` is a candidate read earlier,
  // and `retractFalseMerge` may have since deleted its ledger row and moved the run off `merged` — a claim
  // from that stale candidate would re-create the row and block the genuine later merge (#1527 review).
  const stillMerged = `EXISTS (SELECT 1 FROM feature_runs fr WHERE fr.feature_key = ? AND fr.process_key = ? AND fr.status = 'merged' AND fr.pr_key IS ?)`;
  const guard = [run.feature_key, run.process_key, run.pr_key];
  return serialSection(async () => {
    if (run.stale_claim) {
      const res = await db.exec(`UPDATE feature_issue_settles SET settle_key = ?, created_at = ?, repo = ?, issue_number = ?, pr_key = ? WHERE feature_key = ? AND run_process_key = ? AND settle_key = ? AND ${stillMerged}`, [claim, now, run.repo, run.issue_number, run.pr_key, run.feature_key, run.process_key, run.stale_claim, ...guard]);
      return res.changed > 0;
    }
    const res = await db.exec(`INSERT OR IGNORE INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at, repo, issue_number, pr_key) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${stillMerged}`, [run.feature_key, run.process_key, claim, now, run.repo, run.issue_number, run.pr_key, ...guard]);
    return res.changed > 0;
  });
}

/** Install the started instance key over the claim holding `token`. */
export async function installIssueSettle(data: DataLayer, run: MergedRunRow, token: string, key: string): Promise<void> {
  await serialSection(() => data
    .open()
    .exec(`UPDATE feature_issue_settles SET settle_key = ? WHERE feature_key = ? AND run_process_key = ? AND settle_key = ?`, [key, run.feature_key, run.process_key, `${ISSUE_SETTLE_CLAIM}:${token}`]));
}


/** The settle instance itself installs its key over its claim, from its FIRST step (pr.delivered-issue-check)
 *  and before it can complete. A completed instance's variables are folded away, so the poller's token
 *  lookup ({@link DeliveredIssuePassDeps.adopt}) cannot find one that finished after `start` succeeded but
 *  `install` failed; recording here means no instance ever ends with its incarnation still on a claim — a
 *  stale-claim recovery can then never re-create (duplicate) a settlement. CAS on the claim: a no-op once
 *  installed, or when a recovery already re-claimed the row (that instance is still live, so it adopts). */
export async function recordIssueSettleInstance(data: DataLayer, featureKey: string, runProcessKey: string, settleClaim: string, instanceKey: string): Promise<void> {
  if (!featureKey || !runProcessKey || !settleClaim || !instanceKey) return;
  await installIssueSettle(data, { feature_key: featureKey, repo: "", issue_number: 0, pr_key: null, process_key: runProcessKey }, settleClaim, instanceKey);
}

/** Settle instance key → feature key, for the Tasks-inbox subject link (claims, sentinels and FINISHED
 *  instances excluded — a settled instance holds no open human task, so scanning it every poll would add
 *  engine requests per historical delivery). The row itself stays: it is the once-only ledger. */
export async function issueSettleSubjects(data: DataLayer): Promise<Map<string, string>> {
  const rows = await data.table<{ feature_key: string; settle_key: string; settled_at?: string | null }>("feature_issue_settles", "settle_key").find({});
  return new Map(rows.filter((r) => !r.settled_at && !isSettleClaim(r.settle_key) && r.settle_key !== "pre-1511").map((r) => [r.settle_key, r.feature_key]));
}

/** Mark the settle instance `settleInstanceKey` finished (it is about to end: nothing to settle, or
 *  settled). Idempotent; a no-op for an unknown key. */
export async function markIssueSettleDone(data: DataLayer, settleInstanceKey: string, now = new Date().toISOString()): Promise<void> {
  if (!settleInstanceKey) return;
  await serialSection(() => data.open().exec(`UPDATE feature_issue_settles SET settled_at = ? WHERE settle_key = ? AND settled_at IS NULL`, [now, settleInstanceKey]));
}

/** Sibling run statuses that can no longer act on an issue's scope (a merged sibling settles itself; a `converged`
 *  sibling finished in review-only mode and will not merge). `opened`/`converging` stay live: their PR still is. */
const SETTLE_DEAD_SIBLING_STATUSES = ["merged", "converged", "failed", "cancelled", "abandoned", "completed", "closed", "blocked", "skipped"] as const;

/** Plan statuses that can no longer act on an issue (mirrors `PLAN_TERMINAL_STATUSES`, app/plan.ts). */
const SETTLE_DEAD_PLAN_STATUSES = ["done", "failed", "abandoned"] as const;

/** Is a non-terminal plan — or a `done` plan whose slices are still converging — registered for `issueKey` (case-insensitive)? Reads the derived tracking VIEW
 *  (so an out-of-band-terminated epic counts as `abandoned`); where the VIEW is not provisioned, falls back
 *  to the base `plans` row. An unknown/NULL status fails closed (counts as live). */
export async function activePlanOwnsIssue(data: DataLayer, issueKey: string): Promise<boolean> {
  const db = data.open();
  const dead = SETTLE_DEAD_PLAN_STATUSES.map(() => "?").join(", ");
  const q = (table: string, col: string) =>
    db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE plan_key = ? COLLATE NOCASE AND COALESCE(${col}, '') NOT IN (${dead})`, [issueKey, ...SETTLE_DEAD_PLAN_STATUSES]);
  let rows: { n: number }[];
  try {
    rows = await q("plans__tracking", "derived_status");
  } catch {
    rows = await q("plans", "status");
  }
  if ((rows[0]?.n ?? 0) > 0) return true;
  // A terminal (`done`) plan whose slice PRs are still in flight keeps delivering the issue: read the
  // canonical delivery rollup (`plan_read_model.delivery`, the same signal `isLiveDeliveryOwner` honours).
  // Where the read model's tracking VIEW is not provisioned, apply the same rule over the base `plans` row
  // and the base `plan_tasks` → `pull_requests` join (the `plan_delivery_counts` in-flight rule).
  let conv: { n: number }[];
  try {
    conv = await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_read_model WHERE plan_key = ? COLLATE NOCASE AND delivery = 'converging'`, [issueKey]);
  } catch {
    conv = await db.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM plans pl JOIN plan_tasks t ON t.plan_key = pl.plan_key LEFT JOIN pull_requests p ON p.pr_key = t.pr_key WHERE pl.plan_key = ? COLLATE NOCASE AND pl.status = 'done' AND t.pr_key IS NOT NULL AND (p.status IS NULL OR p.status NOT IN ('converged', 'merged', 'abandoned'))`,
      [issueKey],
    );
  }
  if ((conv[0]?.n ?? 0) > 0) return true;
  // A `done` plan can still be delivering through a follow-up run that JOINED it (`epic_member_runs`, #1409),
  // which the slice-only rollup above cannot see: reuse the canonical delivery derivation, which counts joined
  // runs and their PRs (#1527 review).
  // Loaded lazily: `deliveryPasses.ts` transitively imports this module (a static import is a load-order cycle).
  const { derivePlanDelivery } = await import("./deliveryPasses.ts");
  for (const plan of await db.query<Plan>(`SELECT * FROM plans WHERE plan_key = ? COLLATE NOCASE AND status = 'done'`, [issueKey])) {
    if ((await derivePlanDelivery(data, plan)) === "converging") return true;
  }
  return false;
}

/** Does the run incarnation `runProcessKey` still own `featureKey` (its current, merged incarnation)? A
 *  re-dispatched successor run owns the remaining scope, so a delayed classifier verdict must not close it. */
export async function settleRunStillOwns(data: DataLayer, featureKey: string, runProcessKey: string, settleInstanceKey = "", settleClaim = ""): Promise<boolean> {
  const db = data.open();
  const [row] = await db.query<{ process_key: string | null; status: string }>(`SELECT process_key, status FROM feature_runs WHERE feature_key = ?`, [featureKey]);
  if (!row || row.process_key !== runProcessKey || row.status !== "merged") return false;
  // A case-variant sibling incarnation (`Owner/Repo#7` vs `owner/repo#7`) of the same issue that is live — or
  // whose liveness is unknown (fail closed) — owns the remaining scope: suppress automated settlement.
  // Read the sibling's TRACKING status (`feature_runs__tracking.derived_status`): a terminated instance
  // keeps a live-looking base `status` (e.g. `running`) while its derived status is `abandoned`, so the
  // base column would suppress settlement forever. Falls back to the base row only where the managed
  // VIEW is not provisioned.
  const dead = SETTLE_DEAD_SIBLING_STATUSES.map(() => "?").join(", ");
  const { view, statusColumn } = trackingTargetFor("feature_runs");
  const siblings = (table: string, col: string) =>
    db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE feature_key = ? COLLATE NOCASE AND feature_key <> ? AND COALESCE(${col}, '') NOT IN (${dead})`, [featureKey, featureKey, ...SETTLE_DEAD_SIBLING_STATUSES]);
  let live: { n: number } | undefined;
  try {
    [live] = await siblings(view, statusColumn);
  } catch {
    [live] = await siblings("feature_runs", "status");
  }
  if ((live?.n ?? 0) > 0) return false;
  // An epic (plan) admitted for the same issue — any case variant — that is not terminal owns the remaining
  // scope too: `startPlan` never touches the merged feature row, so the feature fence alone misses it. Plan
  // admission holds the same per-issue launch lock as the settle's check→close, so it cannot slip in between.
  if (await activePlanOwnsIssue(data, featureKey)) return false;
  if (!settleInstanceKey) return true;
  // The settle ledger row must still name THIS settle instance: a false-merge retraction releases the row,
  // and a genuine merge later re-claims it for a NEW instance — the superseded one then bows out instead
  // of settling (and escalating) the same incarnation twice. A still-transient claim is the start window
  // of an instance (its key is installed right after creation): it counts as ours ONLY when it carries
  // THIS instance's own claim token — a replacement's pending `starting:<new-token>` must not pass.
  const [settle] = await db.query<{ settle_key: string }>(`SELECT settle_key FROM feature_issue_settles WHERE feature_key = ? AND run_process_key = ?`, [featureKey, runProcessKey]);
  return !!settle && (settle.settle_key === settleInstanceKey || (settleClaim !== "" && settle.settle_key === `${ISSUE_SETTLE_CLAIM}:${settleClaim}`));
}

/** The `feature_escalations.job_key` a settle instance records its question under: prefixed with the settle
 *  instance key, so its human task reads ITS OWN question — never a successor run's newer escalation on the
 *  same feature. */
export const SETTLE_ESCALATION_JOB_KEY_PREFIX = "settle:";
export const settleEscalationJobKey = (settleInstanceKey: string, jobKey: string): string => `${SETTLE_ESCALATION_JOB_KEY_PREFIX}${settleInstanceKey}:${jobKey}`;

/** Is this `feature_escalations` row a settle instance's own question (issue #1748)? Such rows live in the
 *  feature's escalation log but belong ONLY to their settle task: ordinary feature-task lookups must skip
 *  them, or an older settlement's re-escalation would replace a successor run's implementation question. */
export const isSettleEscalationJobKey = (jobKey: unknown): boolean => typeof jobKey === "string" && jobKey.startsWith(SETTLE_ESCALATION_JOB_KEY_PREFIX);

/** The newest question a settle instance recorded (rows of the feature's escalation log), or null. */
export function settleEscalationQuestion(rows: readonly { id?: number | null; job_key?: string | null; question?: string | null }[], settleInstanceKey: string): string | null {
  const prefix = `${SETTLE_ESCALATION_JOB_KEY_PREFIX}${settleInstanceKey}:`;
  const own = rows.filter((r) => typeof r.job_key === "string" && r.job_key.startsWith(prefix) && typeof r.question === "string" && r.question.trim() !== "");
  own.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  return own.at(-1)?.question ?? null;
}

/** The flat dotted variable the agent harness reads as extra gh-broker scope (`task.repos`). */
export const SETTLE_SCOPE_REPOS_VAR = "io.nanobpm.agentTask.task.repos";

/** Issue #1511: the repos the scope classifier must read — the issue's repo plus the delivered PR's repo
 *  (a cross-repo delivery, e.g. issue `o/r#7` delivered by `o/code#101`), and the repos of the follow-ups
 *  (`owner/repo#N`) it must confirm (#2111). Deduplicated case-insensitively. */
export function settleScopeRepos(repo: string, prKey: string | null | undefined, followUpRefs: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const r of [repo, prKey ?? "", ...followUpRefs]) {
    const t = (r.split("#")[0] ?? "").trim();
    if (isResolvableRepo(t) && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out;
}

/** The settle target, re-derived from worker-owned state (the settle ledger row naming THIS settle instance
 *  joined to its merged run) — never from job variables, which an agent's completion (the scope classifier
 *  runs in this same instance) could overwrite to redirect which issue is closed. Null when no ledger row
 *  names this instance (or its claim), so the caller fails closed. */
export interface SettleTarget {
  featureKey: string;
  runProcessKey: string;
  repo: string;
  issueNumber: number;
  deliveredPrs: string;
}

export async function resolveSettleTarget(data: DataLayer, settleInstanceKey: string, settleClaim = ""): Promise<SettleTarget | null> {
  const keys = [settleInstanceKey, settleClaim ? `${ISSUE_SETTLE_CLAIM}:${settleClaim}` : ""].filter((k) => k !== "");
  if (keys.length === 0) return null;
  const rows = await data
    .open()
    .query<{ feature_key: string; run_process_key: string; repo: string | null; issue_number: number | null; pr_key: string | null }>(
      // The claim-time snapshot — never the run row, whose `pr_key` a redispatch replaces with the successor's.
      `SELECT s.feature_key, s.run_process_key, s.repo, s.issue_number, s.pr_key FROM feature_issue_settles s WHERE s.settle_key IN (${keys.map(() => "?").join(", ")})`,
      keys,
    );
  const row = rows[0];
  if (!row || rows.length !== 1 || !row.repo || !row.issue_number) return null;
  const [prRepo, prNum] = (row.pr_key ?? "").split("#");
  const deliveredPrs = prRepo && prNum ? `https://github.com/${prRepo}/pull/${prNum}` : "";
  return { featureKey: row.feature_key, runProcessKey: row.run_process_key, repo: row.repo, issueNumber: Number(row.issue_number), deliveredPrs };
}

/** Was this settle instance (or its claim) retired by a false-merge retraction? Its delayed job then ends
 *  without GitHub writes rather than failing on the released/replaced ledger row. */
export async function isRetiredSettle(data: DataLayer, settleInstanceKey: string, settleClaim = ""): Promise<boolean> {
  const keys = [settleInstanceKey, settleClaim ? `${ISSUE_SETTLE_CLAIM}:${settleClaim}` : ""].filter((k) => k !== "");
  if (keys.length === 0) return false;
  const rows = await data.open().query<{ n: number }>(`SELECT COUNT(*) AS n FROM feature_issue_settle_retirements WHERE settle_key IN (${keys.map(() => "?").join(", ")})`, keys);
  return (rows[0]?.n ?? 0) > 0;
}

/** The settle job's target lookup AND retirement check in ONE `serialSection` (#1527 review): outside the
 *  process-wide queue they could read a false-merge retraction's uncommitted (later rolled back) ledger
 *  release and retire a live settlement for good. */
export function lookupSettleTarget(data: DataLayer, settleInstanceKey: string, settleClaim = ""): Promise<{ target: SettleTarget | null; retired: boolean }> {
  return serialSection(async () => {
    const target = await resolveSettleTarget(data, settleInstanceKey, settleClaim);
    return { target, retired: target ? false : await isRetiredSettle(data, settleInstanceKey, settleClaim) };
  });
}

/** {@link settleRunStillOwns} (ownership + claim match, DB-only) inside the process-wide queue, so it never
 *  reads state another handler's open transaction may still roll back (#1527 review). */
export function settleRunStillOwnsQueued(data: DataLayer, featureKey: string, runProcessKey: string, settleInstanceKey = "", settleClaim = ""): Promise<boolean> {
  return serialSection(() => settleRunStillOwns(data, featureKey, runProcessKey, settleInstanceKey, settleClaim));
}
