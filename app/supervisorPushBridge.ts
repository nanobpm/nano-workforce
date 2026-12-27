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
// remote branch's current head. Anything else (no attempt, no or unreadable envelope, a failed push) fails
// closed, so the auth-only escalation still pages a human.
import type { AppJobHandler, EngineClient } from "@nanobpm/urban";
import { runAuthoredHead } from "./authFaultEscalation.ts";
import { fetchFullVariableValue } from "./engineVariable.ts";

export const AGENT_RESULT_ENVELOPE = "io.nanobpm.agentResult";
/** Task-local tag naming the attempt (`<el>#<n>`) on the scope of a compiled cell's agent task. */
export const PUSH_EVIDENCE_ATTEMPT_VAR = "pushEvidenceAttempt";

export type PushEvidenceEngine = Pick<EngineClient, "searchVariables">;
/** Reads a variable's full value by key; `undefined` when it can't be read. */
export type FullVariableReader = (variableKey: string) => Promise<string | undefined>;

/** The `io.nanobpm.agentResult` envelope recorded by exactly the agent-task attempt tagged `attempt`,
 *  decoded; `undefined` unless one such attempt is visible with a readable envelope. The engine's search
 *  clips long values, and an envelope carries the whole transcript, so a clipped one is re-read in full.
 *  Throws when a recorded envelope can't be read, so the caller can tell that from an absent one. */
export async function attemptAgentResult(
  engine: PushEvidenceEngine,
  processInstanceKey: string,
  attempt: string,
  fetchFull: FullVariableReader = fetchFullVariableValue,
): Promise<unknown> {
  const value = JSON.stringify(attempt);
  const tags = (await engine.searchVariables({ processInstanceKey, name: PUSH_EVIDENCE_ATTEMPT_VAR, value }))
    .filter((t) => t.name === PUSH_EVIDENCE_ATTEMPT_VAR && t.value === value);
  if (tags.length !== 1) return undefined; // Not visible yet, or not a unique attempt: no evidence.
  const scopeKey = String(tags[0].scopeKey);
  const rows = await engine.searchVariables({ processInstanceKey, scopeKey, name: AGENT_RESULT_ENVELOPE });
  const row = rows.find((r) => r.name === AGENT_RESULT_ENVELOPE && String(r.scopeKey) === scopeKey);
  if (row === undefined) return undefined;
  const raw: unknown = row.isTruncated ? await fetchFull(row.variableKey) : row.value;
  if (raw === undefined) throw new Error(`the agent-result envelope of ${attempt} could not be read in full`);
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
  fetchFull?: FullVariableReader;
}): Promise<boolean> {
  if (typeof input.attempt !== "string" || input.attempt === "") return false;
  try {
    const envelope = await attemptAgentResult(input.engine, input.processInstanceKey, input.attempt, input.fetchFull);
    if (envelope === undefined) return false;
    return pushEvidenceMatchesHead([envelope], await input.remoteHead());
  } catch {
    return false;
  }
}

/** Process variable naming the attempt (`<element>#<n>`) of the last SETTLED agent task. Written by the
 *  model's `<agent>-settle` step (or fixed by the consumer's own ioMapping), never by the agent. */
export const AGENT_RESULT_ATTEMPT_VAR = "agentResultAttempt";

const VISIBILITY_ATTEMPTS = 3;
const VISIBILITY_WAIT_MS = 200;
/** A failed read is retried only within this much elapsed time: a slow failure (a full-value read can take
 *  10 s to time out) must not be repeated until the job's lock expires and the job runs twice. */
const FAILED_READ_RETRY_BUDGET_MS = 5_000;

async function attemptMarkerVisible(engine: PushEvidenceEngine, processInstanceKey: string, attempt: string): Promise<boolean> {
  const value = JSON.stringify(attempt);
  const rows = await engine.searchVariables({ processInstanceKey, name: AGENT_RESULT_ATTEMPT_VAR, value });
  return rows.some((r) => r.name === AGENT_RESULT_ATTEMPT_VAR && r.value === value);
}

/** The job's variables with the settled agent attempt's envelope bridged in (issue #890). Every agent task
 *  declares explicit outputs, so the harness's envelope stays task-local. A job without an attempt tag (an
 *  instance on an older definition) is left as-is; a tagged one carries ONLY that attempt's envelope, or
 *  none when it can't be read, never a leftover from an earlier agent. The envelope is evidence and audit
 *  text, never required, so a failed lookup does not fail the job. The read model can lag: the attempt
 *  marker is written after the envelope, so until the marker is visible an absent envelope may just be
 *  unindexed and gets a short bounded wait; once it is visible, absent means the agent returned none. A
 *  read that FAILED says nothing about absence, so it is retried within the same bound,
 *  unless the failure itself was slow. */
export async function bridgeAgentResult<V extends object>(
  engine: PushEvidenceEngine | undefined,
  processInstanceKey: unknown,
  variables: V,
  waitMs = VISIBILITY_WAIT_MS,
  fetchFull?: FullVariableReader,
): Promise<V> {
  const attempt = AGENT_RESULT_ATTEMPT_VAR in variables ? variables[AGENT_RESULT_ATTEMPT_VAR] : undefined;
  if (typeof attempt !== "string" || attempt === "") return variables;
  let envelope: unknown;
  const started = Date.now();
  for (let i = 0; engine && processInstanceKey != null && envelope === undefined && i < VISIBILITY_ATTEMPTS; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      // Marker first: read the other way round, both could land between the two reads.
      const caughtUp = await attemptMarkerVisible(engine, String(processInstanceKey), attempt);
      envelope = await attemptAgentResult(engine, String(processInstanceKey), attempt, fetchFull);
      if (caughtUp) break;
    } catch {
      // A failed read is not an absent envelope: try again. Out of tries or time, the result is no evidence.
      if (Date.now() - started >= FAILED_READ_RETRY_BUDGET_MS) break;
    }
  }
  return { ...variables, [AGENT_RESULT_ENVELOPE]: envelope };
}

/** Wrap a worker that reads `io.nanobpm.agentResult` so it sees the settled attempt's envelope. */
export function withAgentResult<In extends object, Out extends object>(handler: AppJobHandler<In, Out>): AppJobHandler<In, Out> {
  return async (job, app) =>
    handler({ ...job, variables: await bridgeAgentResult(app.engine, job.processInstanceKey, job.variables) }, app);
}
