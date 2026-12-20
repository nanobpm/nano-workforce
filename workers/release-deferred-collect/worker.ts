// release.deferred-collect — list a repo's open `deferred-from-review` follow-ups whose source PR merged
// since the last release, refresh the Deferred read model, and hand the gate its decision inputs
// (issue #1359). Domain logic: `collectReleaseGate` in app/releaseGate.ts.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { collectReleaseGate, currentReleaseGateGithub } from "../../app/releaseGate.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["release.deferred-collect"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { gateKey, repo, releaseMode } = job.variables;
  if (!gateKey || !repo) throw new Error("release.deferred-collect: gateKey and repo are required — the release-gate start envelope has regressed");
  const mode = releaseMode === "notes" ? "notes" : "approval";
  const out = await collectReleaseGate({ data: app.data, github: currentReleaseGateGithub() }, { gateKey, repo, mode });
  app.log.info("release.deferred-collect", { gateKey, repo, mode, deferredCount: out.deferredCount, lastReleaseTag: out.lastReleaseTag });
  return { deferredCount: out.deferredCount, deferredListing: out.deferredListing, knownLimitations: out.knownLimitations, releaseMode: mode };
};

export default retryingGithubWorker(handler);
