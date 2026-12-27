// nano-workforce: the opt-in `draftUntilConverged` merge-protocol policy (issue #2051).
//
// An opted-in repo keeps the implement agent's first-push draft a DRAFT through every review round, so
// only its cheap draft checks run per push. The merge stage marks the PR ready once, after review has
// converged, and then requires the CI run that this transition started: a draft-era run (typically
// "skipped" because the PR was a draft) proves nothing. Pure decisions only; the reads and writes stay
// in app/github.ts and app/mergeStage.ts.

import type { PrState } from "./github.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";

/** Pure: does this repo keep first-push drafts in draft until review converges? Off unless declared. */
export function keepsDraftUntilConverged(protocol: Pick<MergeProtocol, "draftUntilConverged"> | null | undefined): boolean {
  return protocol?.draftUntilConverged === true;
}

/** The part of a rollup entry that dates a run against the ready transition. */
export interface DatedRun {
  event?: string;
  /** `checkSuite.createdAt`: when the workflow run was TRIGGERED. A rerun keeps its suite, and with it
   * the draft-era event payload, so this (not `startedAt`) tells which PR state the run saw. */
  suiteCreatedAt?: string;
}

const PR_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"]);

/** Pure: was this run triggered by a pull-request event BEFORE the PR was last marked ready? Runs of other
 * events (push, dynamic) and status contexts don't depend on the draft flag. A pull-request run with no
 * readable trigger time counts as pre-ready (fail closed). */
export function isPreReadyRun(run: DatedRun, lastReadyAt: string): boolean {
  if (!PR_EVENTS.has((run.event ?? "").trim().toLowerCase())) return false;
  const triggered = Date.parse(run.suiteCreatedAt ?? "");
  const ready = Date.parse(lastReadyAt);
  return Number.isNaN(triggered) || Number.isNaN(ready) || triggered < ready;
}

/** Pure: the state the merge gate judges. For a repo without the policy, and for a draft, it is `s` itself.
 * For an opted-in ready PR the check fields come from the post-ready runs only, so a required check whose
 * only run predates the ready transition reads as ABSENT, that is "not yet run". `null` means the post-ready
 * runs could not be read: the caller must wait. */
export function mergeGateState<S extends Partial<PrState>>(s: S, protocol?: MergeProtocol): S | null {
  if (!keepsDraftUntilConverged(protocol) || s.isDraft) return s;
  if (!s.postReadyChecks) return null;
  const { preReadyCheckNames: _dropped, ...checks } = s.postReadyChecks;
  return { ...s, ...checks };
}

/** Pure: the checks whose post-ready run is still missing. Only the required ones count when the repo (or
 * GitHub) names them; with no such list every check that ran on the draft is expected to run again. */
export function missingPostReadyChecks(s: Partial<PrState>, protocol?: MergeProtocol): string[] {
  if (!keepsDraftUntilConverged(protocol) || s.isDraft || !s.postReadyChecks) return [];
  const present = new Set(s.postReadyChecks.presentCheckNames);
  const required = requiredNames(protocol);
  return s.postReadyChecks.preReadyCheckNames.filter((n) => !present.has(n) && (required === null || required.has(n)));
}

function requiredNames(protocol?: MergeProtocol): Set<string> | null {
  const declared = protocol?.requiredChecks ?? [];
  const names = (declared.length > 0 ? declared : (protocol?.githubRequiredChecks ?? [])).map((c) => c.name);
  return names.length > 0 ? new Set(names) : null;
}

/** Conclusions that are a real defect on a draft head. CANCELLED/STALE are left out: marking the PR ready
 * starts those checks again. */
const DRAFT_RED: ReadonlySet<string> = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

/** Pure: what the merge stage does with an opted-in draft that is not on a human hold.
 *  - `conflict` / `blocked` / `review-threads`: the ordinary remedy for that verdict, still as a draft;
 *  - `waiting`: mergeability or the thread count is unknown, so poll again;
 *  - `promote`: nothing is open. Draft-era checks that are skipped, absent or pending don't count either way;
 *    the run the promotion starts is the one the merge gate requires. */
export function convergedDraftVerdict(s: PrState, protocol?: MergeProtocol): "conflict" | "blocked" | "review-threads" | "waiting" | "promote" {
  if (s.mergeStateStatus === "DIRTY") return "conflict";
  const required = requiredNames(protocol);
  const red = Object.entries(s.checkGateConclusions).some(
    ([name, gates]) => (required === null || required.has(name)) && gates.some((g) => DRAFT_RED.has(g.toUpperCase())),
  );
  if (red) return "blocked";
  if (!s.mergeStateStatus || s.mergeStateStatus === "UNKNOWN") return "waiting";
  if (s.unresolvedThreads < 0) return "waiting";
  return s.unresolvedThreads > 0 ? "review-threads" : "promote";
}
