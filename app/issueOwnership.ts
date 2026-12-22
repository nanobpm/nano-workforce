// Issue ownership on a terminal feature run (issue #1243).
//
// A run must never reach a terminal state while its issue's "is it delivered?" answer is unresolved.
// Every terminal path must leave exactly one of these true:
//   1. the issue is CLOSED (scope delivered);
//   2. the issue remains open AND a live delivery unit owns it;
//   3. the issue remains open AND an operator escalation is raised.
//
// The defect this guards: an agent SPLITS its issue (lands a "Part of #N" PR, files follow-ups, one of
// which "closes #N") and reports `skipped`. The run ended Done with the issue OPEN and unowned, so any
// run gated on that issue closing (readiness probe `issue-closed`) waited forever. `skipped` is the
// only self-reported terminal with no PR and no operator task, so it is the one the guard reroutes:
// a `skipped` on a claimed issue that is still open (or whose state cannot be read — fail closed)
// becomes `blocked` with an explanatory question, routing the run to the `feature-blocked` operator
// task (path 3). A `skipped` whose issue is closed stays `skipped` (path 1).
//
// For runs that ALREADY ended skipped (pre-guard, or a later reopen), the poller's
// {@link flagUnownedOpenIssue} decision flags the terminal-but-open row (see service.ts
// `pollUnownedSkippedFeatures`).

import { SUPERSEDED_LABEL } from "./deliveryPrecheck.ts";

export type IssueState = "open" | "closed" | null;

export type SkippedResolution =
  | { status: "skipped" }
  | { status: "blocked"; question: string };

/** The delivery label the poller stamps on a terminal `skipped` run whose issue is still open. */
export const UNOWNED_OPEN_ISSUE_LABEL = "issue still open — no live run owns it";

/** The flag for an epic-SUPERSEDED run whose issue is open with no live owner (#1254). Distinct from
 * {@link UNOWNED_OPEN_ISSUE_LABEL} so the superseded provenance survives the flag: the poller keeps
 * revalidating ownership and restores {@link SUPERSEDED_LABEL} once a live owner appears. */
export const SUPERSEDED_UNOWNED_LABEL = `${SUPERSEDED_LABEL} — no live run owns it`;

/** Whether `label` is one of the two "unowned open issue" flags. */
export const isUnownedLabel = (label: string | null): boolean =>
  label === UNOWNED_OPEN_ISSUE_LABEL || label === SUPERSEDED_UNOWNED_LABEL;

/** Whether `label` carries epic-superseded provenance (exempt or flagged) — ownership is re-read. */
export const isSupersededLabel = (label: string | null): boolean =>
  label === SUPERSEDED_LABEL || label === SUPERSEDED_UNOWNED_LABEL;

/** The ONE canonical operator question for a skipped run whose issue is still open. */
export function unownedSkipQuestion(issueKey: string, state: IssueState, summary?: string): string {
  const why = state === null ? "its state could not be read from GitHub" : "it is still OPEN";
  const said = summary && summary.trim() !== "" ? ` The agent reported: "${summary.trim()}".` : "";
  return (
    `The implementation agent reported \`skipped\` for ${issueKey}, but ${why}.${said} ` +
    "If the work was split, a follow-up that closes this issue must be dispatched (any run blocked on " +
    "this issue closing will otherwise wait forever) — dispatch it, or close the issue if its scope is " +
    "delivered, then acknowledge to close this run."
  );
}

/** Decide the terminal outcome for an agent-reported `skipped` on a CLAIMED single-issue run. Pure. */
export function resolveSkippedFeature(input: {
  issueKey: string;
  issueState: IssueState;
  summary?: string;
}): SkippedResolution {
  if (input.issueState === "closed") return { status: "skipped" };
  return { status: "blocked", question: unownedSkipQuestion(input.issueKey, input.issueState, input.summary) };
}

/** Poller decision for an already-terminal `skipped` run: the label to project, or `null` for no
 * change. An open issue gets flagged; a closed issue clears a stale flag; an unknown state (read
 * failure) changes nothing (retry next pass). Pure and idempotent. */
