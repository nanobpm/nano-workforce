// Worker-side bridge for the supervisor's push evidence (issue #1323).
//
// A compiled delivery-graph agent task declares explicit output mappings (`agentResultOutputLines`), so
// the supervisor's flat dotted `io.nanobpm.agentResult` job variable stays TASK-LOCAL and never reaches
// the cell's `<el>_prr` reconcile step. It cannot be mapped out either: the pinned engine's FEEL cannot
// name a variable whose name contains dots. The variable is still recorded in the engine's read model
// (scoped to the completed task), so the `pr.reconcile-delivery-pr` worker reads it back from there.
//
// The read is scoped to the CURRENT attempt of this cell's agent task. The compiler numbers every entry
// into the cell's work (`<el>_task#<n>`), tags the task scope with it (`pushEvidenceAttempt`) and hands the
// same tag to `<el>_prr` as a job variable (the MARKER). The tag on the agent's own scope is only a hint:
// a completion is merged into that scope, so an agent can overwrite the tag's VALUE. It cannot remove the
// row, forge its scope key, or write outside its scope. So the evidence is the newest run of that element,
// by engine-assigned scope key, and only if its tag still matches; an overwritten tag means no evidence.
// "Newest" is sound only once the current run is visible in the eventually consistent read model, which
// the marker proves: it is written after the agent completed, in a scope no agent can write to.
// Push evidence counts only when it is also BOUND to this cell's run-scoped branch: the envelope reports
// `pushed: true`, its pushed head is a commit that run authored (`runAuthoredHead`), and that head is the
// remote branch's current head. Anything else (no attempt, no or unreadable envelope, a failed push) fails
// closed, so the auth-only escalation still pages a human.
import { type AppJobHandler, type EngineClient, paginate } from "@nanobpm/urban";
import { runAuthoredHead } from "./authFaultEscalation.ts";
import { fetchFullVariableValue } from "./engineVariable.ts";

export const AGENT_RESULT_ENVELOPE = "io.nanobpm.agentResult";
/** Task-local tag naming the attempt (`<element>#<n>`) on the scope of an agent task. `<element>` is the
 *  task's own element id, which the bridge matches against the engine's owner of that scope. */
export const PUSH_EVIDENCE_ATTEMPT_VAR = "pushEvidenceAttempt";
/** The same tag on the `<el>_prr` reconcile job of that cell. */
export const PR_RECONCILE_ATTEMPT_VAR = "prReconcileAttempt";

export type PushEvidenceEngine = Pick<EngineClient, "searchVariables" | "searchVariablesPage" | "getElementInstance">;
/** Reads a variable's full value by key; `undefined` when it can't be read. */
export type FullVariableReader = (variableKey: string) => Promise<string | undefined>;

const VISIBILITY_ATTEMPTS = 3;
const VISIBILITY_WAIT_MS = 200;
/** A failed read is retried only within this much elapsed time: a slow failure (a full-value read can take
 *  10 s to time out) must not be repeated until the job's lock expires and the job runs twice. */
const FAILED_READ_RETRY_BUDGET_MS = 5_000;

/** Which attempt to read, and the engine-owned variable that carries its tag to the consumer. */
type AttemptRef = { processInstanceKey: string; attempt: string; markerVar: string };

/** The scope of the settled agent run `attempt` names. `caughtUp` is false while the read model has not
 *  indexed the marker yet; the scope is unknown until then. Throws when a run's owning element can't be
 *  determined: that is a failed read, which the caller retries and then treats as no evidence. */
async function settledScope(engine: PushEvidenceEngine, ref: AttemptRef): Promise<{ caughtUp: boolean; scopeKey?: string }> {
  const { processInstanceKey, attempt, markerVar } = ref;
  const value = JSON.stringify(attempt);
  // Marker first: read the other way round, both could land between the two reads.
  const markers = (await engine.searchVariables({ processInstanceKey, name: markerVar, value }))
    .filter((r) => r.name === markerVar && r.value === value);
  if (markers.length === 0) return { caughtUp: false };
  // Every run, whatever its tag says now: a filter on the value would hide an overwritten one.
  const runs: { scopeKey: string; intact: boolean }[] = [];
  for await (const r of paginate((page) => engine.searchVariablesPage({ filter: { processInstanceKey, name: PUSH_EVIDENCE_ATTEMPT_VAR }, page }))) {
    if (r.name === PUSH_EVIDENCE_ATTEMPT_VAR) runs.push({ scopeKey: String(r.scopeKey), intact: r.value === value });
  }
  // A marker in an agent's own scope is that agent's completion, not the engine's.
  const agentScopes = new Set(runs.map((r) => r.scopeKey));
  if (markers.every((m) => agentScopes.has(String(m.scopeKey)))) return { caughtUp: false };
  if (runs.filter((r) => r.intact).length !== 1) return { caughtUp: true }; // Overwritten or ambiguous: no evidence.
  const elementId = attempt.slice(0, attempt.lastIndexOf("#"));
  runs.sort((a, b) => (BigInt(a.scopeKey) < BigInt(b.scopeKey) ? 1 : -1));
  for (const run of runs) {
    // Another element's run (a parallel cell) says nothing about this one. An unknown owner proves neither:
    // accepting it could take a parallel cell's forged tag, skipping it could pass over this cell's newest run.
    const owner = (await engine.getElementInstance(run.scopeKey))?.elementId;
    if (!owner) throw new Error(`the owning element of scope ${run.scopeKey} is unknown`);
    if (owner !== elementId) continue;
    return run.intact ? { caughtUp: true, scopeKey: run.scopeKey } : { caughtUp: true };
  }
  return { caughtUp: true };
}

