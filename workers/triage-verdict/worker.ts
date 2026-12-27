// pr.triage-verdict — persists the triage agent's completeness verdict on the triage row and returns
// the strict routing boolean `triageComplete` the `gw-complete` gateway reads (issue #1157).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { recordVerdict, triageJobOwner } from "../../app/triage.ts";

const handler: AppJobHandler<Record<string, unknown>, { triageComplete: boolean }> = async (job, app) => {
  const v = job.variables;
  const triageKey = String(v.triageKey ?? "");
  const owner = triageJobOwner(job.variables);
  const triageComplete = await recordVerdict(app.data, triageKey, { complete: v.complete, missing: v.missing, summary: v.summary }, new Date(), owner);
  app.log.info("triage verdict", { triageKey, triageComplete });
  return { triageComplete };
};

export default retryingGithubWorker(handler);
