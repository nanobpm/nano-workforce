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
//   • scoped — the rebase changed the PR's own diff (a conflict resolved by hand): a review round runs,
//     scoped to the conflict-resolution diff (the files whose PR-side diff changed).
//   • none — anything else (no prior clean review, a new PR commit, an unreadable compare): the normal
//     head-current review requirement applies (fail closed).
import { type AssessmentCarryReader, headDiffCarry } from "./humanAssessment.ts";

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
  if (from === "" || head === "" || from === head || !args.reader) return { kind: "none" };
  const d = await headDiffCarry(from, head, args.reader);
  if (d.kind === "carried") return args.reviewClean ? { kind: "carried", from, head } : { kind: "none" };
  if (d.kind === "changed") return { kind: "scoped", from, head, files: d.files };
  return { kind: "none" };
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
    `The rebase changed this PR's own diff, so a review round runs on the conflict resolution only ` +
    `(\`git range-diff ${d.from.slice(0, 7)}...${d.head.slice(0, 7)}\`). Changed files: ${d.files.join(", ")}. ` +
    `The rest of the PR keeps its converged review verdict.`
  );
}

/** Pure: the audit detail for a decision row. */
export function rebaseDecisionDetail(d: Exclude<RebaseReviewDecision, { kind: "none" }>): string {
  return d.kind === "carried"
    ? `clean rebase: review verdict of ${d.from} carried to ${d.head} (PR diff unchanged)`
    : `rebase resolved conflicts by hand: review scoped to ${d.files.join(", ")} (range-diff ${d.from}...${d.head})`;
}
