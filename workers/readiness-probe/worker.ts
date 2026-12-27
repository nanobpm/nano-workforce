// pr.readiness-probe — the ReadinessProbe executor (ADR 0001 §2, issue #258).
//
// The service-task half of the durable wait-gate (`resources/processes/readiness-gate.bpmn`). Since
// #428, the worker performs exactly one probe per activation; retry cadence and timeout bounds live in
// BPMN timers owned by the deterministic engine. A green probe publishes the `readiness-ready` message
// the gate's event-based gateway correlates; a red probe returns not-ready and lets the model schedule
// the next activation or the final timeout path.
//
// Secrets never appear in the descriptor, a process variable, or a log line: a credential is read at
// execution time from the typed env-contract (`credentialEnv` → `readEnv`) and the probe's
// target/output is redacted before logging (ADR 0004 pinned decision 2).
import type { AppJobHandler } from "@nanobpm/urban";
import { listEnvelope } from "../../app/apiShape.ts";
import { type DependencyStateBatcher, sharedDependencyStates } from "../../app/dependencyStates.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { getLineage } from "../../app/lineage.ts";
import type { Backoff } from "../../app/readiness.ts";
import {
  capabilityUpstreamState,
  defaultProbeExec,
  isBackoff,
  makeCapabilityFallback,
  nextPollEvery,
  type ProbeExec,
  type ProbeResult,
  ProbeUnobservableError,
  parseProbe,
  probeOnce,
  READINESS_READY_MESSAGE,
  type ReadinessProbe,
  redactTarget,
  type UpstreamState,
  WAIT_SKIPPED_DETAIL_PREFIX,
} from "../../app/readiness.ts";
import { wakeKeyOfProbe } from "../../app/readinessWake.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

// Input/output typed off the model data envelopes (`ReadinessProbeIn` / `ReadinessProbeOut`), the
// single source of truth for this worker's wire contract (ADR 0040).
type In = WorkerInputs["pr.readiness-probe"];
type Out = WorkerOutputs["pr.readiness-probe"];

/** The message the gate's event-based gateway correlates on `=gateKey` to release the wait. */
export { READINESS_READY_MESSAGE };

/** The canonical gate-payload keys the matcher's `bind` must never override. `bind` is the
 * kind-agnostic emit primitive (#274 Gap B), but it flows from matcher output into both the
 * `readiness-ready` message variables and the worker output — so a matcher that binds `ready`/`detail`
 * could shadow the canonical payload and break the gate contract. */
const RESERVED_BIND_KEYS: ReadonlySet<string> = new Set(["ready", "detail", "observed", "waitSkipped"]);
export function safeBind(bind?: Record<string, string>): Record<string, string> {
  if (!bind) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(bind)) {
    if (!RESERVED_BIND_KEYS.has(k)) out[k] = v;
  }
  return out;
}

function errorDetail(err: unknown): string {
  return `probe error: ${err instanceof Error ? err.name : "Error"}`;
}

/** Fail-closed guard for an UNRESOLVED wait-gate target (issue #872, PR #876 review). A `wait` node's
 * probe `target` is late-bound from an upstream emit: the compiler rewrites it to the observed value
 * when that fact resolved to a non-null value, otherwise it writes NULL (the compiler owns the
 * resolved/unresolved provenance — it is the only component that knows whether the target was actually
 * bound). A probe left with a null/blank target MUST NOT pass through — it is not a real handle, so the
 * gate is NOT satisfiable yet. Returning not-ready keeps the gate parked so its bounded timeout
 * escalates to a human, instead of either incident-ing inside `parseProbe` (which throws on a blank
 * target) or — worse — silently treating the null target as "ready". Returns `null` when the target is
 * a usable literal (let `parseProbe` run).
 *
 * Deliberately NO fact-ref SYNTAX test here: a dotted, hash-free literal (`check.sh`) is a VALID
 * `command` target yet is indistinguishable from an unresolved `<node>.<fact>` reference by shape
 * alone — guarding on syntax parked such a gate forever without ever running its probe (PR #876
 * review). Only the compiler's null provenance marks an unresolved target. */