export function flagUnownedOpenIssue(currentLabel: string | null, issueState: IssueState, liveOwner?: boolean | null): string | null {
  // Issue #1254: an epic-superseded run is exempt only while a LIVE delivery unit owns the work — a
  // live epic plan for this issue, or a live feature run / plan on one of its open sub-issues. Attached
  // children alone are not ownership: undispatched children with no live run must surface as unowned
  // (`liveOwner === false`). An unknown answer (read failure / not supplied) changes nothing.
  // Both directions are revalidated: a flagged superseded run returns to the exemption once a live
  // owner appears, so the warning never outlives the condition (PR #1258 review).
  if (isSupersededLabel(currentLabel)) {
    // Clearing the warning on close RESTORES the superseded exemption (not `issue closed`), so the
    // provenance survives a later reopen and ownership is still revalidated (PR #1258 review).
    if (issueState === "closed") return currentLabel === SUPERSEDED_UNOWNED_LABEL ? SUPERSEDED_LABEL : null;
    if (issueState !== "open" || liveOwner === null || liveOwner === undefined) return null;
    const want = liveOwner ? SUPERSEDED_LABEL : SUPERSEDED_UNOWNED_LABEL;
    return currentLabel === want ? null : want;
  }
  if (issueState === "open") return currentLabel === UNOWNED_OPEN_ISSUE_LABEL ? null : UNOWNED_OPEN_ISSUE_LABEL;
  if (issueState === "closed" && currentLabel === UNOWNED_OPEN_ISSUE_LABEL) return "issue closed";
  return null;
}

/** The ONE feature_runs patch for a label transition. Newly flagging a run unowned also clears any
 * prior operator dismissal (`acknowledged_at`) so the row folds back to the Active list — a label alone
 * on a dismissed row stays hidden in History (PR #1245 review). Clearing the flag leaves the ack as-is. */
export function unownedLabelPatch(label: string, at: string): { delivery_label: string; updated_at: string; acknowledged_at?: null } {
  return isUnownedLabel(label) ? { delivery_label: label, updated_at: at, acknowledged_at: null } : { delivery_label: label, updated_at: at };
}

/** Minimal row shape the reconcile pass reads (a `feature_runs` subset). */
export interface SkippedRunRow {
  feature_key: string;
  repo: string;
  issue_number: number;
  delivery_label: string | null;
  /** The engine incarnation observed by the scan — the guarded write only lands on this incarnation. */
  process_key?: string | null;
}

/** Re-check cadence per skipped run, and per-pass cap — the pass is a GitHub read per row. */
export const UNOWNED_RECHECK_MS = 60 * 60 * 1000;
export const UNOWNED_MAX_PER_PASS = 10;
const lastChecked = new Map<string, number>();

/** Poller reconciliation pass (issue #1243): flag every terminal `skipped` feature run whose issue is
 * still OPEN (path-1/2/3 violation — e.g. the two production splits that motivated #1243), so it
 * surfaces on the feature view instead of reading "Done". Throttled per row and capped per pass;
 * idempotent (writes only on a label change); a failed read leaves the row as-is. Returns the keys
 * newly flagged this pass. */
export async function pollUnownedSkippedFeatures(deps: {
  listSkipped: () => Promise<SkippedRunRow[]>;
  issueState: (repo: string, n: number) => Promise<IssueState>;
  /** Whether a live delivery unit owns the issue (`null` when unknown) — read only to revalidate a
   * superseded exemption. */
  liveOwner?: (repo: string, n: number) => Promise<boolean | null>;
  /** Guarded write: label `run` only if that same incarnation is still terminal `skipped` (a redispatch
   * during the GitHub read must not be stamped). Returns whether the write landed. */
  setLabel: (run: SkippedRunRow, label: string) => Promise<boolean>;
  now?: () => number;
  checked?: Map<string, number>;
}): Promise<string[]> {
  const now = (deps.now ?? Date.now)();
  const checked = deps.checked ?? lastChecked;
  const flagged: string[] = [];
  let budget = UNOWNED_MAX_PER_PASS;
  // Least-recently-checked first (never-checked first of all), so a fixed scan order can't starve
  // later rows once the skipped set outgrows the per-pass budget.
  const rows = [...(await deps.listSkipped())].sort(
    (a, b) => (checked.get(a.feature_key) ?? -Infinity) - (checked.get(b.feature_key) ?? -Infinity),
  );
  for (const run of rows) {
    if (budget <= 0) break;
    if (!run.repo || !run.issue_number) continue;
    const at = checked.get(run.feature_key);
    if (at !== undefined && now - at < UNOWNED_RECHECK_MS) continue;
    budget--;
    checked.set(run.feature_key, now);
    const state = await deps.issueState(run.repo, run.issue_number);
    const subs =
      isSupersededLabel(run.delivery_label) && state === "open" && deps.liveOwner
        ? await deps.liveOwner(run.repo, run.issue_number).catch(() => null)
        : null;
    const label = flagUnownedOpenIssue(run.delivery_label, state, subs);
    if (label === null) continue;
    const wrote = await deps.setLabel(run, label);
    if (wrote && isUnownedLabel(label)) flagged.push(run.feature_key);
  }
  return flagged;
}

