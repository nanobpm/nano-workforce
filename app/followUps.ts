// Harvest agent-filed follow-ups on merge and surface them as a task, or auto-dispatch (issue #1259).
//
// Agents rescope and file follow-up issues: `resources/prompts/feature.md` requires every deferred item
// to be a filed issue linked with `Deferred-to: #N` / `Tracked-in: #N` / `Follow-up: #N`, and every issue
// an agent files carries the hidden provenance marker `<!-- nwf:followup parent=… pr=… run=… -->`. Once
// the PR merges, this ONE pipeline (a poller pass, `pollFollowUps`) closes the loop:
//
//   1. HARVEST (once per merged PR, persisted in `followup_harvests`): the follow-up refs linked from the
//      PR body + commit bodies (the ONE tracker parser, `parseFollowUpRefs`), the issues carrying this
//      PR's provenance marker (filed during the run but never linked), and the auto-accept follow-up
//      (app/autoAccept.ts — its marker is one case of the provenance marker).
//   2. POLICY (`task` default | `dispatch` | `off`; per-run override in `followup_policies`, else the repo's
//      merge-protocol `followUps`): closed issues, issues with a live run and repos nwf isn't configured
//      for are skipped; `dispatch` is guarded by a depth limit (follow-up-of-follow-up chain) and a
//      per-parent cap, falling back to `task` past the guard.
//   3. TASK: ONE `followup-review` user task per merged PR (resources/processes/followup-review.bpmn),
//      through the existing Tasks inbox machinery; the operator moves each ref between Dispatch / Hold /
//      Close and `pr.followups-apply` records the decisions.
//   4. DISPATCH / CLOSE: approved rows start with the parent run's inherited settings (repo, base branch,
//      converge, autoMerge) through the SAME replay-safe dispatch loop the auto-accept follow-up uses
//      (`runFollowUpDispatches`) — no second implementation.
//
// A follow-up whose parent run belongs to an epic records the epic (`epic_key`) and inherits its base
// branch. On dispatch the started run JOINS the epic (`epic_member_runs`, issue #1409) only once the
// epic is finished, as a new wave (issue #1298): it then lists on the epic's pages and is gated by the
// epic's dependency gates on top of its own prerequisites. While the epic is still running it never
// joins the current wave; it runs standalone and stays linked through `followups.epic_key`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { deferredClosedObserver, deferredRevision, markDeferredClosed, noteDeferredClosed } from "./deferredFollowUp.ts";
import { featureRunsTracking } from "./feature.ts";
import { type FollowUpDispatchDeps, followUpBackoffMs, persistFollowUp, runFollowUpDispatches } from "./followUpDispatch.ts";
import {
  FOLLOW_UP_POLICY_INHERIT,
  FOLLOWUP_POLICIES,
  type FollowUpPolicy,
  freezeFollowUpPolicyOntoPr,
  parseFollowUpPolicy,
  readFollowUpPolicy,
} from "./followUpPolicy.ts";
import { activeStatusesFor, derivedTrackingTable } from "./instanceTracking.ts";
import { isLiveDeliveryOwner } from "./issueOwnership.ts";
import { parseIssue } from "./issueParse.ts";
import { parseClosingIssueNumbers, parseFollowUpRefs, parseLinkedIssueNumbers } from "./operatorFeedback.ts";
import { plansTracking, type TrackedPlan } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { serialSync } from "./serialTx.ts";

export { FOLLOW_UP_POLICY_INHERIT, FOLLOWUP_POLICIES, type FollowUpPolicy, freezeFollowUpPolicyOntoPr, parseFollowUpPolicy, parseFollowUpRefs, readFollowUpPolicy };

export const FOLLOWUP_REVIEW_PROCESS_ID = "followup-review";
export const FOLLOWUP_REVIEW_ELEMENT = "followup-review-task";
export const FOLLOWUP_REVIEW_FORM = "followup-review";

/** Default follow-up-of-follow-up chain depth `dispatch` may auto-start (deeper → `task`). */
export const DEFAULT_FOLLOWUP_MAX_DEPTH = 2;
/** Default number of follow-ups `dispatch` may auto-start per parent (epic or issue); past it → `task`. */
export const DEFAULT_FOLLOWUP_PARENT_CAP = 5;

/** Pure: per-run override wins, else the repo default, else `task`. */
export function resolveFollowUpPolicy(run: FollowUpPolicy | null | undefined, repo: FollowUpPolicy | null | undefined): FollowUpPolicy {
  return run ?? repo ?? "task";
}

// ── Provenance marker ──────────────────────────────────────────────────────────────────────────

export interface FollowUpProvenance {
  /** The parent issue/epic the filing run delivers. */
  parent: string;
  /** The filing run's PR (`owner/repo#N`) when known, else its branch (`feat/<task.id>`) — an agent
   *  usually files a deferral BEFORE it opens its PR, so the branch is the stable key. */
  pr?: string;
  branch?: string;
  run: string;
}

/** The hidden provenance marker every agent-filed issue carries. The auto-accept follow-up's
 *  `nwf:auto-accept-followup <pr>@<head>` marker is the same fact (parent PR) in its legacy spelling;
 *  `parseFollowUpProvenance` reads both. */
export function followUpProvenanceMarker(p: FollowUpProvenance): string {
  const at = p.pr ? `pr=${p.pr}` : `branch=${p.branch ?? ""}`;
  return `<!-- nwf:followup parent=${p.parent} ${at} run=${p.run} -->`;
}

