// Behavioural coverage for the sub-process merge-loop (issue #466).
//
// The merge-loop was refactored from a flat state machine into sub-processes
// (`SP_cifix`, `SP_rebase`) whose outcomes are propagated to the top level via
// end-event `ciOutcome`/`rebaseOutcome` output mappings and re-discriminated by
// `gw-ci-outcome`/`gw-rebase-outcome`. The previous merge guards were *structural
// text assertions* over the flat topology; they broke by construction under any
// re-shaping and re-encoded the model's shape rather than its behaviour.
//
// Per direction (issue #466) these are replaced with **behavioural** tests that
// deploy the committed model into the real WASM engine (`@nanobpm/urban-testkit`)
// and drive tokens through it, asserting the observable invariant — activated
// jobs, taken outcomes, terminal state, escalations, budget counters — so they
// protect what the loop *does*, not how it is drawn. The invariants preserved
// here are exactly those the retired guards protected:
//   - mergeRetryArm (#334): transient-retry arm re-arms within budget, escalates
//     when exhausted, advances the attempt counter only on a retry, no agent.
//   - mergeCiReattempt (#134): fix-ci `reattempt`/no-verdict re-arms (never pages
//     a human); blocked reconciles once from ground truth before escalating.
//   - mergeRebaseArm: conflict → bounded rebase agent → re-arm / escalate /
//     reconcile / wait-on-PR.
//   - mergeEscalationQuestion (#329/#454): the four blocked/SLA triggers and the
//     draft verdict each produce a distinct, human-actionable question; a
//     persist-escalation `escalated:false` re-enters the poller instead of
//     parking a dead user task.
//   - mergeEscalationUserTask (#256): escalation parks on the native
//     `wait-merge-answer` user task and the answer reconciles then re-arms.
// Plus the terminate semantics the refactor had to preserve: `MergeAbandoned`
// terminates the whole instance (it stays at the root, not inside a sub-process).
//
// Shared harness for the merge-loop behaviour tests, split across app/mergeLoopBehaviour*.test.ts so
// no single file nears the per-file test timeout (issue #2107).
import { afterEach } from "node:test";
import type { PrState } from "../app/github.ts";
import { DEFAULT_MERGE_PROTOCOL } from "../app/mergeProtocol.ts";
import { makeHandler as makeStallProbe } from "../workers/merge-stall-probe/worker.ts";
import { assert } from "#test-assert";
import { readFileSync } from "node:fs";
import {
  createWasmEngineClient,
  type WasmEngineClient,
} from "@nanobpm/urban-testkit";

export const MODEL = readFileSync("resources/processes/merge-loop.bpmn", "utf8");

// Issue #1161: the fix-ci / rebase agent SLA is activation-anchored — a serial PT5M timer drives the
// `pr.agent-sla-check` verdict (the real worker's ledger arithmetic is covered in
// app/deliveryNodeSla.test.ts and e2e/agent-sla-boundary.e2e.ts). Here the model is driven by the check's verdict.
export const SLA_CHECK_MS = 5 * 60 * 1000;
export const LANDED_WAIT_MS = 30 * 60 * 1000; // matches the PT30M landedWaitTimeout we start instances with
export const MERGEABLE_WAIT_MS = 30 * 60 * 1000; // matches the PT30M mergeableWaitTimeout we start instances with
export const MERGEABLE_REPOLL_MS = 2 * 60 * 1000;
export const REVIEW_REQUEST_WAIT_MS = 10 * 60 * 1000; // matches the PT10M reviewRequestWait we start instances with // matches the PT2M mergeableRepollInterval we start instances with

export type Output = Record<string, unknown>;
export type Responder = Output | Output[] | ((job: { variables: Record<string, unknown> }) => Output);

export const ALL_JOB_TYPES = [
  "pr.arm-merge",
  "pr.merge",
  "pr.merge-stall-probe",
  "pr.landed-probe",
  "pr.mark-merged",
  "senior:fix-ci",
  "senior:rebase",
  "pr.persist-escalation",
  "pr.answer-escalation",
  "pr.record-dependency",
  "pr.deps-timeout",
  "pr.deps-check",
  "pr.request-review",
  "pr.reconverge",
  "pr.rebase-failure",
  "pr.agent-sla-check",
  "pr.liveness-check",
] as const;

