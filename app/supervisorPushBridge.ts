// Worker-side bridge for the supervisor's push evidence (issue #1323).
//
// A compiled delivery-graph agent task declares explicit output mappings (`agentResultOutputLines`), so
// the supervisor's flat dotted `io.nanobpm.agentResult` job variable stays TASK-LOCAL and never reaches
// the cell's `<el>_prr` reconcile step. It cannot be mapped out either: the pinned engine's FEEL cannot
// name a variable whose name contains dots. The variable is still recorded in the engine's read model
// (scoped to the completed task), so the `pr.reconcile-delivery-pr` worker reads it back from there.
//
// The read is scoped to the CURRENT attempt of this cell's agent task. The compiler numbers every entry
// into the cell's work (`<el>#<n>`), tags the task scope with it (`pushEvidenceAttempt`) and hands the
// same tag to `<el>_prr` as a job variable. That identity comes from the engine's live state, NOT from the
// eventually consistent read model, so a lagging search can only miss the current attempt (no evidence),
// never substitute an earlier one. The envelope is then fetched by exact scope.
// Push evidence counts only when it is also BOUND to this cell's run-scoped branch: the envelope reports
// `pushed: true`, its pushed head is a commit that run authored (`runAuthoredHead`), and that head is the
// remote branch's current head. Anything else (no attempt, no or truncated envelope, a failed push) fails
// closed, so the auth-only escalation still pages a human.
import type { EngineClient } from "@nanobpm/urban";
import { runAuthoredHead } from "./authFaultEscalation.ts";

export const AGENT_RESULT_ENVELOPE = "io.nanobpm.agentResult";
/** Task-local tag naming the attempt (`<el>#<n>`) on the scope of a compiled cell's agent task. */
export const PUSH_EVIDENCE_ATTEMPT_VAR = "pushEvidenceAttempt";

export type PushEvidenceEngine = Pick<EngineClient, "searchVariables">;

/** The `io.nanobpm.agentResult` envelope recorded by exactly the agent-task attempt tagged `attempt`,
 *  decoded; `undefined` unless one such attempt is visible with a readable envelope. */
export async function attemptAgentResult(
  engine: PushEvidenceEngine,
  processInstanceKey: string,
  attempt: string,
): Promise<unknown> {
  const value = JSON.stringify(attempt);
  const tags = (await engine.searchVariables({ processInstanceKey, name: PUSH_EVIDENCE_ATTEMPT_VAR, value }))
    .filter((t) => t.name === PUSH_EVIDENCE_ATTEMPT_VAR && t.value === value);
  if (tags.length !== 1) return undefined; // Not visible yet, or not a unique attempt: no evidence.
  const scopeKey = String(tags[0].scopeKey);
  const rows = await engine.searchVariables({ processInstanceKey, scopeKey, name: AGENT_RESULT_ENVELOPE });
  const row = rows.find((r) => r.name === AGENT_RESULT_ENVELOPE && String(r.scopeKey) === scopeKey);
  if (row === undefined || row.isTruncated) return undefined;
  const raw: unknown = row.value;
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return undefined; // A non-JSON value is no evidence.
  }
}

/** Whether any envelope proves the supervisor pushed `remoteHead` in the run that authored it. */
export function pushEvidenceMatchesHead(envelopes: readonly unknown[], remoteHead: string | null | undefined): boolean {
  const want = typeof remoteHead === "string" ? remoteHead.trim().toLowerCase() : "";
  if (want === "") return false;
  return envelopes.some((env) => runAuthoredHead({ [AGENT_RESULT_ENVELOPE]: env })?.toLowerCase() === want);
}

/** The bridged supervisor-push flag for a reconcile job: the current attempt's recorded envelope, bound to
 *  the branch's remote head. Any lookup failure yields `false` (fail closed). */
export async function bridgedSupervisorPushed(input: {
  engine: PushEvidenceEngine;
  processInstanceKey: string;
  /** The `<el>#<n>` tag the `_prr` job carries (`prReconcileAttempt`); anything else is no evidence. */
  attempt: unknown;
  remoteHead: () => Promise<string | null>;
}): Promise<boolean> {
  if (typeof input.attempt !== "string" || input.attempt === "") return false;
  try {
    const envelope = await attemptAgentResult(input.engine, input.processInstanceKey, input.attempt);
    if (envelope === undefined) return false;
    return pushEvidenceMatchesHead([envelope], await input.remoteHead());
  } catch {
    return false;
  }
}
