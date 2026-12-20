// release.deferred-record — record the operator's release-approval decision and triage on the
// `release_gates` row (issue #1359). Domain logic: `recordReleaseGateDecision` in app/releaseGate.ts.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { recordReleaseGateDecision } from "../../app/releaseGate.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["release.deferred-record"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { gateKey, releaseDecision, releaseTriage } = job.variables;
  if (!gateKey) throw new Error("release.deferred-record: gateKey is required — the release-gate envelope has regressed");
  const status = await recordReleaseGateDecision(app.data, { gateKey, decision: releaseDecision ?? null, triage: releaseTriage ?? null });
  app.log.info("release.deferred-record", { gateKey, status });
  return { releaseGateStatus: status };
};

export default retryingGithubWorker(handler);