export const DEFAULT_RESPONSES: Record<string, Responder> = {
  "pr.arm-merge": {},
  "pr.mark-merged": {},
  "pr.record-dependency": {},
  "pr.deps-timeout": { depsTimeoutVerdict: "escalate" },
  // Most tests drive the dependency wait explicitly (`deps-cleared`), so default to a pending dependency.
  "pr.deps-check": { depsPending: true, depsBlockedOn: "acme/app#99" },
  "pr.answer-escalation": {},
  "pr.persist-escalation": { escalated: true },
  "pr.landed-probe": { landedVerdict: "waiting" },
  "pr.request-review": { reviewRequest: "requested" },
  "pr.reconverge": {},
  // Issue #1700: by default the classifier escalates with no question of its own, so the merge
  // escalation keeps its generic wording; the #1700 tests below drive the real handler.
  "pr.rebase-failure": { rebaseFailureAction: "escalate", rebaseFailureQuestion: null },
  // The work-SLA check reports "within budget" unless a test says otherwise.
  "pr.agent-sla-check": { agentSlaExpired: false, agentSlaReason: "" },
  "pr.liveness-check": { prGone: "" },
};

/** A `pr.agent-sla-check` responder that reports the work SLA expired for `jobType` only, recording each check it saw. */
export function slaExpiredFor(jobType: string, seen: Record<string, unknown>[] = []): Responder {
  return (job) => {
    seen.push(job.variables);
    return { agentSlaExpired: job.variables.jobType === jobType, agentSlaReason: "" };
  };
}

// Every FEEL expression in the model references these; start them defined (null,
// or a typed zero where the model compares/arithmetics the value, e.g.
// `failingChecks > 0`) so a missing-variable access can never raise a spurious
// incident in a test.
export const DEFAULT_VARS: Record<string, unknown> = {
  prKey: "pr-1",
  repo: "acme/app",
  prNumber: 1,
  prUrl: "https://example.test/pr/1",
  ciFixMax: 3,
  rebaseMax: 3,
  mergeRetryMax: 3,
  ciFixRound: 0,
  rebaseRound: 0,
  mergeRetryRound: 0,
  agentSlaTimeout: "PT30M",
  landedWaitTimeout: "PT30M",
  mergeableWaitTimeout: "PT30M",
  mergeableRepollInterval: "PT2M",
  mergeStallRounds: 0,
  mergeStallMax: 3,
  checksPendingTimeout: "PT90M",
  stallHead: null,
  checksPendingSince: null,
  stallRoundsNext: null,
  pendingHold: null,
  pendingTimedOut: null,
  pendingChecksList: null,
  pendingMinutes: null,
  reviewRequestRound: 0,
  reviewRequestMax: 3,
  reviewRequestWait: "PT10M",
  reviewRequest: null,
  reviewHead: null,
  abandonBrief: "\n\n---\nAbort if cancelled: curl …",
  failingChecksList: null,
  status: null,
  mergeState: null,
  mergeStatus: null,
  ciBlockedReconciled: null,
  failingChecks: 0,
  reviewThreads: null,
  pendingChecks: null,
  round: 2,
  abandonUrl: "http://host/app/api/hooks/abandon?token=tok-seeded",
};

/**
 * Deploy the committed merge-loop and start one instance, wired to a per-job-type
 * responder. A responder may be a fixed output, a queue consumed per activation,
 * or a function of the job. A job type mapped to `null` registers **no** worker,
 * so its token parks on the task — used to let an agent SLA boundary fire.
 */