function unresolvedTargetDetail(rawProbe: unknown): string | null {
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
  const target = isRecord(rawProbe) ? rawProbe.target : undefined;
  assertWellFormedTarget(target);
  if (typeof target !== "string" || target.trim() === "") {
    // A `pr` wait runs only after its upstream producer finished (#1495 review): a producer that did not
    // skip yet emitted no PR can never bind one, so raise it now instead of waiting out the timeout.
    // (A skipped producer is satisfied earlier by `skippedTargetDetail`.)
    const kind = isRecord(rawProbe) && typeof rawProbe.kind === "string" ? rawProbe.kind.trim() : "";
    if (kind === "pr") throw new ProbeUnobservableError("pr: cannot observe target — upstream emitted no PR reference (unresolved target)");
    return "wait gate: unresolved target (not ready)";
  }
  return null;
}

/** Issue #1028 (PR #1302 review): a late-bound probe target is a string handle or absent (null /
 * undefined). Anything else (a number, object, array, boolean) is a malformed bind; it must not be
 * read as "unresolved" (parked) or "skipped" (released). Throws a clear error, so the job raises an
 * incident naming the bad target type. */
export function assertWellFormedTarget(target: unknown): void {
  if (target === null || target === undefined || typeof target === "string") return;
  const kind = Array.isArray(target) ? "array" : typeof target;
  throw new Error(`readiness-probe: malformed bound target (expected a string or null, got ${kind})`);
}

/** Issue #1028: the compiler marks a late-bound probe `skipped: true` when the target's producer is an
 * agent that reported `status: "skipped"`. Only a skipped producer with NO bound target counts — a real
 * target is always probed. Returns the skip detail, or `null` to probe normally. */
export function skippedTargetDetail(rawProbe: unknown): string | null {
  if (typeof rawProbe !== "object" || rawProbe === null) return null;
  const target = Reflect.get(rawProbe, "target");
  // A malformed bound target (not a string, not absent) is never "no target": fail the bind loudly.
  assertWellFormedTarget(target);
  if (Reflect.get(rawProbe, "skipped") !== true) return null;
  if (typeof target === "string" && target.trim() !== "") return null;
  return `${WAIT_SKIPPED_DETAIL_PREFIX} — upstream producer skipped (no target to wait on)`;
}

/** Single activation of the readiness probe. The engine owns retry cadence and the timeout boundary;
 * this function performs one `probeOnce`, publishes only when ready, and optionally performs exactly
 * one empirical fallback on a model-marked last attempt. */
