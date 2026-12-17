// lock.release — release a feature run's per-repo lock and grant the next waiter (issue #1315).
// Idempotent: releasing a run with no lock row is a no-op.
import type { AppJobHandler } from "@nanobpm/urban";
import { releaseRepoLock } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["lock.release"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { featureKey, repo } = job.variables;
  if (!featureKey || !repo) {
    throw new Error("lock.release: featureKey and repo are required — the feature.bpmn lock-release dataEnvelope has regressed");
  }
  const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
  const { released, granted } = await releaseRepoLock(app.data, app.engine, { repo, runKey: featureKey, processKey });
  app.log.info("lock.release", { featureKey, repo, released, granted });
  return {};
};

export default handler;
