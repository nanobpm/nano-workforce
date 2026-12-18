// pr.deps-timeout — the dependency-wait timer fired (issue #1397). Automatic file-overlap ordering
// is SOFT and must never cause a dependency-wait escalation: release every still-pending overlap
// edge of this PR (it may land first; the other PR rebases on it) and route back into the
// dependency wait when only overlap edges held it (`rewait`). A HARD (declared / agent-discovered)
// dependency still pending keeps the human escalation (`escalate`).
import type { AppJobHandler } from "@nanobpm/urban";
import { requireVariables } from "../../app/requiredVariables.ts";
import { releaseOverlapEdgesOnDepsTimeout, restoreDepsWaitAfterTimeout } from "../../app/service.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`DepsTimeoutIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.deps-timeout"];

const handler: AppJobHandler<In> = async (job, app) => {
  requireVariables("pr.deps-timeout", job.variables, ["prKey"]);
  const prKey = job.variables.prKey;
  const depsTimeoutVerdict = await releaseOverlapEdgesOnDepsTimeout(app.data, prKey, process.env.GITHUB_TOKEN ?? "");
  // A stale `deps-cleared` published across the timer handoff left the row at `merging`: restore the
  // pollable wait state before the token re-enters `wait-deps` (PR #1400 review).
  if (depsTimeoutVerdict === "rewait") await restoreDepsWaitAfterTimeout(app.data, prKey, String(job.processInstanceKey ?? ""));
  app.log("info", `deps-timeout: ${prKey} -> ${depsTimeoutVerdict}`, { prKey, depsTimeoutVerdict });
  return { depsTimeoutVerdict };
};

export default handler;
