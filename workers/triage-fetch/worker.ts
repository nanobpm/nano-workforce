// pr.triage-fetch — reads the issue (title, body, human comments) into `decisionState`, the state the
// `assess` decision task answers its completeness questions on (issue #1157).
import type { AppJobHandler } from "@nanobpm/urban";
import { currentTriageGithub, fetchTriageState } from "../../app/triage.ts";

const handler: AppJobHandler<Record<string, unknown>, { decisionState: string }> = async (job, app) => {
  const triageKey = String(job.variables.triageKey ?? "");
  const owner = job.processInstanceKey != null ? String(job.processInstanceKey) : undefined;
  const decisionState = await fetchTriageState(app.data, currentTriageGithub(), triageKey, new Date(), owner);
  app.log.info("triage issue read", { triageKey, chars: decisionState.length });
  return { decisionState };
};

export default handler;
