// lock.release — release a run's per-repo lock and grant the next waiter (issue #1315). Shared by
// feature.bpmn (run key `featureKey`) and convergence-loop.bpmn (run key `prKey`, issue #1316).
// Idempotent: releasing a run with no lock row (or one covered by its feature run's lock) is a no-op.
import type { AppJobHandler } from "@nanobpm/urban";
import { lockRunKeyOf, releaseRepoLock } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["lock.release"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { repo } = job.variables;
  const runKey = lockRunKeyOf(job.variables);
  if (!runKey || !repo) {
    throw new Error("lock.release: featureKey (or prKey) and repo are required — the lock-release dataEnvelope has regressed");
  }
  const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
  const { released, granted } = await releaseRepoLock(app.data, app.engine, { repo, runKey, processKey });
  app.log.info("lock.release", { runKey, repo, released, granted });
  return {};
};

export default handler;
