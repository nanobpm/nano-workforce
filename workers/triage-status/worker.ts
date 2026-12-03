// pr.triage-status — sets a terminal triage status (`stale` on the reply timeout, `failed` when an
// agent's SLA elapses). The status is a literal ioMapping on the task (issue #1157).
import type { AppJobHandler } from "@nanobpm/urban";
import { setTriageStatus } from "../../app/triage.ts";

const handler: AppJobHandler<Record<string, unknown>, Record<string, never>> = async (job, app) => {
  const triageKey = String(job.variables.triageKey ?? "");
  const owner = job.processInstanceKey != null ? String(job.processInstanceKey) : undefined;
  const status = String(job.variables.triageStatus ?? "");
  if (status === "") throw new Error("pr.triage-status: missing triageStatus");
  await setTriageStatus(app.data, triageKey, status, new Date(), owner);
  app.log.info("triage status", { triageKey, status });
  return {};
};

export default handler;
