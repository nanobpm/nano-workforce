// lock.acquire — request the per-repo readers-writer lock for a run (issue #1315, on #1290).
// Idempotent: a redelivered job, or the waiter's re-check, keeps the run's original queue position.
// Returns `lockGranted`; a run left waiting parks on `lock-granted` (or its re-check timer) before
// re-entering this task — feature.bpmn (a feature run, parked as status `waiting_lock`, run key
// `featureKey`) and convergence-loop.bpmn (a PR run, run key `prKey`, issue #1316).
import type { AppJobHandler } from "@nanobpm/urban";
import { acquireRepoLock, coveringRunFor, lockModeOf, lockRunKeyOf } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["lock.acquire"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { featureKey, repo } = job.variables;
  const runKey = lockRunKeyOf(job.variables);
  if (!runKey || !repo) {
    throw new Error("lock.acquire: featureKey (or prKey) and repo are required — the lock-acquire dataEnvelope has regressed");
  }
  // A PR run handed off by a feature run that still holds its lock runs UNDER that lock (issue #1316):
  // queueing its own request would deadlock an exclusive feature run against its own child.
  if (!featureKey) {
    const coveredBy = await coveringRunFor(app.data, repo, runKey);
    if (coveredBy) {
      app.log.info("lock.acquire", { runKey, repo, coveredBy, granted: true });
      return { lockGranted: true };
    }
  }
  const mode = lockModeOf(job.variables.lockMode);
  const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
  const { granted } = await acquireRepoLock(app.data, app.engine, { repo, runKey, mode, processKey });
  app.log.info("lock.acquire", { runKey, repo, mode, granted });
  return { lockGranted: granted };
};

export default handler;
