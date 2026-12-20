// pr.triage-post — posts the reviewer-approved before-video to the issue (issue #1157). Idempotent.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { currentTriageGithub, postVideo, triageJobOwner } from "../../app/triage.ts";

const handler: AppJobHandler<Record<string, unknown>, Record<string, never>> = async (job, app) => {
  const triageKey = String(job.variables.triageKey ?? "");
  const owner = triageJobOwner(job.variables);
  const url = await postVideo(app.data, currentTriageGithub(), triageKey, new Date(), job.jobKey, owner);
  app.log.info("triage video posted", { triageKey, url });
  return {};
};

export default retryingGithubWorker(handler);