/** The envelope recorded on one agent scope, decoded; `undefined` when there is none. The engine's search
 *  clips long values, and an envelope carries the whole transcript, so a clipped one is re-read in full.
 *  Throws when a recorded envelope can't be read, so the caller can tell that from an absent one. */
async function scopeEnvelope(engine: PushEvidenceEngine, processInstanceKey: string, scopeKey: string, fetchFull: FullVariableReader): Promise<unknown> {
  const rows = await engine.searchVariables({ processInstanceKey, scopeKey, name: AGENT_RESULT_ENVELOPE });
  const row = rows.find((r) => r.name === AGENT_RESULT_ENVELOPE && String(r.scopeKey) === scopeKey);
  if (row === undefined) return undefined;
  const raw: unknown = row.isTruncated ? await fetchFull(row.variableKey) : row.value;
  if (raw === undefined) throw new Error(`the agent-result envelope of scope ${scopeKey} could not be read in full`);
  try {
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return undefined; // A non-JSON value is no evidence.
  }
}

/** The settled attempt's envelope, or `undefined`; never another attempt's, and never a throw. The marker is
 *  written after the envelope, so until it is visible the read model may just lag and gets a short bounded
 *  wait; once it is visible, absent means the agent returned none. A read that FAILED says nothing about
 *  absence, so it is retried within the same bound, unless the failure itself was slow. */
async function settledEnvelope(engine: PushEvidenceEngine, ref: AttemptRef, waitMs: number, fetchFull: FullVariableReader): Promise<unknown> {
  const started = Date.now();
  for (let i = 0; i < VISIBILITY_ATTEMPTS; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    try {
      const { caughtUp, scopeKey } = await settledScope(engine, ref);
      if (caughtUp) return scopeKey === undefined ? undefined : await scopeEnvelope(engine, ref.processInstanceKey, scopeKey, fetchFull);
    } catch {
      // A failed read is not an absent envelope: try again. Out of tries or time, the result is no evidence.
      if (Date.now() - started >= FAILED_READ_RETRY_BUDGET_MS) break;
    }
  }
  return undefined;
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
  /** The `<el>_task#<n>` tag the `_prr` job carries (`prReconcileAttempt`); anything else is no evidence. */
  attempt: unknown;
  remoteHead: () => Promise<string | null>;
  fetchFull?: FullVariableReader;
  waitMs?: number;
}): Promise<boolean> {
  if (typeof input.attempt !== "string" || input.attempt === "") return false;
  try {
    const ref = { processInstanceKey: input.processInstanceKey, attempt: input.attempt, markerVar: PR_RECONCILE_ATTEMPT_VAR };
    const envelope = await settledEnvelope(input.engine, ref, input.waitMs ?? VISIBILITY_WAIT_MS, input.fetchFull ?? fetchFullVariableValue);
    if (envelope === undefined) return false;
    return pushEvidenceMatchesHead([envelope], await input.remoteHead());
  } catch {
    return false;
  }
}

/** Process variable naming the attempt (`<element>#<n>`) of the last SETTLED agent task. Written by the
 *  model's `<agent>-settle` step (or fixed by the consumer's own ioMapping), never by the agent. */
export const AGENT_RESULT_ATTEMPT_VAR = "agentResultAttempt";

/** The job's variables with the settled agent attempt's envelope bridged in (issue #890). Every agent task
 *  declares explicit outputs, so the harness's envelope stays task-local. A job without an attempt tag (an
 *  instance on an older definition) is left as-is; a tagged one carries ONLY that attempt's envelope, or
 *  none when it can't be read, never a leftover from an earlier agent. The envelope is evidence and audit
 *  text, never required, so a failed lookup does not fail the job. */
export async function bridgeAgentResult<V extends object>(
  engine: PushEvidenceEngine | undefined,
  processInstanceKey: unknown,
  variables: V,
  waitMs = VISIBILITY_WAIT_MS,
  fetchFull: FullVariableReader = fetchFullVariableValue,
): Promise<V> {
  const attempt = AGENT_RESULT_ATTEMPT_VAR in variables ? variables[AGENT_RESULT_ATTEMPT_VAR] : undefined;
  if (typeof attempt !== "string" || attempt === "") return variables;
  const envelope = engine && processInstanceKey != null
    ? await settledEnvelope(engine, { processInstanceKey: String(processInstanceKey), attempt, markerVar: AGENT_RESULT_ATTEMPT_VAR }, waitMs, fetchFull)
    : undefined;
  return { ...variables, [AGENT_RESULT_ENVELOPE]: envelope };
}

/** Wrap a worker that reads `io.nanobpm.agentResult` so it sees the settled attempt's envelope. */
export function withAgentResult<In extends object, Out extends object>(handler: AppJobHandler<In, Out>): AppJobHandler<In, Out> {
  return async (job, app) =>
    handler({ ...job, variables: await bridgeAgentResult(app.engine, job.processInstanceKey, job.variables) }, app);
}
