// pr.reconcile-delivery-pr — post-push PR create/adopt for a compiled delivery-graph agent cell
// (issue #1201), lowered by `deliveryGraphCompiler.ts` between the friction capture and the producer
// gate of every cell that must hand a PR onward. The decision lives in `app/deliveryPrReconcile.ts`;
// this is the thin engine seam. `prReconcileRepo`/`Base`/`Branch` are literal inputs the runner
// resolves per cell (the same effective repo/base and run-scoped branch the harness envelope carries).
import type { AppJobHandler } from "@nanobpm/urban";
import { supervisorPush } from "../../app/authFaultEscalation.ts";
import { changedReconcileFields, type DeliveryPrReconcileResult, reconcileDeliveryPr } from "../../app/deliveryPrReconcile.ts";
import { compareCommits, createPullRequest, fetchBranchHead, fetchDefaultBranch, listPrsForHead } from "../../app/github.ts";
import { classifyGithubError, describeGithubFailure, retryingGithubWorker } from "../../app/githubTransient.ts";

// Only node-LOCAL agent result vars (AGENT_RESULT_LOCAL_VARS) that the reconcile actually CHANGED are
// returned (`changedReconcileFields`): the compiled task maps no outputs, and an unchanged write would
// escape the node-local seed toward the shared root. `reconciled`/`evidence` are logged instead.
type Out = Partial<Pick<DeliveryPrReconcileResult, "pr" | "status" | "question">>;

const handler: AppJobHandler<Record<string, unknown>, Out> = async (job, app) => {
  const v = job.variables;
  const { lookupError, ...res } = await reconcileDeliveryPr(
    {
      repo: v.prReconcileRepo,
      base: v.prReconcileBase,
      branch: v.prReconcileBranch,
      nodeId: v.prReconcileNode,
      status: v.status,
      question: v.question,
      pr: v.pr,
      supervisorPushed: supervisorPush(v).pushed,
      continued: v.prReconcileContinued === true,
    },
    {
      listPrs: listPrsForHead,
      branch: fetchBranchHead,
      compare: compareCommits,
      defaultBranch: fetchDefaultBranch,
      createPr: (repo, head, base, title, body, draft, token) => createPullRequest(repo, head, base, title, body, token, { draft }),
    },
    process.env.GITHUB_TOKEN ?? "",
  );
  if (lookupError !== undefined) {
    const failure = classifyGithubError(lookupError);
    // A transient read failure (rate limit, network) is retried by the engine rather than escalated.
    if (failure.transient) throw new Error(`reconcile-delivery-pr: transient GitHub failure — ${describeGithubFailure(failure)}`);
  }
  app.log.info("reconcile-delivery-pr", { node: v.prReconcileNode ?? null, reconciled: res.reconciled, pr: res.pr, evidence: res.evidence });
  return changedReconcileFields({ pr: v.pr, status: v.status, question: v.question }, res);
};

export default retryingGithubWorker(handler);
