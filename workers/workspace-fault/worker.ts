// pr.workspace-fault — a review round that reported "no provisioned workspace" (issue #1548).
//
// `gw-status` routes such a round here instead of to `persist-escalation` / the round record: it is a
// worker-host (infrastructure) fault, not a review round. This worker counts CONSECUTIVE faults and
// accumulates the servicing host(s); below the threshold the loop re-enters `capture-head` (which
// rebuilds the repository envelope) WITHOUT recording a round. At the threshold it sets
// `workspaceFaultEscalate` + an infrastructure question, and the model routes to `pr.persist-escalation`,
// which records a distinct `infrastructure` escalation (no round row). The classifier, threshold and
// question live in app/workspaceFault.ts. `persist-round` resets the counter after a real round.
import type { AppJobHandler } from "@nanobpm/urban";
import { lastActivatedWorker } from "../../app/agentActivationLedger.ts";
import {
  addHost,
  cloneErrorOf,
  WORKSPACE_FAULT_ESCALATE_AFTER,
  workspaceFaultQuestion,
} from "../../app/workspaceFault.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.workspace-fault"];

function nonBlank(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

export function makeHandler(deps: {
  lastWorker: (app: Parameters<AppJobHandler<In>>[1], pik: string) => Promise<string | undefined>;
}): AppJobHandler<In> {
  return async (job, app) => {
    const v = job.variables;
    const vars: Record<string, unknown> = v;
    const pik = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
    const host = nonBlank(vars.agent) ?? (await deps.lastWorker(app, pik));
    const count = (typeof v.workspaceFaultCount === "number" ? v.workspaceFaultCount : 0) + 1;
    const hosts = addHost(v.workspaceFaultHosts, host);
    // Carry the last known clone diagnostic across the streak: capture-head clears summary/question
    // before the retry, so only an earlier faulted round may have reported it.
    const cloneError = cloneErrorOf(v.summary, v.question) ?? nonBlank(v.workspaceFaultCloneError) ?? null;
    if (count < WORKSPACE_FAULT_ESCALATE_AFTER) {
      return {
        workspaceFaultCount: count,
        workspaceFaultHosts: hosts,
        workspaceFaultCloneError: cloneError ?? "",
        workspaceFaultEscalate: false,
      };
    }
    const question = workspaceFaultQuestion({
      prKey: v.prKey,
      count,
      hosts,
      cloneError,
    });
    // Reset the streak: the escalation's answer re-enters the round fresh.
    return {
      workspaceFaultCount: 0,
      workspaceFaultHosts: "",
      workspaceFaultCloneError: "",
      workspaceFaultEscalate: true,
      status: "blocked",
      question,
    };
  };
}

const handler = makeHandler({ lastWorker: (app, pik) => lastActivatedWorker(app.data, pik) });
export default handler;