/** Readers {@link isLiveDeliveryOwner} consults — each returns the row as seen through its derived
 *  TRACKING view (so a cancelled/terminated instance reads `abandoned`, not its frozen base status).
 *  `process_key` is the engine incarnation: an active status with no key is a failed/keyless launch,
 *  not a live owner. A plan's `delivery` is the canonical `plan_read_model` rollup — a `done` plan
 *  whose slice PRs are still `converging` still owns its issue. */
export interface DeliveryOwnerReaders {
  plan: (key: string) => Promise<{ derived_status: string; process_key?: string | null; delivery?: string | null } | null | undefined>;
  run: (key: string) => Promise<{ derived_status: string; process_key?: string | null; pr_key?: string | null } | null | undefined>;
  pr: (prKey: string) => Promise<{ derived_status: string; process_key?: string | null } | null | undefined>;
  planActive: readonly string[];
  runActive: readonly string[];
  prActive: readonly string[];
}

/** Is `key` (an `owner/repo#n` issue key) owned by a LIVE delivery unit (#1254)? A plan or run counts
 *  only by its tracking-view `derived_status` AND a confirmed engine `process_key`; a plan also counts
 *  while its slice delivery is `converging`. A run in PR convergence (`converging`) is live iff its
 *  CURRENT `pr_key` (not the announced `pr_linked_pr_key`, which can lag a redispatch) is an active,
 *  keyed PR; with no current PR or no readable PR row the answer is unknown (`null`), never a guess. */
export async function isLiveDeliveryOwner(key: string, r: DeliveryOwnerReaders): Promise<boolean | null> {
  const keyed = (row: { process_key?: string | null }): boolean => typeof row.process_key === "string" && row.process_key !== "";
  const plan = await r.plan(key);
  if (plan && plan.delivery === "converging") return true;
  if (plan && r.planActive.includes(plan.derived_status) && keyed(plan)) return true;
  const run = await r.run(key);
  if (!run) return false;
  if (run.derived_status === "converging") {
    if (!run.pr_key) return null;
    const pr = await r.pr(run.pr_key);
    return pr ? r.prActive.includes(pr.derived_status) && keyed(pr) : null;
  }
  return r.runActive.includes(run.derived_status) && keyed(run);
}

/** Does a LIVE delivery unit own the (parent) issue `key` (#1254, #1326)? Owned when the issue itself
 *  has a live plan/run, or any of its sub-issues does. `subIssueKeys` returns `null` on a read failure.
 *  `null` (unknown) whenever no live owner was found but some answer — the sub-issue list or a
 *  converging run's PR — could not be read, so the poller never flips a warning on a guess. A parent
 *  with no plan/run and no sub-issues is unowned (`false`). */
export async function parentLiveOwner(
  key: string,
  readers: DeliveryOwnerReaders,
  subIssueKeys: () => Promise<readonly string[] | null>,
): Promise<boolean | null> {
  let unknown = false;
  const live = async (k: string): Promise<boolean> => {
    const v = await isLiveDeliveryOwner(k, readers);
    if (v === null) unknown = true;
    return v === true;
  };
  if (await live(key)) return true;
  const subs = await subIssueKeys();
  if (subs === null) return null;
  for (const k of subs) if (await live(k)) return true;
  return unknown ? null : false;
}
