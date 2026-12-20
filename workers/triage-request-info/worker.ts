// pr.triage-request-info — comments on the issue asking its author for the specific missing info,
// then parks the triage row on `awaiting_author`; the poller correlates the reply (issue #1157).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { currentTriageGithub, requestInfo, triageJobOwner } from "../../app/triage.ts";

const handler: AppJobHandler<Record<string, unknown>, Record<string, never>> = async (job, app) => {
  const triageKey = String(job.variables.triageKey ?? "");
  const owner = triageJobOwner(job.variables);
  await requestInfo(app.data, currentTriageGithub(), triageKey, job.variables.missing, job.variables.decision, new Date(), job.jobKey, owner);
  app.log.info("triage info requested", { triageKey });
  return {};
};

export default retryingGithubWorker(handler);
