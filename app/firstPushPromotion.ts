// nano-workforce: when the implement agent's first-push draft is marked ready, by merge-protocol policy
// (issues #846, #2051). Both helpers are best-effort and never throw.
import { keepsDraftUntilConverged } from "./draftUntilConverged.ts";
import { type FirstPushDraftPromotion, promoteFirstPushDraft } from "./github.ts";
import { loadMergeProtocol, loadMergeProtocolChecked, type MergeProtocol } from "./mergeProtocol.ts";

export type { FirstPushDraftPromotion } from "./github.ts";

/** Issue #2051: an opted-in repo keeps the draft through review; the merge stage (or `pr.finalize` for a
 * review-only run) promotes it. An unreadable policy keeps the default: promote now. */
export const promoteUnlessKeptDraft = async (
  repo: string,
  prNumber: number,
  stillOwns: () => Promise<boolean>,
  loadProtocol: (repo: string, token: string) => Promise<MergeProtocol | null> = loadMergeProtocol,
  promote: typeof promoteFirstPushDraft = promoteFirstPushDraft,
): Promise<FirstPushDraftPromotion> => {
  const token = process.env.GITHUB_TOKEN ?? "";
  if (keepsDraftUntilConverged(await loadProtocol(repo, token).catch(() => null))) return "not-applicable";
  return promote(repo, prNumber, token, 15_000, stillOwns);
};

/** Issue #2051: a repo that keeps drafts until review converges has no merge stage to promote the PR when
 * the run ends here, so promote it now. An unreadable policy also promotes: an ordinary repo's draft was
 * already promoted at its first review park, which makes this a no-op there. Never throws. */
export async function promoteConvergedDraft(
  repo: string,
  prNumber: number,
  stillOwns: () => Promise<boolean>,
  loadProtocol: (repo: string, token: string) => Promise<MergeProtocol | null> = loadMergeProtocolChecked,
  promote: typeof promoteFirstPushDraft = promoteFirstPushDraft,
): Promise<FirstPushDraftPromotion> {
  const token = process.env.GITHUB_TOKEN ?? "";
  const protocol = await loadProtocol(repo, token).catch(() => null);
  if (protocol !== null && !keepsDraftUntilConverged(protocol)) return "not-applicable";
  return promote(repo, prNumber, token, 15_000, stillOwns).catch((): FirstPushDraftPromotion => "failed");
}
