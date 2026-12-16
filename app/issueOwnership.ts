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
  if (currentLabel === SUPERSEDED_LABEL && !(issueState === "open" && liveOwner === false)) return null;
  if (issueState === "open") return currentLabel === UNOWNED_OPEN_ISSUE_LABEL ? null : UNOWNED_OPEN_ISSUE_LABEL;
  if (issueState === "closed" && currentLabel === UNOWNED_OPEN_ISSUE_LABEL) return "issue closed";
  return null;
}

/** The ONE feature_runs patch for a label transition. Newly flagging a run unowned also clears any
 * prior operator dismissal (`acknowledged_at`) so the row folds back to the Active list — a label alone
 * on a dismissed row stays hidden in History (PR #1245 review). Clearing the flag leaves the ack as-is. */
export function unownedLabelPatch(label: string, at: string): { delivery_label: string; updated_at: string; acknowledged_at?: null } {
  return label === UNOWNED_OPEN_ISSUE_LABEL ? { delivery_label: label, updated_at: at, acknowledged_at: null } : { delivery_label: label, updated_at: at };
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
      run.delivery_label === SUPERSEDED_LABEL && state === "open" && deps.liveOwner
        ? await deps.liveOwner(run.repo, run.issue_number).catch(() => null)
        : null;
    const label = flagUnownedOpenIssue(run.delivery_label, state, subs);
    if (label === null) continue;
    const wrote = await deps.setLabel(run, label);
    if (wrote && label === UNOWNED_OPEN_ISSUE_LABEL) flagged.push(run.feature_key);
  }
  return flagged;
}

/** Readers {@link isLiveDeliveryOwner} consults — each returns the row as seen through its derived
 *  TRACKING view (so a cancelled/terminated instance reads `abandoned`, not its frozen base status). */
export interface DeliveryOwnerReaders {
  plan: (key: string) => Promise<{ derived_status: string } | null | undefined>;
  run: (key: string) => Promise<{ derived_status: string; pr_key?: string | null; pr_linked_pr_key?: string | null } | null | undefined>;
  pr: (prKey: string) => Promise<{ derived_status: string } | null | undefined>;
  planActive: readonly string[];
  runActive: readonly string[];
  prActive: readonly string[];
}

/** Is `key` (an `owner/repo#n` issue key) owned by a LIVE delivery unit (#1254)? A plan or run counts
 *  only by its tracking-view `derived_status`. A run in PR convergence (`converging`) is live iff its
 *  linked PR is still active; with no readable PR the answer is unknown (`null`), never a guess. */
export async function isLiveDeliveryOwner(key: string, r: DeliveryOwnerReaders): Promise<boolean | null> {
  const plan = await r.plan(key);
  if (plan && r.planActive.includes(plan.derived_status)) return true;
  const run = await r.run(key);
  if (!run) return false;
  if (run.derived_status === "converging") {
    const prKey = run.pr_linked_pr_key || run.pr_key;
    if (!prKey) return null;
    const pr = await r.pr(prKey);
    return pr ? r.prActive.includes(pr.derived_status) : null;
  }
  return r.runActive.includes(run.derived_status);
}
