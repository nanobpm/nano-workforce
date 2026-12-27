// pr.retro-promote-pr — post-round promotion-PR creation/adoption for the `retro` process (issue #1199).
//
// Runs between `synthesize` (`senior:retro`) and `record` (`pr.retro-record`). The retro agent's
// branch is pushed by the supervisor only AFTER the round, so its in-round `gh pr create` can fail and
// it reports `status: "filed"` with a `branch` but no `pr`. This step adopts an open PR on that branch,
// or opens one from it, and emits `pr` so `pr.retro-record` records the promotion as filed. The decision
// lives in the canonical, unit-tested `app/retroPromotion.ts`; this handler is the thin engine seam.
import type { AppJobHandler } from "@nanobpm/urban";
import {
  compareCommits,
  createPullRequest,
  fetchBranchHead,
  fetchDefaultBranch,
  listPrsForHead,
} from "../../app/github.ts";
import { classifyGithubError, describeGithubFailure, retryingGithubWorker } from "../../app/githubTransient.ts";
import { type RetroPromotionResult, reconcileRetroPromotion, reportedRetroBranch } from "../../app/retroPromotion.ts";
import { withAgentResult } from "../../app/supervisorPushBridge.ts";

interface In extends Record<string, unknown> {
  status?: unknown;
  pr?: unknown;
  repo?: unknown;
  branch?: unknown;
  summary?: unknown;
  issueUrl?: unknown;
  planKey?: unknown;
}

const handler: AppJobHandler<In, RetroPromotionResult> = async (job, app) => {
  const v = job.variables;
  let res: RetroPromotionResult;
  try {
    res = await reconcileRetroPromotion(
    {
      status: v.status,
      pr: v.pr,
      repo: v.repo,
      branch: v.branch,
      agentResult: v["io.nanobpm.agentResult"],
      summary: v.summary,
      issueUrl: v.issueUrl,
      planKey: v.planKey,
    },
    {
      listPrsForHead,
      branchHead: fetchBranchHead,
      defaultBranch: fetchDefaultBranch,
      compare: compareCommits,
      createPr: (repo, head, base, title, body, token) => createPullRequest(repo, head, base, title, body, token),
    },
    process.env.GITHUB_TOKEN ?? "",
  );
  } catch (err) {
    // Advisory step: a GitHub failure (transient or not) must never incident the retro. Classify it
    // through the ONE classifier for the log, and record the promotion as filed-pending on its branch
    // (pr.retro-record keeps it visible for a human) rather than losing the filed result.
    const failure = classifyGithubError(err);
    app.log.warn(`retro-promote-pr: ${describeGithubFailure(failure)} — recording the promotion as pending`);
    res = {
      pr: null,
      retroBranch: reportedRetroBranch({ branch: v.branch, agentResult: v["io.nanobpm.agentResult"] }),
      retroPromotion: "pending",
    };
  }
  app.log.info("retro-promote-pr", { planKey: v.planKey ?? null, outcome: res.retroPromotion, pr: res.pr });
  return res;
};

export default retryingGithubWorker(withAgentResult(handler));