export async function probeSingleShot(deps: {
  probe: ReadinessProbe;
  exec: ProbeExec;
  env: Record<string, string | undefined>;
  publish: (detail: string, bind?: Record<string, string>) => Promise<void>;
  lastAttempt?: boolean;
  /** An acknowledged gate's periodic verify-at-bound run (feature.bpmn `preflight-probe-last-attempt`):
   * still a boundary attempt (fallback runs), but nothing escalates, so a not-ready result logs at info. */
  verifyAtBound?: boolean | (() => Promise<boolean>);
  fallback?: () => Promise<ProbeResult | null>;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}): Promise<ProbeResult> {
  const label = redactTarget(deps.probe);
  const res: ProbeResult = await probeOnce(deps.probe, deps.exec, deps.env).catch((err) => {
    // A probe that cannot observe its target (issue #1141) must be RAISED, not read as not-ready:
    // rethrow so the job fails and the engine opens an incident carrying the reason now, instead of
    // the gate sitting silent until its multi-day timeout.
    if (err instanceof ProbeUnobservableError) {
      deps.warn?.(`readiness probe ${label}: ${err.message}`);
      throw err;
    }
    return { ready: false, detail: errorDetail(err) };
  });
  deps.log?.(`readiness probe ${label}: ${res.detail}`);
  if (res.ready) {
    await deps.publish(res.detail, res.bind);
    return res;
  }
  if (deps.lastAttempt !== true) return res;

  const settled = deps.fallback
    ? await deps.fallback().catch((err) => {
        deps.log?.(`readiness probe ${label} fallback error: ${err instanceof Error ? err.name : "Error"}`);
        return null;
      })
    : null;
  if (settled?.ready) {
    deps.log?.(`readiness probe ${label} fallback: ${settled.detail}`);
    await deps.publish(settled.detail, settled.bind);
    return settled;
  }
  // Boundary last attempt and STILL not ready: this is the escalation trigger. Surface a structured
  // warn (issue #514 Defect A) carrying the probe's last detail + what it OBSERVED, so a false-negative
  // (a matching release was live but its provenance body was momentarily empty) is diagnosable from the
  // logs — not just a contextless "escalated". `observed` is diagnostic-only and secret-free.
  const failingDetail = settled ? `${res.detail} (fallback: ${settled.detail})` : res.detail;
  const observed = settled?.observed ?? res.observed;
  // Resolved only HERE, at the boundary (issue #1754): the caller may need a fresh upstream read to
  // know whether this boundary re-escalates, and that read is paid only on a not-ready last attempt.
  const verifyAtBound = typeof deps.verifyAtBound === "function" ? await deps.verifyAtBound() : deps.verifyAtBound === true;
  const report = verifyAtBound ? deps.log : deps.warn;
  report?.(
    verifyAtBound
      ? `readiness gate verify-at-bound ${label}: still not ready (acknowledged, not escalating) — ${failingDetail}` +
          (observed ? `; observed: ${observed}` : "")
      : `readiness gate escalating ${label}: not ready at boundary — ${failingDetail}` +
      (observed ? `; observed: ${observed}` : ""),
  );
  // Return the actual failing probe detail (not a generic "gate boundary reached" string): downstream
  // the wait-gate seeds `probeDetail` and the escalation context FEEL from `detail`, so overwriting it
  // here would make the escalation non-diagnostic — the very defect this change fixes. The fact that the
  // boundary/timeout was reached is already communicated by the escalation context ("exceeded its SLA …
  // before its ReadinessProbe went green") and the structured WARN above.
  return {
    ready: false,
    detail: failingDetail,
    observed,
  };
}

/** The ONE gateKey reader: returns the raw key, throwing (→ incident) on a blank one. */
export function readGateKey(vars: { gateKey?: unknown }): string {
  const gateKey = String(vars.gateKey ?? "");
  if (gateKey.trim() === "") throw new Error("readiness-probe: 'gateKey' is required (blank correlation key)");
  return gateKey;
}

/** Normalize the required process variables the gate seeds, failing fast when either is unusable. */
export function readGateVars(vars: { gateKey?: unknown; probeTimeout?: unknown }): {
  gateKey: string;
  probeTimeout: string;
} {
  const gateKey = readGateKey(vars);
  const { probeTimeout } = vars;
  if (typeof probeTimeout !== "string" || probeTimeout.trim() === "")
    throw new Error("readiness-probe: 'probeTimeout' is required (per-instance timer bound)");
  return { gateKey, probeTimeout };
}

// ── Deterministic-exec test seam (issue #450) ───────────────────────────────────────────────────
// The probe's I/O runs through {@link defaultProbeExec} — a REAL `node:child_process` subprocess (for
// `command` probes) / `fetch` (for `http`). A real subprocess is real-time async work that spans
// multiple macrotasks, which the urban-testkit's *virtual-clock* `settle()`/`drain()` fixpoint cannot
// deterministically await: it can return before the probe publishes `readiness-ready`, so a gate-flow
// e2e races the subprocess (the same fire-and-forget-across-teardown hazard behind the testkit
// use-after-free, nano-ide#446). An e2e under the virtual clock injects a synchronous, in-memory
// `ProbeExec` here so the probe resolves *within* the drain fixpoint — no real spawn, no wall-clock
// race — while production leaves the override unset and uses `defaultProbeExec()`. Deliberately a
// process-scoped seam (not urban worker DI, which `bootTestApp` does not expose per-worker); the e2e
// sets it before creating instances and clears it in teardown so it can never leak into production.
let probeExecOverride: ProbeExec | undefined;

