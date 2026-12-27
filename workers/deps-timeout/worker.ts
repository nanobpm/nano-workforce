// pr.deps-timeout — the dependency-wait timer fired (issue #1397). Automatic file-overlap ordering
// is SOFT and must never cause a dependency-wait escalation: release every still-pending overlap
// edge of this PR (it may land first; the other PR rebases on it) and route back into the
// dependency wait when only overlap edges held it (`rewait`). A HARD (declared / agent-discovered)
// dependency still pending keeps the human escalation (`escalate`).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { fireDepsTimeout, restoreDepsWaitAfterTimeout } from "../../app/overlapOrdering.ts";
import { requireVariables } from "../../app/requiredVariables.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`DepsTimeoutIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.deps-timeout"];

const handler: AppJobHandler<In> = async (job, app) => {
  requireVariables("pr.deps-timeout", job.variables, ["prKey"]);
  const prKey = job.variables.prKey;
  // Persisted + guarded (issue #1139): a redelivery replays its verdict, and a timer that fires after
  // its run resolved or was superseded releases nothing.
  const owner = String(job.processInstanceKey ?? "");
  const { verdict, ignored } = await fireDepsTimeout(app.data, prKey, String(job.jobKey), owner, process.env.GITHUB_TOKEN ?? "");
  // A stale `deps-cleared` published across the timer handoff left the row at `merging`: restore the
  // pollable wait state before the token re-enters `wait-deps` (PR #1400 review).
  // An IGNORED firing (resolved / orphaned / superseded run) ends this instance at the stale-timer
  // end event instead of re-arming `wait-deps` with the replacement run's correlation key (#1139).
  const depsTimeoutVerdict = ignored ? "ignored" : verdict;
  if (depsTimeoutVerdict === "rewait") await restoreDepsWaitAfterTimeout(app.data, prKey, owner);
  app.log("info", `deps-timeout: ${prKey} -> ${depsTimeoutVerdict}`, { prKey, depsTimeoutVerdict });
  return { depsTimeoutVerdict };
};

export default retryingGithubWorker(handler);
