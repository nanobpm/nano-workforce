// pr.triage-status — sets a terminal triage status (`stale` on the reply timeout, `failed` when an
// agent's SLA elapses). The status is a literal ioMapping on the task (issue #1157).
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { setTriageStatus, triageJobOwner } from "../../app/triage.ts";

// Entering `recording` (first take or a redo after rejection) resets the previous take's outputs in
// process scope too — not just in SQLite — so a redo that omits a result field can't resurrect the
// rejected video (review r4786502607).
export function statusResetVars(status: string): { videoUrl?: null; videoSummary?: null } {
  return status === "recording" ? { videoUrl: null, videoSummary: null } : {};
}

const handler: AppJobHandler<Record<string, unknown>, { videoUrl?: null; videoSummary?: null }> = async (job, app) => {
  const triageKey = String(job.variables.triageKey ?? "");
  const owner = triageJobOwner(job.variables);
  const status = String(job.variables.triageStatus ?? "");
  if (status === "") throw new Error("pr.triage-status: missing triageStatus");
  await setTriageStatus(app.data, triageKey, status, new Date(), owner);
  app.log.info("triage status", { triageKey, status });
  return statusResetVars(status);
};

export default retryingGithubWorker(handler);