/** Test-only seam: inject a deterministic {@link ProbeExec} for e2es driven by the virtual clock, or
 *  pass `undefined` to restore the production {@link defaultProbeExec}. Never called in production.
 *  Returns the PREVIOUS override so a caller can narrowly scope its change with `try/finally`
 *  (restore the prior value rather than assuming production), keeping the seam safe even if the set
 *  and clear are not lexically paired. */
export function __setProbeExecForTest(exec: ProbeExec | undefined): ProbeExec | undefined {
  const previous = probeExecOverride;
  probeExecOverride = exec;
  return previous;
}

function resolveProbeExec(): ProbeExec {
  return probeExecOverride ?? withDependencyStates(defaultProbeExec(), sharedDependencyStates());
}

/** The executor for a one-shot proof-of-readiness attempt (the steward's auto-acknowledge): it never
 *  consults the shared dependency cache, whose `closed` entries never expire — a closure cached by
 *  another probe must not prove an issue that has since REOPENED is done (review r4991061591). Without
 *  `readDependencyState` the executor reads each dependency fresh from GitHub. */
export function proofProbeExec(override: ProbeExec | undefined = probeExecOverride, base: () => ProbeExec = defaultProbeExec): ProbeExec {
  return override ?? base();
}

/** Run ONE attempt of a raw (job-variable shaped) probe exactly as this worker would, for a caller
 *  outside the probe loop — the steward's readiness auto-acknowledge (issue #1637). A skipped producer
 *  counts as ready; an unresolved target as not ready. */
export async function probeRawOnce(rawProbe: unknown, data: Parameters<typeof getLineage>[0]): Promise<ProbeResult> {
  const skipped = skippedTargetDetail(rawProbe);
  if (skipped !== null) return { ready: true, detail: skipped };
  const unresolved = unresolvedTargetDetail(rawProbe);
  if (unresolved !== null) return { ready: false, detail: unresolved };
  return probeOnce(parseProbe(rawProbe), withLineage(proofProbeExec(), data), process.env);
}

/** Give the executor the batched `blockedOn` dependency read (issue #1509). An executor that already
 * supplies one (a test seam) keeps it. */
export function withDependencyStates(exec: ProbeExec, batcher: DependencyStateBatcher): ProbeExec {
  if (exec.readDependencyState) return exec;
  return { ...exec, readDependencyState: (repo, number) => batcher.lookup({ repo, number }) };
}

/** Give the executor an in-process lineage read over the app's own data (issue #1141), so an `epic`
 * probe never self-calls the app over HTTP (where a gateway in front of NANO_WORKFORCE_BASE_URL
 * answered 401). An executor that already supplies one (a test seam) keeps it. */
export function withLineage(
  exec: ProbeExec,
  data: Parameters<typeof getLineage>[0],
  read: typeof getLineage = getLineage,
): ProbeExec {
  if (exec.readLineage) return exec;
  return {
    httpGet: (url, headers) => exec.httpGet(url, headers),
    run: (command, env) => exec.run(command, env),
    ...(exec.readDependencyState ? { readDependencyState: exec.readDependencyState } : {}),
    readLineage: async (root) => {
      const thread = await read(data, root);
      return listEnvelope(thread ? [thread] : []);
    },
  };
}

/** The raw probe descriptor's `poll.backoff` policy, read WITHOUT `parseProbe` — an unresolved
 *  target cannot be parsed, yet its cadence must still honour a `fixed` policy (PR #1811 review). */
