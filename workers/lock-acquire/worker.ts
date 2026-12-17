// lock.acquire — request the per-repo readers-writer lock for a feature or plan-fanout run (issue #1315, on #1290).
// Idempotent: a redelivered job, or the waiter's re-check, keeps the run's original queue position.
// Returns `lockGranted`; a run left waiting is parked as feature status `waiting_lock` and waits in
// feature.bpmn on `lock-granted` (or its re-check timer) before re-entering this task.
import type { AppJobHandler } from "@nanobpm/urban";
import { acquireRepoLock, lockModeOf, lockRunKeyOf } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["lock.acquire"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { repo } = job.variables;
  const runKey = lockRunKeyOf(job.variables);
  if (!runKey || !repo) {
    throw new Error("lock.acquire: a run key (featureKey or planKey) and repo are required — the lock-acquire dataEnvelope has regressed");
  }
  const mode = lockModeOf(job.variables.lockMode);
  const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
  const { granted } = await acquireRepoLock(app.data, app.engine, { repo, runKey, mode, processKey });
  app.log.info("lock.acquire", { runKey, repo, mode, granted });
  return { lockGranted: granted };
};

export default handler;
