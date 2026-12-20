// pr.triage-video — records the video agent's before-video on the triage row and parks it on the
// human review (issue #1157).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { recordVideo, triageJobOwner } from "../../app/triage.ts";

const handler: AppJobHandler<Record<string, unknown>, Record<string, never>> = async (job, app) => {
  const v = job.variables;
  const triageKey = String(v.triageKey ?? "");
  const owner = triageJobOwner(job.variables);
  await recordVideo(app.data, triageKey, { videoUrl: v.videoUrl, videoSummary: v.videoSummary, feedback: v.feedback }, new Date(), owner);
  app.log.info("triage video recorded", { triageKey });
  return {};
};

export default retryingGithubWorker(handler);