export function rawBackoff(rawProbe: unknown): Backoff | undefined {
  if (typeof rawProbe !== "object" || rawProbe === null || !("poll" in rawProbe)) return undefined;
  const poll = rawProbe.poll;
  if (typeof poll !== "object" || poll === null || !("backoff" in poll) || typeof poll.backoff !== "string") return undefined;
  const b = poll.backoff.trim();
  return isBackoff(b) ? b : undefined;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  // Fail closed on an unresolved late-bound target (issue #872): a null/blank target means the
  // upstream emit this gate waits on never resolved — the gate is not satisfiable, so stay parked (and
  // let the gate's bounded timeout escalate) rather than throw in parseProbe or pass a null target
  // through as if ready. (The compiler writes the null provenance; a dotted LITERAL target — e.g. a
  // `check.sh` command — is never unresolved and reaches `parseProbe` verbatim, PR #876 review.)
  // Issue #1028: the target's producer SKIPPED (an agent that found nothing to do and opened no PR), so
  // there is nothing to wait for — satisfy the gate as skipped instead of polling a null target until
  // its timeout escalates a question nobody can usefully answer.
  const skipped = skippedTargetDetail(job.variables.probe);
  if (skipped !== null) {
    app.log.info(`readiness gate satisfied: ${skipped}`);
    // Fail closed on a blank gateKey exactly like the normal path (an incident, never a silent wait).
    const gateKey = readGateKey(job.variables);
    await app.engine.publishMessage({ name: READINESS_READY_MESSAGE, correlationKey: gateKey, variables: { ready: true, detail: skipped, waitSkipped: true } });
    // `waitSkipped` is the TYPED skip signal; `detail` is a diagnostic only and is never read as a value.
    return { ready: true, detail: skipped, observed: "", waitSkipped: true, wakeKey: wakeKeyOfProbe(job.variables.probe) };
  }
  const unresolved = unresolvedTargetDetail(job.variables.probe);
  if (unresolved !== null) {
    // Boundary-only WARN policy (mirrors probeSingleShot, PR #876 review): an unresolved late-bound
    // target stays unresolved for the WHOLE bounded wait, so the engine re-activates this job on every
    // poll tick. Warning on each activation would emit ~120 WARN lines over a 30-minute gate at the
    // 15s default cadence and drown the one that matters. Reserve WARN for the final attempt (the
    // escalation trigger) and log intermediate activations at info — the same boundary-only policy
    // probeSingleShot applies to a not-ready probe.
    const msg = `readiness gate not ready: ${unresolved}`;
    if (job.variables.lastAttempt === true && !acknowledgedVerify(job.variables)) app.log.warn(msg);
    else app.log.info(msg);
    return { ready: false, detail: unresolved, wakeKey: wakeKeyOfProbe(job.variables.probe), probePollEvery: nextPollEvery(job.variables.probePollEvery, rawBackoff(job.variables.probe)) };
  }
  const probe = parseProbe(job.variables.probe);
  const { gateKey } = readGateVars(job.variables);
  const exec = withLineage(resolveProbeExec(), app.data);
  // ONE memoised upstream read per activation (issue #1754): the boundary log level and the emitted
  // `upstreamState` derive from the same FRESH observation, never the acknowledged snapshot alone.
  let upstreamRead: Promise<UpstreamState> | null = null;
  const readUpstream = (): Promise<UpstreamState> => {
    upstreamRead ??= capabilityUpstreamState(probe, exec, process.env);
    return upstreamRead;
  };
  const result = await probeSingleShot({
    probe,
    exec,
    env: process.env,
    lastAttempt: job.variables.lastAttempt === true,
    verifyAtBound: async () =>
      acknowledgedVerify(job.variables, watchesUpstream(false, job.variables) ? await readUpstream() : ""),
    fallback: makeCapabilityFallback(probe, exec, process.env),
    publish: async (detail, bind) => {
      await app.engine.publishMessage({
        name: READINESS_READY_MESSAGE,
        correlationKey: gateKey,
        variables: { ready: true, detail, ...safeBind(bind) },
      });
    },
    log: (msg) => app.log.info(msg),
    warn: (msg) => app.log.warn(msg),
  });
  const upstreamState = watchesUpstream(result.ready, job.variables)
    ? await readUpstream()
    : "";
  const vars = probeResultVars({ ...result, upstreamState });
  // Issue #1808: the loop's event-based gateway subscribes on this key, so a merge the app observes
  // wakes it at once (the backed-off timer is the backstop).
  const wakeKey = wakeKeyOfProbe(job.variables.probe);
  // A probe NEVER publishes a wake itself (PR #1867 review): `ready: true` does not always end a wait
  // (wait-probe.bpmn keeps polling while a required fact is missing), so two such waits on one
  // dependency would wake each other in a timer-free loop. Only the app's observed merge
  // (`pr.mark-merged` → wakeOnMerge) publishes; the shared probe result is the batched read's cache.
  // Issue #1808: a not-ready poll backs off the loop's engine cadence (the wait-poll timer reads
  // `=probePollEvery`), so a run blocked for days stops re-probing every 15s. A ready poll ends the
  // loop and leaves the cadence alone.
  return vars.ready ? { ...vars, wakeKey } : { ...vars, wakeKey, probePollEvery: nextPollEvery(job.variables.probePollEvery, probe.poll?.backoff) };
};

