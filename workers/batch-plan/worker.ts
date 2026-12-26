// pr.batch-plan — turns the footprint agent's predictions into a wave schedule and stages it (or only
// records it for a plan-only run). On the SLA path (`batchSlaExpired`, a literal ioMapping) it marks the run
// failed instead. Domain logic: app/batchDispatch.ts (issue #1291).
import type { AppJobHandler } from "@nanobpm/urban";
import { failBatch, recordBatchPlan } from "../../app/batchDispatch.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { withCancelKeyLock } from "../../app/runTerminal.ts";

const handler: AppJobHandler<Record<string, unknown>, { batchStatus: string }> = async (job, app) => {
  const runId = String(job.variables.batchRunId ?? "");
  const settle = () =>
    job.variables.batchSlaExpired === true
      ? failBatch(app.data, runId, "the footprint agent did not finish within its SLA")
      : recordBatchPlan(app.data, runId, job.variables.footprints);
  // Under the cancel door's lock: a cancel is either fully recorded before this job reads the run's status,
  // or it starts after the outcome committed.
  const batchStatus = job.processInstanceKey == null ? await settle() : await withCancelKeyLock(String(job.processInstanceKey), settle);
  app.log.info("batch plan", { runId, batchStatus });
  return { batchStatus };
};

export default retryingGithubWorker(handler);
