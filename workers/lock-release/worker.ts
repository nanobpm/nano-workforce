// lock.release — release a run's per-repo lock and grant the next waiter (issue #1315). Shared by
// feature.bpmn (run key `featureKey`), plan-fanout.bpmn (run key `plan:<planKey>`, issue #1317) and
// convergence-loop.bpmn (run key `prKey`, issue #1316).
// Idempotent: releasing a run with no lock row (or one covered by its feature run's lock) is a no-op.
import type { AppJobHandler } from "@nanobpm/urban";
import { lockRunKeyOf, releaseRepoLock } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["lock.release"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { repo, park } = job.variables;
  const runKey = lockRunKeyOf(job.variables);
  if (!runKey || !repo) {
    throw new Error("lock.release: a run key (featureKey, planKey or prKey) and repo are required — the lock-release dataEnvelope has regressed");
  }
  const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
<<<<<<< HEAD
  // A feature run whose PR run is still in flight RETAINS its hold until the PR settles (issue #1316
  // review) — the PR's terminal release frees it — so an exclusive feature's PR keeps its protection.
  const retainWhileChildPrLive = !!job.variables.featureKey;
  // PR-owner fence (issue #1364 review): a PR run's lock follows the RUN across its instances, so a
  // superseded predecessor's delayed release must not free a hold its published successor inherited.
  const fencePrOwner = runKey === job.variables.prKey;
  const { released, granted, retained } = await releaseRepoLock(app.data, app.engine, { repo, runKey, processKey, retainWhileChildPrLive, fencePrOwner });
  app.log.info("lock.release", { runKey, repo, released, granted, retained: retained === true });
=======
  const { released, granted } = await releaseRepoLock(app.data, app.engine, { repo, runKey, processKey, park: park === true });
  app.log.info("lock.release", { runKey, repo, park: park === true, released, granted });
>>>>>>> b126eb0 (chore: park/resume the repo lock, gate the parked question on the probe verdict, track prerequisite waits via instanceTracking, register prerequisite-wait envelope + parity entry)
  return {};
};

export default handler;