/** Issue #1376: does this not-ready probe read its upstream issue/PR state? An ACKNOWLEDGED preflight
 * watches every poll for a closure without a matching release; the LAST attempt at the bound (the probe
 * that escalates) also reads it, so the escalation task captures a FRESH baseline the acknowledgement
 * compares against — never a stale `false` from a poll that skipped the read. Otherwise the extra read
 * is never paid. */
/**
 * The verify-at-bound marker only silences the escalation WARN when the gate is ACTUALLY acknowledged:
 * the same task also runs at the initial, unacknowledged timeout, where a real escalation follows.
 * Fail closed — a stray marker without `readinessResolution = "acknowledge"` still WARNs.
 */
export function acknowledgedVerify(
  vars: { verifyAtBound?: unknown; readinessResolution?: unknown; upstreamClosedAtAck?: unknown },
  freshUpstreamState: UpstreamState = "",
): boolean {
  if (vars.verifyAtBound !== true || vars.readinessResolution !== "acknowledge") return false;
  // Issue #1754: the marker was computed from the acknowledged snapshot. A FRESH read showing the
  // upstream closed when it was open at the ack is exactly the feature.bpmn re-escalation condition
  // (`upstreamClosed = true and upstreamClosedAtAck = false`), so this boundary escalates → WARN.
  return !(freshUpstreamState === "closed" && vars.upstreamClosedAtAck === false);
}

export function watchesUpstream(ready: boolean, vars: { readinessResolution?: unknown; lastAttempt?: unknown }): boolean {
  return !ready && (vars.readinessResolution === "acknowledge" || vars.lastAttempt === true);
}

/**
 * The job-completion variables for one probe poll. `observed` is ALWAYS emitted
 * ("" when this poll produced none — the envelope types it a string): the probe loop reuses one scope across
 * polls, so omitting it would leave the previous poll's observation beside this
 * poll's `ready`/`detail` in `lastProbe` (#1055).
 */
export function probeResultVars(result: {
  ready: boolean;
  detail: string;
  observed?: string;
  bind?: Record<string, string>;
  upstreamState?: UpstreamState;
}): { ready: boolean; detail: string; observed: string; upstreamState: UpstreamState } & Record<string, string | boolean> {
  return {
    ready: result.ready,
    detail: result.detail,
    observed: result.observed ?? "",
    upstreamState: result.upstreamState ?? "",
    ...safeBind(result.bind),
  };
}

export default retryingGithubWorker(handler);