/** Pure: read the provenance (marker or auto-accept marker) off an issue body; null when absent. */
export function parseFollowUpProvenance(body: string): Partial<FollowUpProvenance> | null {
  const m = /<!--\s*nwf:followup\s+([^>]*?)-->/.exec(body);
  if (m) {
    const out: Record<string, string> = {};
    for (const kv of m[1].trim().split(/\s+/)) {
      const i = kv.indexOf("=");
      if (i > 0) out[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const pr = out.pr && parsePr(out.pr) ? out.pr : undefined;
    const branch = out.branch && out.branch !== "" ? out.branch : undefined;
    return pr || branch ? { pr, branch, parent: out.parent, run: out.run } : null;
  }
  const a = /<!--\s*nwf:auto-accept-followup\s+(\S+?)@\S+\s*-->/.exec(body);
  return a && parsePr(a[1]) ? { pr: a[1] } : null;
}

/** Pure: does a parsed marker name this PR (by key, or by its head branch)? */
/** A branch is NOT a run identity — planner task ids repeat across plans and single-issue restarts
 *  reuse `feat/issue-N` — so the branch fallback also requires the marker's `parent` to name this PR's
 *  parent. (The harvest additionally refuses a branch-matched issue already harvested under another PR.) */
export function provenanceNames(prov: Partial<FollowUpProvenance> | null, prKey: string, headRef: string | null, parentRef: string | null = null): boolean {
  if (!prov) return false;
  if (prov.pr && prov.pr.toLowerCase() === prKey.toLowerCase()) return true;
  if (!(prov.branch && headRef && prov.branch === headRef)) return false;
  return !!(prov.parent && parentRef && prov.parent.toLowerCase() === parentRef.toLowerCase());
}

/** Pure: was an issue filed at or before the PR merged? A branch-only provenance match is accepted only
 *  then (issue #1519); an unreadable time on either side fails closed. */
export function filedBeforeMerge(createdAt: string | null | undefined, mergedAt: string | null | undefined): boolean {
  const c = Date.parse(createdAt ?? "");
  const m = Date.parse(mergedAt ?? "");
  return Number.isFinite(c) && Number.isFinite(m) && c <= m;
}

/** Has `parentRef` had a feature-run incarnation other than the one that produced `prKey`? A restart
 *  records the replaced run's PR in `followup_prior_runs`; the live `feature_runs` row names the newest
 *  run's PR (null before it opens one). Any key other than `prKey` means the branch was reused. A
 *  restart of a run that never opened a PR leaves no prior-run row, so `feature_runs.restarts` (bumped on
 *  every re-seed; pre-upgrade rows are seeded as unknown = 1) is the PR-independent evidence. Returns
 *  true unless the parent has exactly ONE feature run (case-insensitively), unrestarted, whose PR is `prKey` proves a single incarnation. */
export function parentHasOtherIncarnation(db: { all: (sql: string, params?: unknown[]) => unknown[] }, parentRef: string, prKey: string): boolean {
  const prior = db.all("SELECT 1 FROM followup_prior_runs WHERE feature_key = ? COLLATE NOCASE AND pr_key <> ? COLLATE NOCASE LIMIT 1", [parentRef, prKey]);
  if (prior.length > 0) return true;
  // Fail closed on ABSENT evidence too (PR #1546 review): only a single-issue `feature_runs` row can
  // prove one incarnation. A parent with no such row (an epic, whose re-plan deletes and reuses slice
  // task ids/branches with no run history, or an unknown parent) cannot prove the branch names one run.
  // Require EXACTLY ONE case-insensitive parent row (PR #1546 review): `feature_key` is stored
  // case-sensitively, so `O/R#1` and `o/r#1` can be two runs of one issue; any ambiguity fails closed.
  const rows = db.all("SELECT restarts, pr_key FROM feature_runs WHERE feature_key = ? COLLATE NOCASE LIMIT 2", [parentRef]);
  if (rows.length !== 1) return true;
  const row = rows[0];
  if (!row || typeof row !== "object") return true;
  const restarts = "restarts" in row ? row.restarts : null;
  const pr = "pr_key" in row ? row.pr_key : null;
  return !(restarts === 0 && typeof pr === "string" && pr.toLowerCase() === prKey.toLowerCase());
}

// ── Persistence ────────────────────────────────────────────────────────────────────────────────

export type FollowUpStatus = "pending" | "review" | "approved" | "held" | "close" | "dispatched" | "closed" | "skipped" | "listed" | "auto-accept";

export interface FollowUpRow {
  pr_key: string;
  issue_ref: string;
  issue_url: string;
  source: string;
  parent_ref: string | null;
  epic_key: string | null;
  depth: number;
  policy: string;
  status: FollowUpStatus;
  reason: string | null;
  base_branch: string;
  converge: number;
  auto_merge: number;
  dispatch_attempts: number;
  dispatch_error: string | null;
  dispatch_last_attempt_at: string | null;
  dispatch_claimed_at: string | null;
  dispatched_at: string | null;
  close_attempts?: number | null;
  close_last_attempt_at?: string | null;
  /** Checkpoint: the close itself succeeded on GitHub; only the attribution comment remains. */
  closed_on_github_at?: string | null;
}

/** Record (upsert) a per-run follow-up policy override for a subject key (PR or issue). */
export function setFollowUpPolicy(data: DataLayer, subjectKey: string, policy: FollowUpPolicy): void {
  data
    .source()
    .db.run(
      "INSERT INTO followup_policies (subject_key, policy, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(subject_key) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at",
      [subjectKey, policy, new Date().toISOString()],
    );
}

/** Drop a subject's per-run override (a NEW run admitted without `followUps` gets the repo default). */
export async function clearFollowUpPolicy(data: DataLayer, subjectKey: string): Promise<void> {
  await data.table("followup_policies", "subject_key").delete(subjectKey);
}

export function followUpsForPr(data: DataLayer, prKey: string): FollowUpRow[] {
  return data.source().db.all<FollowUpRow>("SELECT * FROM followups WHERE pr_key = ? ORDER BY issue_ref", [prKey]);
}

function setStatus(data: DataLayer, prKey: string, issueRef: string, status: FollowUpStatus, reason: string | null, at: string): void {
  data
    .source()
    .db.run("UPDATE followups SET status = ?, reason = ?, updated_at = ? WHERE pr_key = ? AND issue_ref = ?", [status, reason, at, prKey, issueRef]);
}

// ── Parent derivation (settings inheritance + epic membership) ─────────────────────────────────

export interface FollowUpParent {
  /** The parent issue/epic the PR delivered (`owner/repo#N`), or the PR itself when unknown. */
  parentRef: string;
  epicKey: string | null;
  baseBranch: string;
  converge: boolean;
  autoMerge: boolean;
}

/** Derive the merged PR's parent run and the settings a follow-up inherits: the single-issue feature
 *  run that opened it, else the epic whose slice it is, else the bare PR (converge on, merge as asked). */
export function followUpParent(data: DataLayer, prKey: string, prText: string | null, prBase: string | null): FollowUpParent {
  const db = data.source().db;
  type ParentRun = { feature_key: string; base_branch: string; converge: number; auto_merge: number; epic_key: string | null };
  // Epic membership is resolved from the PRODUCING incarnation (issue #1409 review): the live run's
  // `epic_member_runs` row, or — after a re-seed nulled its `pr_key` — the replaced incarnation's
  // snapshot in `epic_member_prior_runs`. Never historical `followups.epic_key`, which would re-join an
  // epic a standalone re-seed left.
  const feature =
    db.all<ParentRun>(
      "SELECT f.feature_key, f.base_branch, f.converge, f.auto_merge, m.epic_key FROM feature_runs f LEFT JOIN epic_member_runs m ON m.feature_key = f.feature_key WHERE f.pr_key = ? COLLATE NOCASE ORDER BY f.updated_at DESC",
      [prKey],
    )[0] ??
    // A restart nulled the run's `pr_key`: its recorded prior-run settings are the parent.
    db.all<ParentRun>(
      "SELECT r.feature_key, r.base_branch, r.converge, r.auto_merge, m.epic_key FROM followup_prior_runs r LEFT JOIN epic_member_prior_runs m ON m.pr_key = r.pr_key WHERE r.pr_key = ? COLLATE NOCASE",
      [prKey],
    )[0] ??
    // A cleanly-harvested prior PR has no `followup_prior_runs` row; its membership snapshot still
    // names the producing run and epic.
    db.all<ParentRun>(
      "SELECT m.feature_key, f.base_branch, f.converge, f.auto_merge, m.epic_key FROM epic_member_prior_runs m JOIN feature_runs f ON f.feature_key = m.feature_key WHERE m.pr_key = ? COLLATE NOCASE",
      [prKey],
    )[0];
  const plan = db.all<{ plan_key: string; base_branch: string | null; auto_merge: number | null }>(
    "SELECT p.plan_key, p.base_branch, p.auto_merge FROM plan_tasks t JOIN plans p ON p.plan_key = t.plan_key WHERE t.pr_key = ? COLLATE NOCASE ORDER BY t.updated_at DESC",
    [prKey],
  )[0];
  const pr = db.all<{ merge_requested: number | null }>("SELECT merge_requested FROM pull_requests WHERE pr_key = ?", [prKey])[0];
  const epicKey = plan?.plan_key ?? feature?.epic_key ?? null;
  // The PR's CURRENT merge setting wins (an operator may have disabled auto-merge on an adopted PR,
  // which `submitPr` records on `merge_requested`); the run's original flag is only a fallback.
  const current = pr?.merge_requested === null || pr?.merge_requested === undefined ? null : Number(pr.merge_requested) === 1;
  if (feature) {
    const autoMerge = current ?? feature.auto_merge === 1;
    // autoMerge ⇒ converge (the `resolveFeatureFlags` implication): a raise-only feature whose PR was
    // later enrolled with auto-merge must still converge its follow-up, or merge is silently skipped.
    return { parentRef: feature.feature_key, epicKey, baseBranch: feature.base_branch, converge: feature.converge === 1 || autoMerge, autoMerge };
  }
  if (plan) {
    return { parentRef: plan.plan_key, epicKey, baseBranch: plan.base_branch ?? prBase ?? "main", converge: true, autoMerge: current ?? Number(plan.auto_merge ?? 1) === 1 };
  }
  const parsed = parsePr(prKey);
  // A closing ref wins; else a non-closing `Part of #N` / `Refs #N` subject (a provenance-only
  // follow-up names that issue as its parent, so the PR key would never match it).
  const closing = parsed && prText ? parseClosingIssueNumbers(prText, parsed.repo) : [];
  const linked = parsed && prText ? parseLinkedIssueNumbers(prText, parsed.repo) : [];
  const subject = closing[0] ?? linked[0];
  return {
    parentRef: parsed && subject !== undefined ? `${parsed.repo}#${subject}` : prKey,
    epicKey,
    baseBranch: prBase ?? "main",
    converge: true,
    autoMerge: Number(pr?.merge_requested ?? 0) === 1,
  };
}

/** The follow-up chain depth of a new follow-up of `parentRef`: one deeper than the parent's own row. */
export function followUpDepth(data: DataLayer, parentRef: string): number {
  const row = data.source().db.all<{ depth: number }>("SELECT MAX(depth) AS depth FROM followups WHERE issue_ref = ? COLLATE NOCASE", [parentRef])[0];
  return Number(row?.depth ?? 0) + 1;
}

/** How many follow-ups of this parent (epic, else parent issue) have been auto-dispatched/approved. */
export function followUpParentCount(data: DataLayer, parent: FollowUpParent): number {
  const row = parent.epicKey
    ? data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM followups WHERE epic_key = ? AND status IN ('approved','dispatched') AND policy = 'dispatch'", [parent.epicKey])[0]
    : data.source().db.all<{ n: number }>("SELECT COUNT(*) AS n FROM followups WHERE parent_ref = ? AND status IN ('approved','dispatched') AND policy = 'dispatch'", [parent.parentRef])[0];
  return Number(row?.n ?? 0);
}

/** Derive a DONE plan's delivery (`converging` while its slice PRs are in review); injected so this
 *  module never imports the service layer. Absent ⇒ a done plan is not converging. */
export type PlanDeliveryReader = (plan: TrackedPlan) => Promise<string | null>;

/** Is a run or epic for this issue live right now? ONE canonical ownership predicate
 *  (`isLiveDeliveryOwner`, app/issueOwnership.ts) over the TRACKING views: a live epic plan (incl. a
 *  done plan whose slice PRs still converge), a dispatched live feature run, or a converging run whose
 *  PR is still in review. An unknown answer fails closed (live). */
/** Resolve a stored key case-insensitively (GitHub `owner/repo` is case-insensitive; Urban's `get`
 *  is a plain `=`). `undefined` when absent; THROWS on an ambiguous match (fail closed — the caller
 *  must treat the answer as unknown, never guess which row owns the issue). */
export function resolveKeyNocase(data: DataLayer, table: "plans" | "feature_runs", column: "plan_key" | "feature_key", key: string): string | undefined {
  const rows = data.source().db.all<Record<string, string>>(`SELECT ${column} AS k FROM ${table} WHERE ${column} = ? COLLATE NOCASE LIMIT 2`, [key]);
  if (rows.length > 1) throw new Error(`ambiguous ${table} key ${key}: several rows match case-insensitively`);
  return rows[0]?.k;
}

export async function hasLiveRun(data: DataLayer, issueRef: string, planDelivery?: PlanDeliveryReader): Promise<boolean> {
  // An ownership-read failure (e.g. an ambiguous case-variant key) is UNKNOWN ⇒ live (fail closed),
  // never a rejection: a throw here would abort a whole harvest and starve later siblings (#1768).
  try {
    return await liveOwnerOrUnknown(data, issueRef, planDelivery);
  } catch {
    return true;
  }
}

async function liveOwnerOrUnknown(data: DataLayer, issueRef: string, planDelivery?: PlanDeliveryReader): Promise<boolean> {
  const owner = await isLiveDeliveryOwner(issueRef, {
    plan: async (k) => {
      const p = resolveKeyNocase(data, "plans", "plan_key", k);
      const tracked = p ? await plansTracking(data).get(p) : undefined;
      if (!tracked) return null;
      return { ...tracked, delivery: planDelivery ? await planDelivery(tracked) : null };
    },
    run: async (k) => {
      const r = resolveKeyNocase(data, "feature_runs", "feature_key", k);
      return r ? ((await featureRunsTracking(data).get(r)) ?? null) : null;
    },
    pr: (k) => derivedTrackingTable<{ derived_status: string; process_key?: string | null }>(data, "pull_requests", "pr_key").get(k),
    planActive: activeStatusesFor("plans"),
    runActive: activeStatusesFor("feature_runs"),
    prActive: activeStatusesFor("pull_requests"),
  });
  return owner !== false;
}

/** Has this issue already been approved/dispatched (from any merged PR)? */
export function alreadyHandled(data: DataLayer, issueRef: string): boolean {
  return data.source().db.all("SELECT 1 FROM followups WHERE issue_ref = ? COLLATE NOCASE AND status IN ('approved','dispatched','auto-accept') LIMIT 1", [issueRef]).length > 0;
}

/** A follow-up target's GitHub state; `null` = unreadable. */
export type FollowUpIssueState = "open" | "closed" | "pull_request" | null;

/** Pure: the policy decision for one harvested follow-up. */
export function decideFollowUp(input: {
  policy: FollowUpPolicy;
  issueState: FollowUpIssueState;
  liveRun: boolean;
  /** Another merged PR already dispatched/approved this issue. */
  handled?: boolean;
  repoConfigured: boolean;
  /** Issue #1308: who filed the target — an agent (body carries the `nwf:followup` provenance marker /
   *  an auto-accept follow-up) or a human who opted the issue in (the {@link FOLLOWUP_OPT_IN_LABEL}
   *  label). Anything else is never auto-dispatched (absent = not agent-filed, fail closed). */
  agentFiledOrOptedIn?: boolean;
  depth: number;
  parentCount: number;
  maxDepth?: number;
  parentCap?: number;
}): { status: FollowUpStatus; reason: string | null } {
  if (input.issueState === "closed") return { status: "skipped", reason: "issue is closed" };
  if (input.issueState === "pull_request") return { status: "skipped", reason: "reference is a pull request, not an issue" };
  if (input.liveRun) return { status: "skipped", reason: "a run is already live for this issue" };
  if (input.handled) return { status: "skipped", reason: "already handled from another merged PR" };
  if (!input.repoConfigured) return { status: "skipped", reason: "repo is not configured for nwf" };
  // Unreadable state (null): never auto-dispatch; the dispatch path re-reads the state before any start.
  if (input.issueState === null && input.policy === "off") return { status: "listed", reason: "follow-up policy is off (issue state could not be read)" };
  if (input.issueState === null) return { status: "review", reason: "issue state could not be read (missing or unreachable) — verify before approving" };
  if (input.policy === "off") return { status: "listed", reason: "follow-up policy is off" };
  if (input.policy === "dispatch") {
    const maxDepth = input.maxDepth ?? DEFAULT_FOLLOWUP_MAX_DEPTH;
    const cap = input.parentCap ?? DEFAULT_FOLLOWUP_PARENT_CAP;
    if (input.depth > maxDepth) return { status: "review", reason: `follow-up depth ${input.depth} exceeds the limit ${maxDepth}` };
    if (input.parentCount >= cap) return { status: "review", reason: `parent already auto-dispatched ${input.parentCount} follow-up(s) (cap ${cap})` };
    if (input.agentFiledOrOptedIn !== true) return { status: "review", reason: FOLLOWUP_NOT_AGENT_FILED_REASON };
    return { status: "approved", reason: FOLLOWUP_AUTO_DISPATCH_REASON };
  }
  return { status: "review", reason: null };
}

/** Issue #1308: the label a human puts on an issue they filed to opt it in to follow-up auto-dispatch. */
export const FOLLOWUP_OPT_IN_LABEL = "nwf:auto-dispatch";
/** Issue #1308: the reason stamped on a row the `dispatch` POLICY (not an operator) approved, so the
 *  dispatch stage can re-check the repo's config before acting on it. */
export const FOLLOWUP_AUTO_DISPATCH_REASON = "auto-dispatch (follow-up policy)";
/** Issue #1308: the reason stamped on a row an OPERATOR approved (review task / list "Dispatch"). Only this
 *  marker exempts an approved row from the policy re-check: any other approved row — including a legacy
 *  policy approval persisted before provenance existed (`reason = NULL`) — is re-checked (fail closed). */
export const FOLLOWUP_OPERATOR_APPROVED_REASON = "approved by the operator";
export const FOLLOWUP_NOT_AGENT_FILED_REASON = `issue was not filed by an agent and is not opted in (label \`${FOLLOWUP_OPT_IN_LABEL}\`) — review before dispatching`;

/** Pure (issue #1308): an issue is agent-filed when its body carries the follow-up provenance marker,
 *  or opted in by a human via {@link FOLLOWUP_OPT_IN_LABEL}. */
export function issueAgentFiledOrOptedIn(issue: { body: string; labels: readonly string[] }): boolean {
  return parseFollowUpProvenance(issue.body) !== null || issue.labels.some((l) => l.toLowerCase() === FOLLOWUP_OPT_IN_LABEL);
}

// ── GitHub seam ────────────────────────────────────────────────────────────────────────────────

export interface FollowUpGithub {
  /** Title, body, base ref and every commit message of a merged PR; null when unreadable. */
  prTexts(
    repo: string,
    number: number,
  ): Promise<{
    title: string;
    body: string;
    baseRef: string | null;
    headRef: string | null;
    commitMessages: string[];
    mergedAt: string | null;
    /** Issue #2021: set when the commit list cannot be read in full even past GitHub's 250-commit cap;
     *  the harvest proceeds with what is readable and raises one notice instead of retrying forever. */
    commitsIncomplete?: { readable: number; total: number };
  } | null>;
  /** Issues (in the PR's repo, by trusted authors) carrying a provenance marker naming `prKey` or the
   *  PR's head branch. Candidates only — the caller re-checks the parsed marker. */
  issuesWithProvenance(repo: string, prKey: string, headRef: string | null): Promise<Array<{ number: number; url: string; body: string; createdAt: string | null }>>;
  /** `pull_request` — the number names a PR (the issues endpoint returns those too): never acted on. */
  issueState(repo: string, number: number): Promise<FollowUpIssueState>;
  /** Issue #1308: the issue's body and label names (for the agent-filed / opt-in check); null when unreadable. */
  issueOrigin(repo: string, number: number): Promise<{ body: string; labels: string[] } | null>;
  /** Close the issue as not planned (idempotent). */
  closeIssue(repo: string, number: number): Promise<void>;
  /** Post a comment on the issue. */
  commentIssue(repo: string, number: number, body: string): Promise<void>;
  /** Issue #1413: does any comment on the issue contain `marker`? null when unreadable (decide nothing). */
  hasComment(repo: string, number: number, marker: string): Promise<boolean | null>;
  /** Is the PR merged on GitHub (for a converged-but-unmarked row)? */
  isMerged(prKey: string): Promise<boolean>;
}

export interface FollowUpPassDeps {
  github: FollowUpGithub;
  engine: Pick<EngineClient, "createInstance" | "searchVariables" | "searchProcessInstances">;
  /** The repo's default policy (merge-protocol `followUps`); null when unset. MUST throw when the
   *  descriptor is unreadable, so the harvest retries instead of persisting a wrong default. */
  repoPolicy(repo: string): Promise<FollowUpPolicy | null>;
  /** Dispatch-time re-check of the repo default: MUST be an UNCACHED read that returns null only for a
   *  confirmed-absent policy and throws on any read failure (so a stale cached `dispatch` can never start
   *  work after auto-dispatch was switched off). Defaults to {@link repoPolicy}. */
  dispatchRepoPolicy?(repo: string): Promise<FollowUpPolicy | null>;
  /** Is nwf configured for this repo? Default: the app has run anything on it. */
  repoConfigured?(repo: string): boolean;
  dispatch: FollowUpDispatchDeps;
  /** A done plan's delivery (service `derivePlanDelivery`), so an epic still converging owns its issue. */
  planDelivery?: PlanDeliveryReader;
  now?: Date;
  log?(msg: string): void;
}

/** Default "configured" check: the app already tracks a PR or run on the repo. */
export function repoKnown(data: DataLayer, repo: string): boolean {
  const db = data.source().db;
  return (
    db.all("SELECT 1 FROM pull_requests WHERE repo = ? COLLATE NOCASE LIMIT 1", [repo]).length > 0 ||
    db.all("SELECT 1 FROM feature_runs WHERE repo = ? COLLATE NOCASE LIMIT 1", [repo]).length > 0 ||
    db.all("SELECT 1 FROM plans WHERE repo = ? COLLATE NOCASE LIMIT 1", [repo]).length > 0
  );
}

// ── The pass ───────────────────────────────────────────────────────────────────────────────────

/** Poller pass (idempotent across passes and restarts): harvest newly merged PRs, apply policy, open
 *  one review task per PR, then dispatch/close decided follow-ups. Returns counts for tests/logs. */
export async function pollFollowUps(data: DataLayer, deps: FollowUpPassDeps): Promise<{ harvested: number; reviews: number; dispatched: number; closed: number }> {
  const now = deps.now ?? new Date();
  const log = deps.log ?? ((m: string) => console.warn(m));
  let harvested = 0;
  for (const pr of mergedUnharvested(data, new Date(now.getTime() - HARVEST_WINDOW_MS).toISOString())) {
    try {
      if (await harvestPr(data, deps, pr, now)) harvested++;
    } catch (err) {
      log(`follow-ups: harvest of ${pr.pr_key} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await deliverIncompleteNotices(data, deps.github, now, log);
  // Issue #1299 review: claim stamps and grace ages read a LIVE clock, not the pass-start `now`, so slow
  // harvest work earlier in the pass can never consume a fresh claim's consistency grace.
  const fixedNow = deps.now;
  const clock = fixedNow ? () => fixedNow : () => new Date();
  const reviews = await openReviewTasks(data, deps, clock, log);
  const configured = deps.repoConfigured ?? ((repo: string) => repoKnown(data, repo));
  const autoDispatchOn = async (r: FollowUpRow): Promise<boolean> => {
    const pr = parsePr(r.pr_key);
    const runPolicy = readFollowUpPolicy(data, [r.pr_key, r.parent_ref, r.epic_key]);
    return resolveFollowUpPolicy(runPolicy, runPolicy || !pr ? null : await (deps.dispatchRepoPolicy ?? deps.repoPolicy)(pr.repo)) === "dispatch";
  };
  const dispatched = await dispatchApproved(data, deps.dispatch, deps.planDelivery, deps.github, configured, autoDispatchOn, now, log);
  const closed = await closeRequested(data, deps.github, deps.planDelivery, configured, now, log);
  return { harvested, reviews, dispatched, closed };
}

/** Only PRs that landed recently are harvested, so enabling the pipeline never back-fills a review task
 *  for every PR merged before it existed. */
export const HARVEST_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** Minimum interval between GitHub merge probes of one still-unmerged `converged` PR. */
export const FOLLOWUP_MERGE_PROBE_MS = 30 * 60_000;

function mergedUnharvested(data: DataLayer, since: string): Array<{ pr_key: string; repo: string; number: number; status: string }> {
  const db = data.source().db;
  const enrolled = db.all<{ pr_key: string; repo: string; number: number; status: string }>(
    "SELECT p.pr_key, p.repo, p.number, p.status FROM pull_requests p LEFT JOIN followup_harvests h ON h.pr_key = p.pr_key " +
      "WHERE h.pr_key IS NULL AND (p.status = 'converged' " +
      // An unmerged `converged` PR stays probe-eligible however long ago it converged (the probe is
      // throttled); the recency window applies only to a recorded merge.
      "OR ((p.status = 'merged' OR p.merged_at IS NOT NULL) AND COALESCE(p.merged_at, p.updated_at) >= ?) " +
      // A harvest that persisted rows then failed stays retry-eligible regardless of the window, so its
      // already-saved `review` rows are never stranded without a ledger row.
      "OR ((p.status = 'merged' OR p.merged_at IS NOT NULL) AND EXISTS (SELECT 1 FROM followups f WHERE f.pr_key = p.pr_key)))",
    [since],
  );
  // A raise-only feature run (`converge: false`) records its PR only on `feature_runs` and never enrols
  // it in convergence, so no merge pass scans it. Discover it here WITHOUT enrolling it: it rides the
  // same throttled merge probe as an unmerged `converged` PR (status `converged` selects that path).
  const raiseOnly = db.all<{ pr_key: string; repo: string }>(
    "SELECT DISTINCT f.pr_key, f.repo FROM feature_runs f LEFT JOIN followup_harvests h ON h.pr_key = f.pr_key " +
      "WHERE f.converge = 0 AND f.pr_key IS NOT NULL AND f.pr_key <> '' AND h.pr_key IS NULL " +
      "AND NOT EXISTS (SELECT 1 FROM pull_requests p WHERE p.pr_key = f.pr_key COLLATE NOCASE) " +
      // A previous run's PR whose `feature_runs.pr_key` a restart nulled (recorded by the re-seed).
      "UNION SELECT r.pr_key, '' FROM followup_prior_runs r LEFT JOIN followup_harvests h ON h.pr_key = r.pr_key " +
      "WHERE h.pr_key IS NULL AND NOT EXISTS (SELECT 1 FROM pull_requests p WHERE p.pr_key = r.pr_key COLLATE NOCASE) " +
      "AND NOT EXISTS (SELECT 1 FROM feature_runs f2 WHERE f2.pr_key = r.pr_key COLLATE NOCASE)",
  );
  const out = [...enrolled];
  for (const r of raiseOnly) {
    const pr = parsePr(r.pr_key);
    if (pr) out.push({ pr_key: r.pr_key, repo: pr.repo, number: pr.number, status: "converged" });
  }
  return out;
}

async function harvestPr(data: DataLayer, deps: FollowUpPassDeps, pr: { pr_key: string; repo: string; number: number; status: string }, now: Date): Promise<boolean> {
  const db = data.source().db;
  const at = now.toISOString();
  // A review-only run parked at `converged` that the operator merged on GitHub: confirm the merge.
  // The probe is throttled per PR so an unmerged converged PR is not re-probed on every pass.
  if (pr.status === "converged") {
    const last = db.all<{ probed_at: string }>("SELECT probed_at FROM followup_merge_probes WHERE pr_key = ?", [pr.pr_key])[0];
    if (last && now.getTime() - Date.parse(last.probed_at) < FOLLOWUP_MERGE_PROBE_MS) return false;
    await persistFollowUp(data, "INSERT INTO followup_merge_probes (pr_key, probed_at) VALUES (?, ?) ON CONFLICT(pr_key) DO UPDATE SET probed_at = excluded.probed_at", [pr.pr_key, at]);
    if (!(await deps.github.isMerged(pr.pr_key))) return false;
  }
  const texts = await deps.github.prTexts(pr.repo, pr.number);
  if (texts === null) throw new Error("PR body/commits unreadable");
  // A probe-confirmed merge (converged / raise-only) carries no local merge time, so the no-backfill
  // window is applied to GitHub's `merged_at` here. An out-of-window merge is finalized empty — unless
  // an earlier harvest already persisted rows, which stays retry-eligible exactly like the SQL path.
  // EVERY candidate (issue #1259 review): a locally `merged` row's `merged_at` can be reconciliation
  // time (`writeTerminalPrRowLocked`), so GitHub's real merge time is the only trustworthy window input.
  {
    const mergedMs = Date.parse(texts.mergedAt ?? "");
    if (!Number.isFinite(mergedMs)) throw new Error("PR merge time unreadable");
    const started = db.all("SELECT 1 FROM followups WHERE pr_key = ? LIMIT 1", [pr.pr_key]).length > 0;
    if (!started && now.getTime() - mergedMs > HARVEST_WINDOW_MS) {
      await persistFollowUp(data, "INSERT OR IGNORE INTO followup_harvests (pr_key, harvested_at, followup_count, skipped) VALUES (?, ?, 0, 1)", [pr.pr_key, at]);
      return false;
    }
  }
  const allText = [texts.title, texts.body, ...texts.commitMessages].join("\n\n");
  const parent = followUpParent(data, pr.pr_key, `${texts.title}\n${texts.body}`, texts.baseRef);

  const found = new Map<string, { url: string; source: string }>();
  for (const ref of parseFollowUpRefs(allText, pr.repo)) {
    const key = `${ref.repo}#${ref.number}`;
    found.set(key.toLowerCase(), { url: `https://github.com/${ref.repo}/issues/${ref.number}`, source: "linked" });
  }
  for (const issue of await deps.github.issuesWithProvenance(pr.repo, pr.pr_key, texts.headRef)) {
    const prov = parseFollowUpProvenance(issue.body);
    if (!provenanceNames(prov, pr.pr_key, texts.headRef, parent.parentRef)) continue;
    const key = `${pr.repo}#${issue.number}`.toLowerCase();
    // Branch-only match: an issue already harvested under ANOTHER PR belongs to that earlier run
    // incarnation (same reused branch), never to this one — it must not inherit this parent's policy.
    if (!(prov?.pr && prov.pr.toLowerCase() === pr.pr_key.toLowerCase())) {
      const prior = db.all("SELECT 1 FROM followups WHERE issue_ref = ? COLLATE NOCASE AND pr_key <> ? LIMIT 1", [`${pr.repo}#${issue.number}`, pr.pr_key]);
      if (prior.length > 0) continue;
      // A branch is reused across restarts of the same issue (issue #1519): an issue filed AFTER this
      // PR merged was filed by a LATER run on the same branch, never this one. Its filing time must
      // fall inside this run's window; an unreadable filing time fails closed (not harvested).
      if (!filedBeforeMerge(issue.createdAt, texts.mergedAt)) continue;
      // The merge cutoff alone is not a run identity (PR #1546 review): a restart may start before this
      // PR merges, and a newer PR's cutoff also admits an older run's issues. The branch marker carries no
      // unique run id, so once the parent has had MORE THAN ONE run incarnation a branch-only match is
      // ambiguous and fails closed — only a `pr=` marker or an explicit link attributes it.
      if (parentHasOtherIncarnation(db, parent.parentRef, pr.pr_key)) continue;
    }
    if (!found.has(key)) found.set(key, { url: issue.url, source: "provenance" });
  }
  // The auto-accept follow-up is one case of the pipeline: listed here, dispatched by its own ledger
  // through the shared dispatch loop (`pollAutoAcceptFollowUps` → `runFollowUpDispatches`).
  // Only a FULLY applied acceptance (`comment_posted = 1`) is delegated to the auto-accept dispatcher,
  // which dispatches only those rows; a pending one goes through the normal follow-up policy instead.
  const autoAccepted = new Set<string>();
  // Read through the serial queue so an uncommitted (possibly rolled-back) auto-accept write is never
  // observed: the decision derived here is persisted by a queued insert that outlives that transaction.
  const acceptRows = await serialSync(() =>
    db.all<{ followup_issue: string; followup_url: string | null; comment_posted: number | null }>(
      "SELECT followup_issue, followup_url, comment_posted FROM auto_accept_decisions WHERE pr_key = ? AND decision = 'accept' AND followup_issue IS NOT NULL",
      [pr.pr_key],
    ),
  );
  for (const r of acceptRows) {
    const key = r.followup_issue.toLowerCase();
    if (Number(r.comment_posted) === 1) {
      autoAccepted.add(key);
      found.set(key, { url: r.followup_url ?? "", source: "auto-accept" });
    } else if (!found.has(key)) found.set(key, { url: r.followup_url ?? "", source: "auto-accept" });
  }

  const runPolicy = readFollowUpPolicy(data, [pr.pr_key, parent.parentRef, parent.epicKey]);
  const policy = resolveFollowUpPolicy(runPolicy, runPolicy ? null : await deps.repoPolicy(pr.repo));
  const configured = deps.repoConfigured ?? ((repo: string) => repoKnown(data, repo));
  const log = deps.log ?? ((m: string) => console.warn(m));
  for (const [lowerKey, f] of found) {
    // Issue #1389: each reference is handled on its own — a failure on one (e.g. a missing issue whose
    // state read throws) is logged and that ref skipped, never aborting the harvest of its siblings.
    try {
      await harvestRef(lowerKey, f);
    } catch (err) {
      log(`follow-ups: ${pr.pr_key}: skipped reference ${lowerKey}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  async function harvestRef(lowerKey: string, f: { url: string; source: string }): Promise<void> {
    const parsed = parseIssue(lowerKey);
    if (!parsed) return;
    // Keep the PR's own spelling for the key when the ref is in the PR's repo.
    const issueRef = parsed.repo.toLowerCase() === pr.repo.toLowerCase() ? `${pr.repo}#${parsed.number}` : `${parsed.repo}#${parsed.number}`;
    if (issueRef.toLowerCase() === parent.parentRef.toLowerCase()) return;
    const depth = followUpDepth(data, parent.parentRef);
    let decision: { status: FollowUpStatus; reason: string | null };
    if (autoAccepted.has(lowerKey)) decision = { status: "auto-accept", reason: "dispatched by the auto-accept ledger" };
    else {
      // An unconfigured repo is skipped without a state read: an inaccessible repo's 404 must not
      // abort the harvest and starve valid sibling follow-ups of their review task.
      const repoConfigured = configured(parsed.repo);
      const observedClosed = await deferredClosedObserver(data.source().db);
      const issueState = repoConfigured ? await deps.github.issueState(parsed.repo, parsed.number) : null;
      // Issue #2028: observed closed, so its Deferred row (if any) closes now — no extra GitHub call.
      if (issueState === "closed") await observedClosed(parsed.repo, parsed.number);
      // An unreadable state for a configured repo (transient error OR a permanent 404 — the seam
      // cannot tell them apart) is isolated to this ref (`decideFollowUp` maps it to a human
      // `review`/`listed` row, never an auto-dispatch) — but only AFTER the local ownership and
      // dedup guards: unreadability must never override a live run or a prior dispatch known locally.
      decision = decideFollowUp({
        policy,
        issueState,
        liveRun: await hasLiveRun(data, issueRef, deps.planDelivery),
        handled: alreadyHandled(data, issueRef),
        repoConfigured,
        // Only consulted for an auto-dispatch; a provenance hit was already checked for the marker.
        agentFiledOrOptedIn:
          policy === "dispatch" && repoConfigured && issueState === "open"
            ? f.source === "provenance" || (await agentFiledOrOptedIn(deps.github, parsed.repo, parsed.number))
            : false,
        depth,
        parentCount: followUpParentCount(data, parent),
      });
    }
    await persistFollowUp(
      data,
      "INSERT OR IGNORE INTO followups (pr_key, issue_ref, issue_url, source, parent_ref, epic_key, depth, policy, status, reason, " +
        "base_branch, converge, auto_merge, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        pr.pr_key,
        issueRef,
        f.url || `https://github.com/${parsed.repo}/issues/${parsed.number}`,
        f.source,
        parent.parentRef,
        parent.epicKey,
        depth,
        autoAccepted.has(lowerKey) ? "dispatch" : policy,
        decision.status,
        decision.reason,
        parent.baseBranch,
        parent.converge ? 1 : 0,
        parent.autoMerge ? 1 : 0,
        at,
        at,
      ],
    );
  }
  // The notice is recorded WITH the finalized harvest (one statement), so it is never lost to a failed
  // comment and never posted for a harvest that is retried; `deliverIncompleteNotices` posts it.
  const notice = texts.commitsIncomplete ? incompleteCommitsNotice(texts.commitsIncomplete) : null;
  if (texts.commitsIncomplete) log(`follow-ups: ${pr.pr_key}: commit list incomplete (${texts.commitsIncomplete.readable} of ${texts.commitsIncomplete.total} readable); harvested without the rest`);
  await persistFollowUp(data, "INSERT OR IGNORE INTO followup_harvests (pr_key, harvested_at, followup_count, incomplete_notice) VALUES (?, ?, ?, ?)", [pr.pr_key, at, found.size, notice]);
  return true;
}

/** Issue #2021: marks the one notice posted on a merged PR whose commit list stayed incomplete. */
export const FOLLOWUP_INCOMPLETE_COMMITS_MARKER = "<!-- nwf:followup-harvest-incomplete-commits -->";

/** Pure (issue #2021): the PR comment naming the commits an incomplete harvest skipped. */
function incompleteCommitsNotice(c: { readable: number; total: number }): string {
  return (
    `Follow-up harvest: only ${c.readable} of this PR's ${c.total} commits could be read, so follow-up references in the other ${c.total - c.readable} commit message(s) were skipped. ` +
    `The PR body, provenance-marked issues and linked issues were harvested. Link any follow-up deferred only in a skipped commit message by hand.\n\n${FOLLOWUP_INCOMPLETE_COMMITS_MARKER}\n<!-- nano-agent -->`
  );
}

/** Issue #2021: how long after the harvest an undeliverable notice is retried (e.g. a locked PR). */
export const FOLLOWUP_NOTICE_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** Issue #2021: deliver every pending incomplete-commits notice, independently of the (finalized)
 *  harvest. It posts only once the marker is CONFIRMED absent, so a lost response never duplicates it;
 *  an unreadable scan or a failed post is logged and retried with backoff until the window closes. */
async function deliverIncompleteNotices(data: DataLayer, github: FollowUpGithub, now: Date, log: (m: string) => void): Promise<void> {
  // Queued read: it must never act on a harvest another handler's open transaction could still roll back.
  const pending = await serialSync(() => data.source().db.all<{ pr_key: string; harvested_at: string; incomplete_notice: string; incomplete_notice_attempts: number | null; incomplete_notice_last_at: string | null }>(
    "SELECT pr_key, harvested_at, incomplete_notice, incomplete_notice_attempts, incomplete_notice_last_at FROM followup_harvests WHERE incomplete_notice IS NOT NULL",
  ));
  for (const n of pending) {
    const attempts = Number(n.incomplete_notice_attempts ?? 0);
    const last = Date.parse(n.incomplete_notice_last_at ?? "");
    if (Number.isFinite(last) && now.getTime() - last < followUpBackoffMs(attempts)) continue;
    const settle = () => persistFollowUp(data, "UPDATE followup_harvests SET incomplete_notice = NULL WHERE pr_key = ?", [n.pr_key]);
    try {
      const pr = parsePr(n.pr_key);
      if (!pr) throw new Error("unparseable PR key");
      const posted = await github.hasComment(pr.repo, pr.number, FOLLOWUP_INCOMPLETE_COMMITS_MARKER);
      if (posted === null) throw new Error("PR comments unreadable");
      if (!posted) await github.commentIssue(pr.repo, pr.number, n.incomplete_notice);
      await settle();
    } catch (err) {
      const giveUp = attempts > 0 && now.getTime() - Date.parse(n.harvested_at) >= FOLLOWUP_NOTICE_WINDOW_MS;
      log(`follow-ups: ${n.pr_key}: incomplete-commits notice not posted (${giveUp ? "giving up" : "will retry"}): ${err instanceof Error ? err.message : String(err)}`);
      if (giveUp) await settle();
      else await persistFollowUp(data, "UPDATE followup_harvests SET incomplete_notice_attempts = ?, incomplete_notice_last_at = ? WHERE pr_key = ?", [attempts + 1, now.toISOString(), n.pr_key]);
    }
  }
}

/** Pure: the review task's question — what merged and what it deferred. */
export function followUpReviewQuestion(prKey: string, rows: readonly Pick<FollowUpRow, "issue_ref" | "reason">[]): string {
  const list = rows.map((r) => `- ${r.issue_ref}${r.reason ? ` (${r.reason})` : ""}`).join("\n");
  return `PR ${prKey} merged and deferred ${rows.map((r) => r.issue_ref).join(", ")}.\n\n${list}\n\nMove each follow-up into Dispatch, Hold or Close.`;
}

/** Issue #1299: how long an unfinished review claim (claimed, no instance key recorded) must age before
 *  an engine search that finds NO instance for it is trusted as "none exists" — the variable read model is
 *  eventually consistent, so a just-created instance may not be searchable yet. */
export const FOLLOWUP_REVIEW_RECONCILE_GRACE_MS = 5 * 60_000;

/** Issue #1299: the stable engine identifier of ONE review-task claim — the PR key plus the claim stamp.
 *  Seeded on the instance as `followupReviewClaim`, so a claim whose `review_process_key` was never
 *  recorded (a crash after the claim, or a lost start response) can find the instance it created. It is
 *  per-claim, not per-PR, so a reopened review never adopts the PR's earlier (completed) instance. */
export function followUpReviewClaimToken(prKey: string, claimedAt: string): string {
  return `${prKey}@${claimedAt}`;
}

/** Issue #1299: reconcile every unfinished review claim before any new start. An instance carrying the
 *  claim's token is ADOPTED (its key recorded); a claim past the grace with NO such instance is released so
 *  this pass starts it afresh; an unreadable engine leaves the claim untouched (retry next pass) — a claim
 *  is never released without confirming that no instance exists, so a lost start never duplicates. */
async function reconcileReviewClaims(data: DataLayer, deps: FollowUpPassDeps, clock: () => Date, log: (m: string) => void): Promise<void> {
  const db = data.source().db;
  const unfinished = db.all<{ pr_key: string; review_claimed_at: string; review_claim_tokened: number | null }>(
    "SELECT pr_key, review_claimed_at, review_claim_tokened FROM followup_harvests WHERE review_claimed_at IS NOT NULL AND review_process_key IS NULL AND reviewed_at IS NULL",
  );
  for (const { pr_key, review_claimed_at, review_claim_tokened } of unfinished) {
    const token = followUpReviewClaimToken(pr_key, review_claimed_at);
    let found: string | undefined;
    try {
      const vars = await deps.engine.searchVariables({ name: FOLLOWUP_REVIEW_CLAIM_VAR, value: JSON.stringify(token) });
      found = vars.find((v) => v.name === FOLLOWUP_REVIEW_CLAIM_VAR && v.value === JSON.stringify(token))?.processInstanceKey;
      // A claim made before the token existed (an upgrade mid-claim) has a live instance carrying only
      // `followupPrKey`: adopt an ACTIVE token-less instance of this PR — a completed one is an earlier,
      // already-applied review and is never adopted.
      // Only a claim NOT stamped as tokened can be owned by a token-less instance: a tokened claim's own
      // instance always carries the token, so a token-less one is a stale earlier review.
      if (review_claim_tokened === null) found ??= await findLegacyReviewInstance(deps.engine, pr_key);
    } catch (err) {
      log(`follow-ups: review claim for ${pr_key} unverifiable, retrying next pass: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (found !== undefined) {
      await persistFollowUp(data, "UPDATE followup_harvests SET review_process_key = ? WHERE pr_key = ? AND review_claimed_at = ? AND review_process_key IS NULL", [
        String(found),
        pr_key,
        review_claimed_at,
      ]);
      continue;
    }
    const age = clock().getTime() - Date.parse(review_claimed_at);
    if (!Number.isFinite(age) || age >= FOLLOWUP_REVIEW_RECONCILE_GRACE_MS) {
      await persistFollowUp(data, "UPDATE followup_harvests SET review_claimed_at = NULL WHERE pr_key = ? AND review_claimed_at = ? AND review_process_key IS NULL", [pr_key, review_claimed_at]);
    }
  }
}

/** Issue #1299 review: an ACTIVE `followup-review` instance of this PR that predates the claim token. */
async function findLegacyReviewInstance(engine: FollowUpPassDeps["engine"], prKey: string): Promise<string | undefined> {
  const vars = await engine.searchVariables({ name: "followupPrKey", value: JSON.stringify(prKey) });
  const keys = [...new Set(vars.filter((v) => v.name === "followupPrKey" && v.value === JSON.stringify(prKey)).map((v) => String(v.processInstanceKey)))];
  for (const key of keys) {
    const claim = await engine.searchVariables({ processInstanceKey: key, name: FOLLOWUP_REVIEW_CLAIM_VAR });
    if (claim.some((v) => v.name === FOLLOWUP_REVIEW_CLAIM_VAR)) continue;
    const snap = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    if (snap.find((p) => String(p.processInstanceKey) === key)?.state === "ACTIVE") return key;
  }
  return undefined;
}

/** The engine variable carrying {@link followUpReviewClaimToken}. */
export const FOLLOWUP_REVIEW_CLAIM_VAR = "followupReviewClaim";

/** Start ONE `followup-review` instance per merged PR with `review` rows. Claimed before the start so a
 *  concurrent/replayed pass never opens a second task; the instance key is persisted after. An unfinished
 *  claim is reconciled against the engine first (issue #1299), and a failed start KEEPS its claim — the
 *  start may have succeeded with its response lost — so only the reconcile (no instance found) releases it. */
async function openReviewTasks(data: DataLayer, deps: FollowUpPassDeps, clock: () => Date, log: (m: string) => void): Promise<number> {
  const db = data.source().db;
  await reconcileReviewClaims(data, deps, clock, log);
  const pending = db.all<{ pr_key: string }>(
    "SELECT DISTINCT f.pr_key FROM followups f JOIN followup_harvests h ON h.pr_key = f.pr_key WHERE f.status = 'review' AND h.review_claimed_at IS NULL",
  );
  let opened = 0;
  for (const { pr_key } of pending) {
    const claimedAt = clock().toISOString();
    const claim = await persistFollowUp(data, "UPDATE followup_harvests SET review_claimed_at = ?, review_claim_tokened = 1 WHERE pr_key = ? AND review_claimed_at IS NULL " +
        "AND EXISTS (SELECT 1 FROM followups f WHERE f.pr_key = followup_harvests.pr_key AND f.status = 'review')",
      [claimedAt, pr_key],
    );
    if (claim.changes === 0) continue;
    const rows = followUpsForPr(data, pr_key).filter((r) => r.status === "review");
    const pr = parsePr(pr_key);
    try {
      const created = await deps.engine.createInstance({
        processDefinitionId: FOLLOWUP_REVIEW_PROCESS_ID,
        variables: {
          followupPrKey: pr_key,
          followupPrUrl: pr ? `https://github.com/${pr.repo}/pull/${pr.number}` : "",
          [FOLLOWUP_REVIEW_CLAIM_VAR]: followUpReviewClaimToken(pr_key, claimedAt),
          question: followUpReviewQuestion(pr_key, rows),
          dispatch: rows.map((r) => r.issue_ref).join(", "),
          hold: "",
          close: "",
        },
      });
      await persistFollowUp(data, "UPDATE followup_harvests SET review_process_key = ? WHERE pr_key = ?", [String(created.processInstanceKey), pr_key]);
      opened++;
    } catch (err) {
      // Keep the claim: the reconcile above adopts the instance if the start landed, or releases the
      // claim once the grace confirms none exists — never a blind release that could duplicate the task.
      log(`follow-ups: review task for ${pr_key} failed to start (reconciled on a later pass): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return opened;
}


/** Pure: split the operator's Dispatch / Hold / Close lists onto the PR's review rows. A ref named
 *  nowhere is held (never silently dispatched); a ref named twice takes the safest bucket. */
export function applyReviewDecisions(
  refs: readonly string[],
  lists: { dispatch: string; hold: string; close: string },
  repo: string,
): Map<string, "approved" | "held" | "close"> {
  const pick = (s: string) => new Set(parseRefList(s, repo).map((r) => r.toLowerCase()));
  const d = pick(lists.dispatch);
  const h = pick(lists.hold);
  const c = pick(lists.close);
  const out = new Map<string, "approved" | "held" | "close">();
  for (const ref of refs) {
    const k = ref.toLowerCase();
    out.set(ref, h.has(k) ? "held" : c.has(k) ? "close" : d.has(k) ? "approved" : "held");
  }
  return out;
}

/** Pure: a comma/space/newline-separated list of `#N` / `owner/repo#N` / issue URLs → canonical refs. */
export function parseRefList(s: string, repo: string): string[] {
  const out: string[] = [];
  for (const tok of s.split(/[\s,;]+/)) {
    const t = tok.trim();
    if (t === "") continue;
    if (/^#\d+$/.test(t)) out.push(`${repo}#${t.slice(1)}`);
    else {
      const p = parseIssue(t);
      if (p) out.push(`${p.repo}#${p.number}`);
    }
  }
  return out;
}

/** Record the review task's decisions (the `pr.followups-apply` worker). Idempotent: only `review`
 *  rows move, so a redelivered job is a no-op. When `reviewProcessKey` is given (the worker always passes
 *  its job's instance key) the decisions apply ONLY if that instance is the PR's CURRENT, not-yet-reviewed
 *  review task: a stale redelivery from a review since reopened by `requeueForReview` is a no-op. */
export function recordReviewDecisions(
  data: DataLayer,
  prKey: string,
  lists: { dispatch: string; hold: string; close: string },
  now: Date = new Date(),
  reviewProcessKey?: string,
  claimToken?: string,
): Record<string, number> {
  const pr = parsePr(prKey);
  if (reviewProcessKey !== undefined) {
    const db = data.source().db;
    const current = db.all<{ review_process_key: string | null; review_claimed_at: string | null; reviewed_at: string | null; review_claim_tokened: number | null }>(
      "SELECT review_process_key, review_claimed_at, reviewed_at, review_claim_tokened FROM followup_harvests WHERE pr_key = ?",
      [prKey],
    )[0];
    if (current && !current.reviewed_at && current.review_process_key === null && current.review_claimed_at !== null) {
      // Issue #1299 review: the review completed before reconciliation recorded its key (a lost start
      // response). Never throw here: an ordinary error burns the job's retries before the next poll can
      // reconcile, and nothing revives the resulting incident. A matching claim token proves this instance
      // IS the current claim; a pre-token (legacy) instance carries none, so it is adopted ONLY for a claim
      // made before tokens existed (`review_claim_tokened` NULL) — a tokened claim (e.g. one reopened by
      // `requeueForReview`) is owned by a tokened instance, so a token-less job is a stale earlier review.
      // A token for a DIFFERENT claim is a stale instance too: a no-op.
      const legacy = claimToken === undefined && current.review_claim_tokened === null;
      if (legacy || claimToken === followUpReviewClaimToken(prKey, current.review_claimed_at)) {
        db.run("UPDATE followup_harvests SET review_process_key = ? WHERE pr_key = ? AND review_claimed_at = ? AND review_process_key IS NULL", [
          reviewProcessKey,
          prKey,
          current.review_claimed_at,
        ]);
        current.review_process_key = reviewProcessKey;
      }
    }
    if (!current || current.reviewed_at || current.review_process_key === null || String(current.review_process_key) !== reviewProcessKey) {
      return { approved: 0, held: 0, close: 0 };
    }
  }
  const rows = followUpsForPr(data, prKey).filter((r) => r.status === "review");
  const decisions = applyReviewDecisions(
    rows.map((r) => r.issue_ref),
    lists,
    pr?.repo ?? "",
  );
  const counts: Record<string, number> = { approved: 0, held: 0, close: 0 };
  for (const [ref, status] of decisions) {
    setStatus(data, prKey, ref, status, status === "held" ? "held by the operator" : status === "approved" ? FOLLOWUP_OPERATOR_APPROVED_REASON : null, now.toISOString());
    counts[status]++;
  }
  data.source().db.run("UPDATE followup_harvests SET reviewed_at = ? WHERE pr_key = ?", [now.toISOString(), prKey]);
  return counts;
}

/** Why a reviewed follow-up can no longer be acted on. `closedAsOf` is set only when GitHub reported the
 *  issue closed: the `deferredRevision` taken before that read, so applying it never hides a newer reopen. */
interface Ineligibility {
  reason: string;
  closedAsOf?: number;
}

/** Record an ACCEPTED ineligibility (dispatch AND close). Synchronous: run it inside `serialSync`.
 *  Issue #2028: an issue observed closed also closes its Deferred row here, not in the probe — a
 *  timed-out dispatch probe is not cancelled, and its late answer must not hide a newer reopen. */
function skipIneligible(data: DataLayer, prKey: string, issueRef: string, why: Ineligibility, at: string): void {
  const issue = why.closedAsOf !== undefined ? parseIssue(issueRef) : null;
  if (issue) markDeferredClosed(data.source().db, issue.repo, issue.number, why.closedAsOf);
  setStatus(data, prKey, issueRef, "skipped", why.reason, at);
}

/** The ONE eligibility check for acting on a reviewed follow-up (dispatch AND close): returns a skip
 *  reason, `null` when still eligible, or throws on an unreadable issue state so the row retries.
 *  Re-checked right before acting because the target can change while the review task waits.
 *  Side-effect-free: callers record an accepted reason through {@link skipIneligible}. */
async function actionIneligibility(data: DataLayer, github: FollowUpGithub, planDelivery: PlanDeliveryReader | undefined, configured: (repo: string) => boolean, issueRef: string, prKey: string): Promise<Ineligibility | null> {
  const db = data.source().db;
  // Safe to repeat: a live run (the existing already-running check) is never restarted.
  if (await hasLiveRun(data, issueRef, planDelivery)) return { reason: "a run is already live for this issue" };
  // An operator can re-approve a row skipped for an unconfigured repo: re-apply the harvest's
  // configured-repo predicate so an unknown repo is ALWAYS skipped, however the row got approved.
  // Re-read the issue right before starting: it may have closed while the review task waited or
  // a failed dispatch backed off. A failed read throws, so the row keeps its retry/backoff.
  const issue = parseIssue(issueRef);
  if (issue && !configured(issue.repo)) return { reason: "repo is not configured for nwf" };
  if (issue) {
    const closedAsOf = await serialSync(() => deferredRevision(db));
    const state = await github.issueState(issue.repo, issue.number);
    if (state === null) throw new Error(`could not read the state of ${issueRef}`);
    if (state === "closed") return { reason: "issue closed before the decision was applied", closedAsOf };
    if (state === "pull_request") return { reason: "reference is a pull request, not an issue" };
  }
  // Another merged PR harvested the same follow-up and already dispatched it: never start twice.
  const other = db.all<{ pr_key: string }>(
    "SELECT pr_key FROM followups WHERE issue_ref = ? COLLATE NOCASE AND status IN ('dispatched','auto-accept') AND pr_key <> ? LIMIT 1",
    [issueRef, prKey],
  )[0];
  if (other) return { reason: `already dispatched from ${other.pr_key}` };
  // Also the auto-accept ledger: an auto-accept follow-up dispatched before its PR was harvested
  // (e.g. outside the harvest window on upgrade) has no `followups` row.
  const ledger = db.all<{ pr_key: string }>(
    "SELECT pr_key FROM auto_accept_decisions WHERE followup_issue = ? COLLATE NOCASE AND decision = 'accept' AND dispatched_at IS NOT NULL AND pr_key <> ? LIMIT 1",
    [issueRef, prKey],
  )[0];
  return ledger ? { reason: `already dispatched from ${ledger.pr_key}` } : null;
}

// ── Dispatch (the ONE replay-safe loop, app/followUpDispatch.ts, shared with auto-accept) ──────

/** Issue #1308: move an approved row back to `review` AND make sure a human task will show it. A COMPLETED
 *  review (`reviewed_at` set) is reopened (claim + key cleared) so `openReviewTasks` starts a fresh one; an
 *  ACTIVE (claimed, not yet reviewed) task is left alone — never a duplicate. */
function requeueForReview(data: DataLayer, prKey: string, issueRef: string, reason: string, at: string): void {
  setStatus(data, prKey, issueRef, "review", reason, at);
  data
    .source()
    .db.run("UPDATE followup_harvests SET review_claimed_at = NULL, reviewed_at = NULL, review_process_key = NULL WHERE pr_key = ? AND reviewed_at IS NOT NULL", [prKey]);
}

async function agentFiledOrOptedIn(github: FollowUpGithub, repo: string, number: number): Promise<boolean> {
  const origin = await github.issueOrigin(repo, number);
  return origin !== null && issueAgentFiledOrOptedIn(origin);
}

async function dispatchApproved(
  data: DataLayer,
  deps: FollowUpDispatchDeps,
  planDelivery: PlanDeliveryReader | undefined,
  github: FollowUpGithub,
  configured: (repo: string) => boolean,
  autoDispatchOn: (r: FollowUpRow) => Promise<boolean>,
  now: Date,
  log: (m: string) => void,
): Promise<number> {
  const db = data.source().db;
  // Serial read: never dispatch from another handler's uncommitted (possibly rolled-back) write.
  const rows = await serialSync(() => db.all<FollowUpRow>("SELECT * FROM followups WHERE status = 'approved'"));
  const at = now.toISOString();
  const where = "WHERE pr_key = ? AND issue_ref = ?";
  const startedThisPass = new Set<string>();
  // The probe's full answer per row, for `skipped` (the loop itself carries only the reason text).
  const ineligible = new Map<FollowUpRow, Ineligibility>();
  const REQUEUED = "\u0000requeued-for-review";
  return runFollowUpDispatches(
    rows.map((r) => ({
      row: r,
      issueRef: r.issue_ref,
      label: `follow-up ${r.issue_ref} (${r.pr_key})`,
      baseBranch: r.base_branch,
      autoMerge: r.auto_merge === 1,
      converge: r.converge === 1,
      epicKey: r.epic_key,
      attempts: Number(r.dispatch_attempts ?? 0),
      lastAttemptAt: r.dispatch_last_attempt_at,
      claimedAt: r.dispatch_claimed_at,
    })),
    { ...deps, log: deps.log ?? log },
    {
      now,
      async skip(c) {
        // Issue #1308: never start one issue twice in a pass (two merged PRs naming it), whatever the row.
        if (startedThisPass.has(c.issueRef.toLowerCase())) return "already dispatched in this pass";
        const why = await actionIneligibility(data, github, planDelivery, configured, c.issueRef, c.row.pr_key);
        if (why !== null) {
          ineligible.set(c.row, why);
          return why.reason;
        }
        // A POLICY approval (not an operator's) re-checks the repo config right before acting: auto-dispatch
        // switched off since the harvest → back to a human review task, never a start. An unreadable
        // descriptor throws, so the row retries with backoff.
        // Fail closed: every approval that is not an explicit OPERATOR approval is re-checked, so a legacy
        // policy approval (reason NULL, persisted before provenance) cannot bypass the guards.
        if (c.row.reason !== FOLLOWUP_OPERATOR_APPROVED_REASON) {
          if (!(await autoDispatchOn(c.row))) {
            return `${REQUEUED}auto-dispatch is off in the repo config — review before dispatching`;
          }
          const issue = parseIssue(c.issueRef);
          if (issue && !(await agentFiledOrOptedIn(github, issue.repo, issue.number))) {
            return REQUEUED + FOLLOWUP_NOT_AGENT_FILED_REASON;
          }
        }
        return null;
      },
      claim: (c) => persistFollowUp(data, `UPDATE followups SET dispatch_claimed_at = ? ${where}`, [at, c.row.pr_key, c.row.issue_ref]),
      // Record the issue as started only AFTER a successful start (or replay recovery): a failed start
      // must not permanently skip a sibling approval of the same issue that could succeed.
      done: async (c) => {
        startedThisPass.add(c.issueRef.toLowerCase());
        await persistFollowUp(data, `UPDATE followups SET status = 'dispatched', dispatched_at = ?, updated_at = ? ${where}`, [at, at, c.row.pr_key, c.row.issue_ref]);
      },
      skipped: (c, reason) => serialSync(() => {
        // The probe stays side-effect-free (a timed-out probe is not cancelled and may finish after a
        // later pass dispatched the row); the requeue happens here, only for a probe that returned in time.
        if (reason.startsWith(REQUEUED)) requeueForReview(data, c.row.pr_key, c.row.issue_ref, reason.slice(REQUEUED.length), at);
        else skipIneligible(data, c.row.pr_key, c.row.issue_ref, ineligible.get(c.row) ?? { reason }, at);
      }),
      failed: (c, msg) =>
        persistFollowUp(
          data,
          `UPDATE followups SET dispatch_attempts = COALESCE(dispatch_attempts, 0) + 1, dispatch_error = ?, dispatch_last_attempt_at = ?, updated_at = ? ${where}`,
          [msg, at, at, c.row.pr_key, c.row.issue_ref],
        ),
    },
  );
}

/** The hidden marker of the operator-close attribution comment for one follow-up row (issue #1413). */
export function followUpCloseCommentMarker(prKey: string, issueRef: string): string {
  return `<!-- nwf:followup-close pr=${prKey} issue=${issueRef} -->`;
}

async function closeRequested(data: DataLayer, github: FollowUpGithub, planDelivery: PlanDeliveryReader | undefined, configured: (repo: string) => boolean, now: Date, log: (m: string) => void): Promise<number> {
  let closed = 0;
  for (const r of data.source().db.all<FollowUpRow>("SELECT * FROM followups WHERE status = 'close'")) {
    const parsed = parseIssue(r.issue_ref);
    if (!parsed) continue;
    const last = r.close_last_attempt_at ? Date.parse(r.close_last_attempt_at) : Number.NaN;
    if (Number.isFinite(last) && now.getTime() - last < followUpBackoffMs(Number(r.close_attempts ?? 0))) continue;
    try {
      // Same eligibility as dispatch: never close a PR, an already-closed issue, or live/owned work.
      // A checkpointed close is OUR close: skip eligibility (it would read "closed" and drop the row)
      // and retry only the attribution comment. Close FIRST so a failing PATCH never leaves comments.
      if (!r.closed_on_github_at) {
        const skip = await actionIneligibility(data, github, planDelivery, configured, r.issue_ref, r.pr_key);
        if (skip !== null) {
          await serialSync(() => skipIneligible(data, r.pr_key, r.issue_ref, skip, now.toISOString()));
          continue;
        }
        await github.closeIssue(parsed.repo, parsed.number);
        // Issue #2025: nwf closed it, so a Deferred row for it (if any) is closed too — no extra call.
        // Queued (`serialSync`) so it never joins, and is rolled back with, a suspended `serialTx`.
        await noteDeferredClosed(data.source().db, parsed.repo, parsed.number);
        await persistFollowUp(data, "UPDATE followups SET closed_on_github_at = ?, updated_at = ? WHERE pr_key = ? AND issue_ref = ?", [now.toISOString(), now.toISOString(), r.pr_key, r.issue_ref]);
      }
      // Issue #1413: a retry after the close checkpoint may follow a comment that LANDED but whose
      // response was lost (the host died before the status write). The per-row marker makes the
      // retry idempotent; an unreadable comment list decides nothing (retried with backoff).
      const marker = followUpCloseCommentMarker(r.pr_key, r.issue_ref);
      const posted = r.closed_on_github_at ? await github.hasComment(parsed.repo, parsed.number, marker) : false;
      if (posted === null) throw new Error(`could not read the comments of ${r.issue_ref} to check for an earlier close comment`);
      if (!posted) await github.commentIssue(parsed.repo, parsed.number, `Closed by the operator from the follow-up review of ${r.pr_key}.\n\n${marker}\n<!-- nano-agent -->`);
      await serialSync(() => setStatus(data, r.pr_key, r.issue_ref, "closed", "closed by the operator", now.toISOString()));
      closed++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const at = now.toISOString();
      await persistFollowUp(
        data,
        "UPDATE followups SET close_attempts = COALESCE(close_attempts, 0) + 1, close_error = ?, close_last_attempt_at = ?, updated_at = ? WHERE pr_key = ? AND issue_ref = ?",
        [msg, at, at, r.pr_key, r.issue_ref],
      );
      log(`follow-ups: closing ${r.issue_ref} failed: ${msg}`);
    }
  }
  return closed;
}

/** The open-task enrichment: the follow-up review instance → its merged PR subject + question. Read
 *  through the table API (the inbox pass's DataLayer seam). */
export async function followUpReviewSubjects(data: DataLayer): Promise<Array<{ processKey: string; prKey: string; question: string }>> {
  const out: Array<{ processKey: string; prKey: string; question: string }> = [];
  for (const h of await data.table("followup_harvests", "pr_key").find({})) {
    // A recorded review is closed: skip it before any per-PR lookup, so the cost tracks OPEN reviews only.
    if (h.reviewed_at) continue;
    const processKey = h.review_process_key;
    const prKey = String(h.pr_key);
    if (processKey === null || processKey === undefined || processKey === "") continue;
    const rows = (await data.table("followups", "pr_key").find({ pr_key: prKey })).filter((r) => r.status === "review");
    const refs = rows.map((r) => ({ issue_ref: String(r.issue_ref), reason: typeof r.reason === "string" ? r.reason : null }));
    out.push({ processKey: String(processKey), prKey, question: followUpReviewQuestion(prKey, refs) });
  }
  return out;
}

/** Review instances that may still hold an open task (decisions not yet recorded). */
export async function openFollowUpReviewKeys(data: DataLayer): Promise<string[]> {
  return (await data.table("followup_harvests", "pr_key").find({}))
    .filter((h) => h.review_process_key && !h.reviewed_at)
    .map((h) => String(h.review_process_key));
}

/** The review task's decision lists. The start seeds `dispatch` with every ref as a form default; a
 *  completion that omits a list must NOT inherit that seed (an unnamed ref is held), so every
 *  follow-up review completion carries all three lists, an omitted one as "". */
export function normalizeFollowUpReviewCompletion(variables: Record<string, unknown>): Record<string, unknown> {
  const out = { ...variables };
  for (const k of ["dispatch", "hold", "close"]) if (typeof out[k] !== "string") out[k] = "";
  return out;
}

/** Operator "Dispatch" from the Follow-ups list: approve a held/listed/review row for the dispatch stage. */
export function approveFollowUp(data: DataLayer, prKey: string, issueRef: string, now: Date = new Date()): boolean {
  const r = data
    .source()
    .db.run("UPDATE followups SET status = 'approved', reason = ?, updated_at = ? WHERE pr_key = ? AND issue_ref = ? AND status IN ('review','held','listed','skipped')", [
      FOLLOWUP_OPERATOR_APPROVED_REASON,
      now.toISOString(),
      prKey,
      issueRef,
    ]);
  return r.changes > 0;
}
