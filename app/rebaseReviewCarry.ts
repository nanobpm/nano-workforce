// Clean-rebase review carry (issue #1497). When the merge loop's rebase (or a merge from base) moves a
// converged PR's head, the backstop in `pr.merge` used to demand a fresh head-current Copilot review —
// a 30-minute review wait plus an escalation per rebase. The PR's own change did not move, so its
// review verdict still holds. This module decides which path a moved head takes; the PR-side diff
// comparison itself is the ONE canonical `headDiffCarry` (app/humanAssessment.ts).
//
//   • carried — the reviewed head's verdict was clean and the new head's PR-side diff is byte-identical
//     (git applied every hunk unchanged): the PR keeps its converged status and goes to the merge
//     queue with no new review round. Required CI is green by construction: `attempt-merge` is only
//     reached once mergeability polling reported the head `ready`.
//   • scoped — the prior verdict was clean but the rebase changed the PR's own diff (a conflict resolved
//     by hand): a FULL head-current review round runs (Copilot reviews whole PRs only); the timeline
//     names the conflict-resolution files and range-diff so the reviewer and human can focus there.
//   • none — anything else (no prior clean review, a new PR commit, an unreadable compare): the normal
//     head-current review requirement applies (fail closed).
import { classifyMergeability, type PrState, parseReviewOpenFindings, type ReviewThread, reconcileReviewOpenFindings } from "./github.ts";
import { type AssessmentCarryReader, headDiffCarry } from "./humanAssessment.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";

/** `merges` audit outcome recording that a clean rebase kept the review verdict (PR timeline). */
export const REBASE_REVIEW_CARRIED_OUTCOME = "review-carried";
/** `merges` audit outcome recording that a hand-resolved rebase needs a scoped review round. */
export const REBASE_REVIEW_SCOPED_OUTCOME = "review-scoped";
/** `merges.method` for both rows. */
export const REBASE_REVIEW_METHOD = "rebase-review-carry";

export type RebaseReviewDecision =
  | { kind: "carried"; from: string; head: string }
  | { kind: "scoped"; from: string; head: string; files: string[] }
  | { kind: "none" };

/** Decide the path for a head that moved since the last review (`reviewedHead`). `reviewClean` is
 * whether that review's verdict had no open findings (the converged verdict being carried). */
export async function rebaseReviewDecision(args: {
  reviewedHead: string | null | undefined;
  head: string;
  reviewClean: boolean;
  reader: AssessmentCarryReader | null | undefined;
}): Promise<RebaseReviewDecision> {
  const from = (args.reviewedHead ?? "").trim();
  const head = args.head.trim();
  // An unclean prior verdict can only ever yield `none`: decide it before any GitHub diff read, so a
  // waiting poller pass over a stale review with open findings spends no API quota (PR #1502 review).
  if (!args.reviewClean || from === "" || head === "" || from === head || !args.reader) return { kind: "none" };
  const d = await headDiffCarry(from, head, args.reader);
  if (d.kind === "carried") return { kind: "carried", from, head };
  if (d.kind === "changed") return { kind: "scoped", from, head, files: d.files };
  return { kind: "none" };
}

/** Whether a review verdict is clean for carry purposes — the SAME live-thread reconciliation the
 * converge-gate and the merge backstop apply (issue #1018): a frozen summary whose linked threads are all
 * resolved is clean. An unreadable thread set keeps the raw findings (fail CLOSED). */
export async function reviewVerdictClean(
  body: string | null | undefined,
  readThreads: () => Promise<ReviewThread[] | null>,
): Promise<boolean> {
  const raw = parseReviewOpenFindings(body);
  if (raw.length === 0) return true;
  const threads = await readThreads().catch(() => null);
  return threads !== null && reconcileReviewOpenFindings(body, threads).length === 0;
}

/** Whether the live PR state proves the carried head merge-ready on EXACTLY `head` (PR #1502 review):
 * the `merge-ready` publish carries no SHA, so a carry must re-pin readiness to the head it carries
 * onto. Readiness is the ONE canonical protocol-aware {@link classifyMergeability} verdict (declared
 * `requiredChecks` must be present and green; Mergify's pre-enqueue `BLOCKED` is ready), pinned to the
 * exact head. A different head, a missing protocol, or an unreadable state fails closed. Token-mode
 * reads (`failingChecks < 0`) cannot enumerate checks, so when the protocol declares `requiredChecks`
 * the carry fails closed too — the merge path's token-mode pass-through must not let a carried head
 * land without its declared checks ever being observed. */
export function headCiGreen(st: PrState | null | undefined, head: string, protocol: MergeProtocol | null | undefined): boolean {
  const h = head.trim();
  return st != null && protocol != null && h !== "" && (st.headRefOid ?? "").trim() === h &&
    !(st.failingChecks < 0 && (protocol.requiredChecks?.length ?? 0) > 0) &&
    classifyMergeability(st, protocol) === "ready";
}

/** Pure: the PR timeline comment for a carried review. */
export function rebaseCarriedComment(d: { from: string; head: string }): string {
  return (
    `nano-review: carried ${d.head.slice(0, 7)} from ${d.from.slice(0, 7)} (clean rebase; PR diff unchanged)\n\n` +
    `The rebase applied every hunk of this PR unchanged and required CI is green on the new head, so the ` +
    `converged review verdict of ${d.from.slice(0, 7)} carries to ${d.head.slice(0, 7)}: no new review round.`
  );
}

/** Pure: the PR timeline comment scoping the review round to the conflict-resolution diff. */
export function rebaseScopedComment(d: { from: string; head: string; files: readonly string[] }): string {
  return (
    `nano-review: scoped ${d.head.slice(0, 7)} from ${d.from.slice(0, 7)} (rebase resolved conflicts by hand)\n\n` +
    `The rebase changed this PR's own diff, so a full head-current review round runs. Focus on the ` +
    `conflict resolution (\`git range-diff ${d.from.slice(0, 7)}...${d.head.slice(0, 7)}\`) in: ${d.files.join(", ")}.`
  );
}

/** Pure: the audit detail for a decision row. */
export function rebaseDecisionDetail(d: Exclude<RebaseReviewDecision, { kind: "none" }>): string {
  return d.kind === "carried"
    ? `clean rebase: review verdict of ${d.from} carried to ${d.head} (PR diff unchanged)`
    : `rebase resolved conflicts by hand: review required; conflict resolution in ${d.files.join(", ")} (range-diff ${d.from}...${d.head})`;
}