export async function startMergeLoop(opts: {
  responses?: Record<string, Responder | null>;
  vars?: Record<string, unknown>;
} = {}): Promise<WasmEngineClient> {
  const engine = await createWasmEngineClient();
  await engine.deployResources([{ name: "merge-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const responses: Record<string, Responder | null> = { ...DEFAULT_RESPONSES, ...(opts.responses ?? {}) };
  for (const jobType of ALL_JOB_TYPES) {
    const responder = jobType in responses ? responses[jobType] : undefined;
    if (responder === null) continue; // park the token (e.g. to let the SLA timer fire)
    const queue = Array.isArray(responder) ? [...responder] : null;
    await engine.registerWorker(jobType, (job) => {
      // The escalation `question`/`status` are job-LOCAL input mappings on
      // `merge-esc-*` (fed to `pr.persist-escalation`), so they never surface as
      // instance variables — capture them off the job the worker sees instead.
      if (jobType === "pr.persist-escalation") {
        lastEscalationByEngine.set(engine, (job as { variables?: Record<string, unknown> }).variables ?? {});
      }
      if (queue) return queue.length > 1 ? queue.shift()! : queue[0] ?? {};
      if (typeof responder === "function") return responder(job as { variables: Record<string, unknown> });
      return (responder as Output | undefined) ?? {};
    });
  }
  await engine.createInstance({
    processDefinitionId: "merge-loop",
    awaitCompletion: false,
    variables: { ...DEFAULT_VARS, ...(opts.vars ?? {}) },
  });
  return engine;
}

// Positive checks use the engine-testkit `assertThat*` DSL below. The DSL has no
// *negative* element matcher ("element X did NOT complete") and no *substring*
// variable matcher (`hasVariable` is deep-equal), so the two readers below cover
// exactly those gaps. They read via the **same canonical snapshot accessors the
// DSL uses internally** (`instance.js`): completions from the snapshot-global
// `elementStats` (`{ elementId, completed }`) and live vars from
// `instances[].variables`. Sound because every test runs one isolated instance
// per engine — the single-instance precondition the DSL's own aggregate read
// relies on.

/** Element ids completed by the single instance — mirrors the DSL's `completedElementIds`. */
export function completedElementIds(engine: WasmEngineClient): Set<string> {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return new Set((snap.elementStats ?? []).filter((s) => s.completed > 0).map((s) => s.elementId));
}

/** The single instance's live variables — mirrors the DSL's `variablesOf`. */
export function instanceVars(engine: WasmEngineClient): Record<string, unknown> {
  const snap = engine.snapshot() as { instances?: { variables?: Record<string, unknown> }[] };
  return snap.instances?.[0]?.variables ?? {};
}

/**
 * The variables the `pr.persist-escalation` worker was last activated with, captured
 * in `startMergeLoop`. The escalation `question`/`status` are job-local `zeebe:input`
 * mappings on `merge-esc-*`, so they are only observable on the persist-escalation job
 * — not as instance variables — this is the canonical read for the escalation payload.
 */
export const lastEscalationByEngine = new WeakMap<WasmEngineClient, Record<string, unknown>>();
export function escalation(engine: WasmEngineClient): Record<string, unknown> {
  return lastEscalationByEngine.get(engine) ?? {};
}

export const engines: WasmEngineClient[] = [];

/**
 * urban-testkit's `assertThat*` DSL reads through a booted-app port: instance
 * matchers use `app.snapshot()`, user-task matchers use
 * `app.engine.{search,open}UserTasks`. These tests drive the WASM engine
 * directly (no full app boot), so expose the client as its own read-model app:
 * `snapshot()` is native, and `.engine` self-references so the task reads land
 * on the same client.
 */
export function asReadModelApp(engine: WasmEngineClient): WasmEngineClient {
  (engine as unknown as { engine: WasmEngineClient }).engine = engine;
  return engine;
}

export async function boot(opts?: Parameters<typeof startMergeLoop>[0]): Promise<WasmEngineClient> {
  const engine = asReadModelApp(await startMergeLoop(opts));
  engines.push(engine);
  return engine;
}

/** The key of the single open `wait-merge-answer` task, via the typed read model. */
export async function mergeAnswerTaskKey(engine: WasmEngineClient): Promise<string> {
  const tasks = await engine.searchUserTasks({});
  const row = tasks.find((t) => t.elementId === "wait-merge-answer");
  assert(row, "expected an open wait-merge-answer user task");
  return row.userTaskKey;
}
// Close each test's engines as it ends: ~170 engines held open until the end of the file slow every later test.
afterEach(async () => {
  await Promise.all(engines.splice(0).map((e) => e.close()));
});

// ---------------------------------------------------------------------------

export function realProbe(clock: { ms: number }, read: () => PrState): Responder {
  const handler = makeStallProbe({
    readState: () => Promise.resolve(read()),
    readProtocol: () => Promise.resolve(DEFAULT_MERGE_PROTOCOL), // null would mean unreadable
    isUpdatePending: () => false,
    recordConflict: () => {},
    now: () => clock.ms,
  });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles for the handler
  return (job) => handler(job as any, { log: { info() {}, warn() {}, error() {}, debug() {} }, data: { table: () => ({ find: async () => [] }) } } as any) as unknown as Output;
}

export async function stepMinutes(engine: WasmEngineClient, clock: { ms: number }, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    clock.ms += 60_000;
    await engine.advanceTime(60_000);
  }
}

export function pendingState(head: string, pending: string[]): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: pending.length > 0 ? "BLOCKED" : "CLEAN",
    failingChecks: 0,
    failingCheckNames: [],
    presentCheckNames: ["build", "e2e"],
    pendingCheckNames: pending,
    checkGateConclusions: {},
    totalChecks: 2,
    isDraft: false,
    headRefOid: head,
    mergeQueueEntry: null,
    unresolvedThreads: 0,
  };
}

export async function driveToAttempt(engine: WasmEngineClient): Promise<void> {
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
}

export async function driveToCiFix(engine: WasmEngineClient): Promise<void> {
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
  });
}

export async function driveToRebase(engine: WasmEngineClient): Promise<void> {
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
}
