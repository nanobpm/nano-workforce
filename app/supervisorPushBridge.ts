// Worker-side bridge for the supervisor's push evidence (issue #1323).
//
// A compiled delivery-graph agent task declares explicit output mappings (`agentResultOutputLines`), so
// the supervisor's flat dotted `io.nanobpm.agentResult` job variable stays TASK-LOCAL and never reaches
// the cell's `<el>_prr` reconcile step. It cannot be mapped out either: the pinned engine's FEEL cannot
// name a variable whose name contains dots. The variable is still recorded in the engine's read model
// (scoped to the completed task), so the `pr.reconcile-delivery-pr` worker reads it back from there.
//
// The read is a process-instance-wide search, which may also return another cell's (or an earlier
// attempt's) envelope. Push evidence therefore counts only when it is BOUND to this cell's run-scoped
// branch: the envelope reports `pushed: true`, its pushed head is a commit that run authored
// (`runAuthoredHead`), and that head is the remote branch's current head. Anything else fails closed,
// so the auth-only escalation still pages a human.
import type { EngineClient } from "@nanobpm/urban";
import { runAuthoredHead } from "./authFaultEscalation.ts";

export const AGENT_RESULT_ENVELOPE = "io.nanobpm.agentResult";

export type PushEvidenceEngine = Pick<EngineClient, "searchVariables">;

/** Every recorded `io.nanobpm.agentResult` envelope in a process instance, decoded (malformed rows dropped). */
export async function recordedAgentResults(engine: PushEvidenceEngine, processInstanceKey: string): Promise<unknown[]> {
  const rows = await engine.searchVariables({ processInstanceKey, name: AGENT_RESULT_ENVELOPE });
  const out: unknown[] = [];
  for (const row of rows) {
    if (row.name !== AGENT_RESULT_ENVELOPE || row.isTruncated) continue;
    const raw: unknown = row.value;
    try {
      out.push(typeof raw === "string" ? JSON.parse(raw) : raw);
    } catch {
      // A truncated or non-JSON value is no evidence.
    }
  }
  return out;
}

/** Whether any envelope proves the supervisor pushed `remoteHead` in the run that authored it. */
export function pushEvidenceMatchesHead(envelopes: readonly unknown[], remoteHead: string | null | undefined): boolean {
  const want = typeof remoteHead === "string" ? remoteHead.trim().toLowerCase() : "";
  if (want === "") return false;
  return envelopes.some((env) => runAuthoredHead({ [AGENT_RESULT_ENVELOPE]: env })?.toLowerCase() === want);
}

/** The bridged supervisor-push flag for a reconcile job: the in-scope envelope when present (a hand-authored
 *  task without output mappings), else the engine's recorded envelopes bound to the branch's remote head.
 *  Any lookup failure yields `false` (fail closed). */
export async function bridgedSupervisorPushed(input: {
  engine: PushEvidenceEngine;
  processInstanceKey: string;
  remoteHead: () => Promise<string | null>;
}): Promise<boolean> {
  try {
    const envelopes = await recordedAgentResults(input.engine, input.processInstanceKey);
    if (envelopes.length === 0) return false;
    return pushEvidenceMatchesHead(envelopes, await input.remoteHead());
  } catch {
    return false;
  }
}
