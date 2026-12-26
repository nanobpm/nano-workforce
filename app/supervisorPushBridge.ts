// Worker-side bridge for the supervisor's push evidence (issue #1323).
//
// A compiled delivery-graph agent task declares explicit output mappings (`agentResultOutputLines`), so
// the supervisor's flat dotted `io.nanobpm.agentResult` job variable stays TASK-LOCAL and never reaches
// the cell's `<el>_prr` reconcile step. It cannot be mapped out either: the pinned engine's FEEL cannot
// name a variable whose name contains dots. The variable is still recorded in the engine's read model
// (scoped to the completed task), so the `pr.reconcile-delivery-pr` worker reads it back from there.
//
// The read is scoped to the CURRENT attempt of this cell's agent task: the compiler tags every attempt's
// task scope with a task-local `pushEvidenceCell = "<el>"` input, so a value-narrowed search finds this
// cell's attempts only, the newest scope (element-instance keys grow) is the current one, so a Retry's
// stale envelope from an earlier attempt never counts, and the envelope is fetched by exact scope, so no
// search page of other cells' envelopes can hide it. Push evidence then counts only when it is BOUND to this cell's
// run-scoped branch: the envelope reports `pushed: true`, its pushed head is a commit that run authored
// (`runAuthoredHead`), and that head is the remote branch's current head. Anything else (no attempt,
// no or truncated envelope, a failed push) fails closed, so the auth-only escalation still pages a human.
import type { EngineClient } from "@nanobpm/urban";
import { runAuthoredHead } from "./authFaultEscalation.ts";

export const AGENT_RESULT_ENVELOPE = "io.nanobpm.agentResult";
/** Task-local tag naming the compiled cell (`<el>`) on every attempt of its agent task's scope. */
export const PUSH_EVIDENCE_CELL_VAR = "pushEvidenceCell";

/** The engine's variable-search page size: a full page cannot prove it holds the newest attempt. */
export const VARIABLE_SEARCH_PAGE = 100;

export type PushEvidenceEngine = Pick<EngineClient, "searchVariables">;

/** The compiled cell (`<el>`) of a `<el>_prr` reconcile element id (`undefined` otherwise). */
export function cellOfReconcileElement(reconcileElementId: unknown): string | undefined {
  if (typeof reconcileElementId !== "string" || !reconcileElementId.endsWith("_prr")) return undefined;
  const cell = reconcileElementId.slice(0, -"_prr".length);
  return cell === "" ? undefined : cell;
}

const keyOrder = (k: string): bigint => {
  try {
    return BigInt(k);
  } catch {
    return -1n;
  }
};

/** The `io.nanobpm.agentResult` envelope of the CURRENT (newest) attempt of `cell`'s agent task, decoded;
 *  `undefined` when there is no attempt or that attempt recorded no readable envelope. */
export async function currentAttemptAgentResult(
  engine: PushEvidenceEngine,
  processInstanceKey: string,
  cell: string,
): Promise<unknown> {
  const value = JSON.stringify(cell);
  const tags = await engine.searchVariables({ processInstanceKey, name: PUSH_EVIDENCE_CELL_VAR, value });
  // A full page may omit the newest attempt (the search returns one page), so fail closed (#1323 review).
  if (tags.length >= VARIABLE_SEARCH_PAGE) return undefined;
  let latest: string | undefined;
  for (const t of tags) {
    if (t.name !== PUSH_EVIDENCE_CELL_VAR || t.value !== value) continue;
    const k = String(t.scopeKey);
    if (latest === undefined || keyOrder(k) > keyOrder(latest)) latest = k;
  }
  if (latest === undefined) return undefined;
  const rows = await engine.searchVariables({ processInstanceKey, scopeKey: latest, name: AGENT_RESULT_ENVELOPE });
  const row = rows.find((r) => r.name === AGENT_RESULT_ENVELOPE && String(r.scopeKey) === latest);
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
  cell: string;
  remoteHead: () => Promise<string | null>;
}): Promise<boolean> {
  try {
    const envelope = await currentAttemptAgentResult(input.engine, input.processInstanceKey, input.cell);
    if (envelope === undefined) return false;
    return pushEvidenceMatchesHead([envelope], await input.remoteHead());
  } catch {
    return false;
  }
}
