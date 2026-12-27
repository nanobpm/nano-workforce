// lock.acquire — request the per-repo readers-writer lock for a feature, plan-fanout or PR run (issue #1315, on #1290).
// Idempotent: a redelivered job, or the waiter's re-check, keeps the run's original queue position.
// Returns `lockGranted`; a run left waiting parks on `lock-granted` (or its re-check timer) before
// re-entering this task — feature.bpmn (a feature run, parked as status `waiting_lock`, run key
// `featureKey`) and convergence-loop.bpmn (a PR run, run key `prKey`, issue #1316).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { acquireRepoLock, grantCoveredPrRun, lockModeOf, lockRunKeyOf } from "../../app/repoLockStore.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["lock.acquire"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { featureKey, planKey, repo } = job.variables;
  const runKey = lockRunKeyOf(job.variables);
  if (!runKey || !repo) {
    throw new Error("lock.acquire: a run key (featureKey, planKey or prKey) and repo are required — the lock-acquire dataEnvelope has regressed");
  }
  // A PR run handed off by a feature run that still holds its lock runs UNDER that lock (issue #1316):
  // queueing its own request would deadlock an exclusive feature run against its own child.
  const processKey = job.processInstanceKey == null ? null : String(job.processInstanceKey);
  // The cover is fenced on the PR's published owner, under the repo mutex (issue #1364 review): an
  // unpublished or superseded instance is granted nothing and re-checks, like an independent acquire.
  const mode = lockModeOf(job.variables.lockMode);
  if (!featureKey && !planKey) {
    const covered = await grantCoveredPrRun(app.data, { repo, prKey: runKey, processKey, mode });
    if (covered !== "uncovered") {
      app.log.info("lock.acquire", { runKey, repo, covered: true, granted: covered === "granted" });
      return { lockGranted: covered === "granted" };
    }
  }
  const { granted } = await acquireRepoLock(app.data, app.engine, { repo, runKey, mode, processKey, jobKey: job.jobKey ?? null });
  app.log.info("lock.acquire", { runKey, repo, mode, granted });
  return { lockGranted: granted };
};

export default retryingGithubWorker(handler);
