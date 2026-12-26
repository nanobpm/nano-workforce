// pr.batch-plan — turns the footprint agent's predictions into a wave schedule and stages it (or only
// records it for a plan-only run). On the SLA path (`batchSlaExpired`, a literal ioMapping) it marks the run
// failed instead. Domain logic: app/batchDispatch.ts (issue #1291).
import type { AppJobHandler } from "@nanobpm/urban";
import { failBatch, recordBatchPlan } from "../../app/batchDispatch.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";

const handler: AppJobHandler<Record<string, unknown>, { batchStatus: string }> = async (job, app) => {
  const runId = String(job.variables.batchRunId ?? "");
  let batchStatus = "failed";
  if (job.variables.batchSlaExpired === true) await failBatch(app.data, runId, "the footprint agent did not finish within its SLA");
  else batchStatus = await recordBatchPlan(app.data, runId, job.variables.footprints);
  app.log.info("batch plan", { runId, batchStatus });
  return { batchStatus };
};

export default retryingGithubWorker(handler);
