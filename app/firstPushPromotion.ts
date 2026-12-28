// nano-workforce: when the implement agent's first-push draft is marked ready, by merge-protocol policy
// (issues #846, #2051). Both helpers are best-effort and never throw.
import { keepsDraftUntilConverged } from "./draftUntilConverged.ts";
import { type FirstPushDraftPromotion, fetchDraftHold, promoteFirstPushDraft } from "./github.ts";
import { loadMergeProtocolChecked, type MergeProtocol } from "./mergeProtocol.ts";
import { readCurrentHead } from "./reviewStage.ts";

/** Outcome of {@link promoteConvergedDraft}. `head-moved`: the PR is on a head the converge gate did not approve (a push during the mutation included, so the PR may be ready already). */
export type ConvergedDraftPromotion = FirstPushDraftPromotion | "head-moved";

export type { FirstPushDraftPromotion } from "./github.ts";

/** Issue #2051: an opted-in repo keeps the draft through review; the merge stage (or `pr.finalize` for a
 * review-only run) promotes it. An UNREADABLE policy may be an opted-in one, so it leaves the draft alone: a
 * later park, the merge stage or `pr.finalize` promotes it. A confirmed-absent descriptor promotes now. */
export const promoteUnlessKeptDraft = async (
  repo: string,
  prNumber: number,
  stillOwns: () => Promise<boolean>,
  loadProtocol: (repo: string, token: string) => Promise<MergeProtocol | null> = loadMergeProtocolChecked,
  promote: typeof promoteFirstPushDraft = promoteFirstPushDraft,
): Promise<FirstPushDraftPromotion> => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const protocol = await loadProtocol(repo, token).catch(() => null);
  if (protocol === null || keepsDraftUntilConverged(protocol)) return "not-applicable";
  return promote(repo, prNumber, token, 15_000, stillOwns);
};

/** Issue #2051: a review-only run ends here with no merge stage to promote its first-push draft, so promote
 * it now. That holds under any policy: an opted-in repo kept the draft on purpose, and an ordinary repo's is
 * still a draft only when the park could not promote it. A no-op on a ready PR or a human hold. Only
 * `approvedHead`, the head the converge gate approved, is ever marked ready: the hold, the live head and the
 * run's ownership are read again right before the mutation. Never throws. */
export async function promoteConvergedDraft(
  repo: string,
  prNumber: number,
  approvedHead: string,
  stillOwns: () => Promise<boolean>,
  deps: {
    promote?: typeof promoteFirstPushDraft;
    readHold?: (repo: string, number: number, token: string) => Promise<boolean | null>;
    readHead?: (repo: string, number: number, token: string) => Promise<string | null>;
  } = {},
): Promise<ConvergedDraftPromotion> {
  const { promote = promoteFirstPushDraft, readHold = fetchDraftHold, readHead = readCurrentHead } = deps;
  const token = process.env.GITHUB_TOKEN ?? "";
  let refused: "head-moved" | "failed" | null = null;
  const mayPromote = async (): Promise<boolean> => {
    const hold = await readHold(repo, prNumber, token).catch(() => null);
    if (hold === true) return false;
    const head = hold === null ? null : await readHead(repo, prNumber, token).catch(() => null);
    if (!(await stillOwns())) return false;
    if (head === approvedHead) return true;
    refused = head ? "head-moved" : "failed";
    return false;
  };
  const out = await promote(repo, prNumber, token, 30_000, mayPromote).catch((): FirstPushDraftPromotion => "failed");
  if (out !== "promoted") return refused ?? out;
  // Issue #2063: GitHub has no conditional "mark ready", so a push can land between the last read and the
  // mutation. That head is not the approved one: the caller must converge on it, not record this result. An unreadable head proves nothing, so it is checked again too.
  const after = await readHead(repo, prNumber, token).catch(() => null);
  return after !== approvedHead ? "head-moved" : out;
}
