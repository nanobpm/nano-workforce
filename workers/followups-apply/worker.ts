// pr.followups-apply — records the operator's Dispatch / Hold / Close decisions from the follow-up review
// task (issue #1259, resources/processes/followup-review.bpmn) onto the `followups` rows. Deterministic and
// idempotent (only `review` rows move); the `pollFollowUps` pass then dispatches/closes them through the
// ONE shared dispatch loop.
import type { AppJobHandler } from "@nanobpm/urban";
import { recordReviewDecisions } from "../../app/followUps.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { serialSync } from "../../app/serialTx.ts";

interface Out extends Record<string, unknown> {
  approvedCount: number;
  heldCount: number;
  closeCount: number;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const handler: AppJobHandler<Record<string, unknown>, Out> = async (job, app) => {
  const v = job.variables;
  const prKey = str(v.followupPrKey);
  if (prKey === "") throw new Error("pr.followups-apply: blank followupPrKey");
  // Queued, so the decisions never join (and roll back with) another handler's open transaction.
  const counts = await serialSync(() =>
    recordReviewDecisions(app.data, prKey, { dispatch: str(v.dispatch), hold: str(v.hold), close: str(v.close) }, new Date(), String(job.processInstanceKey), str(v.followupReviewClaim) || undefined),
  );
  app.log.info("follow-up decisions recorded", { prKey, ...counts });
  return { approvedCount: counts.approved ?? 0, heldCount: counts.held ?? 0, closeCount: counts.close ?? 0 };
};

export default retryingGithubWorker(handler);
