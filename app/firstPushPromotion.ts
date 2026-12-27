// nano-workforce: when the implement agent's first-push draft is marked ready, by merge-protocol policy
// (issues #846, #2051). Both helpers are best-effort and never throw.
import { keepsDraftUntilConverged } from "./draftUntilConverged.ts";
import { type FirstPushDraftPromotion, promoteFirstPushDraft } from "./github.ts";
import { loadMergeProtocolChecked, type MergeProtocol } from "./mergeProtocol.ts";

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
 * still a draft only when the park could not promote it. A no-op on a ready PR or a human hold. Never throws. */
export async function promoteConvergedDraft(
  repo: string,
  prNumber: number,
  stillOwns: () => Promise<boolean>,
  promote: typeof promoteFirstPushDraft = promoteFirstPushDraft,
): Promise<FirstPushDraftPromotion> {
  return promote(repo, prNumber, process.env.GITHUB_TOKEN ?? "", 15_000, stillOwns).catch((): FirstPushDraftPromotion => "failed");
}
