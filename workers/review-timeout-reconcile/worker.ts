// pr.review-timeout-reconcile — issue #791: reconcile GitHub review state BEFORE the review-wait
// timeout escalates to a human.
//
// The convergence loop races `readiness-ready` (the poller correlates a fresh review) against the
// `reviewWaitTimeout` timer. A review that lands seconds before the timer — but before the poller's
// next pass — used to lose the race and page a human for a PR with an actionable review on its head.
// This step runs on the timer arm and does one synchronous GitHub read with the poller's own
// freshness/head-currency rules (`reconcileReviewTimeout` in app/service.ts, the single source):
//   • fresh head-current review → `reviewFound` (consumed) → re-enter the review round;
//   • Copilot still reviewing    → `reviewExtend` (bounded) → re-arm the wait;
//   • otherwise                  → escalate as before.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { defaultReviewTimeoutReads, type ReviewTimeoutReads, reconcileReviewTimeout } from "../../app/reviewStage.ts";
import { REVIEW_WAIT_MAX_EXTENSIONS, reviewTimeoutExtension } from "../../app/reviewWait.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.review-timeout-reconcile"];
type Out = WorkerOutputs["pr.review-timeout-reconcile"];

export function makeHandler(deps: { reads: () => ReviewTimeoutReads }): AppJobHandler<In, Out> {
  return async (job, app) => {
    const { prKey, reviewWaitExtensions, readinessWaitKey } = job.variables;
    const verdict = await reconcileReviewTimeout(app.data, prKey, deps.reads(), {
      processInstanceKey: job.processInstanceKey ?? null,
      // The wait THIS timer arm belongs to (#1593 review): a delayed duplicate of an older timeout job
      // must never bind to — and consume/clear — a newer wait the same instance armed since.
      ...(typeof readinessWaitKey === "string" && readinessWaitKey !== "" ? { waitKey: readinessWaitKey } : {}),
      // Only re-request a missing review when the wait can still be re-armed (issue #1470 review).
      canExtend: (typeof reviewWaitExtensions === "number" && reviewWaitExtensions > 0 ? reviewWaitExtensions : 0) < REVIEW_WAIT_MAX_EXTENSIONS,
    });
    const ext = reviewTimeoutExtension(!verdict.reviewFound && verdict.reviewPending, reviewWaitExtensions);
    app.log.info("review-wait timeout reconciled", { prKey, ...verdict, ...ext });
    return {
      reviewFound: verdict.reviewFound,
      reviewExtend: ext.reviewExtend,
      // Reset the budget whenever the wait is left without re-arming (found OR escalating), so a
      // resumed round gets its own extension allowance (#791 review).
      reviewWaitExtensions: ext.reviewExtend ? ext.reviewWaitExtensions : 0,
      reviewReconcileDetail: verdict.detail,
    };
  };
}

export default retryingGithubWorker(makeHandler({ reads: () => defaultReviewTimeoutReads(process.env.GITHUB_TOKEN ?? "") }));
