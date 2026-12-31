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
import { afterEach, test } from "node:test";
import type { PrState } from "./github.ts";
import { DEFAULT_MERGE_PROTOCOL } from "./mergeProtocol.ts";
import { makeHandler as makeStallProbe } from "../workers/merge-stall-probe/worker.ts";
import { makeHandler as makeRebaseFailure } from "../workers/rebase-failure/worker.ts";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { readFileSync } from "node:fs";
import { inboxContext, prefilledKeys } from "../test/inboxContext.ts";
import {
  assertThatInstance,
  assertThatUserTask,
  byProcessId,
  createWasmEngineClient,
  type WasmEngineClient,
} from "@nanobpm/urban-testkit";

const MODEL = readFileSync("resources/processes/merge-loop.bpmn", "utf8");

// Issue #1161: the fix-ci / rebase agent SLA is activation-anchored — a serial PT5M timer drives the
// `pr.agent-sla-check` verdict (the real worker's ledger arithmetic is covered in
// app/deliveryNodeSla.test.ts and e2e/agent-sla-boundary.e2e.ts). Here the model is driven by the check's verdict.
const SLA_CHECK_MS = 5 * 60 * 1000;
const LANDED_WAIT_MS = 30 * 60 * 1000; // matches the PT30M landedWaitTimeout we start instances with
const MERGEABLE_WAIT_MS = 30 * 60 * 1000; // matches the PT30M mergeableWaitTimeout we start instances with
const MERGEABLE_REPOLL_MS = 2 * 60 * 1000;
const REVIEW_REQUEST_WAIT_MS = 10 * 60 * 1000; // matches the PT10M reviewRequestWait we start instances with // matches the PT2M mergeableRepollInterval we start instances with

type Output = Record<string, unknown>;
type Responder = Output | Output[] | ((job: { variables: Record<string, unknown> }) => Output);

const ALL_JOB_TYPES = [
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

const DEFAULT_RESPONSES: Record<string, Responder> = {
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
function slaExpiredFor(jobType: string, seen: Record<string, unknown>[] = []): Responder {
  return (job) => {
    seen.push(job.variables);
    return { agentSlaExpired: job.variables.jobType === jobType, agentSlaReason: "" };
  };
}

// Every FEEL expression in the model references these; start them defined (null,
// or a typed zero where the model compares/arithmetics the value, e.g.
// `failingChecks > 0`) so a missing-variable access can never raise a spurious
// incident in a test.
const DEFAULT_VARS: Record<string, unknown> = {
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
async function startMergeLoop(opts: {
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
function completedElementIds(engine: WasmEngineClient): Set<string> {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return new Set((snap.elementStats ?? []).filter((s) => s.completed > 0).map((s) => s.elementId));
}

/** The single instance's live variables — mirrors the DSL's `variablesOf`. */
function instanceVars(engine: WasmEngineClient): Record<string, unknown> {
  const snap = engine.snapshot() as { instances?: { variables?: Record<string, unknown> }[] };
  return snap.instances?.[0]?.variables ?? {};
}

/**
 * The variables the `pr.persist-escalation` worker was last activated with, captured
 * in `startMergeLoop`. The escalation `question`/`status` are job-local `zeebe:input`
 * mappings on `merge-esc-*`, so they are only observable on the persist-escalation job
 * — not as instance variables — this is the canonical read for the escalation payload.
 */
const lastEscalationByEngine = new WeakMap<WasmEngineClient, Record<string, unknown>>();
function escalation(engine: WasmEngineClient): Record<string, unknown> {
  return lastEscalationByEngine.get(engine) ?? {};
}

const engines: WasmEngineClient[] = [];

/**
 * urban-testkit's `assertThat*` DSL reads through a booted-app port: instance
 * matchers use `app.snapshot()`, user-task matchers use
 * `app.engine.{search,open}UserTasks`. These tests drive the WASM engine
 * directly (no full app boot), so expose the client as its own read-model app:
 * `snapshot()` is native, and `.engine` self-references so the task reads land
 * on the same client.
 */
function asReadModelApp(engine: WasmEngineClient): WasmEngineClient {
  (engine as unknown as { engine: WasmEngineClient }).engine = engine;
  return engine;
}

async function boot(opts?: Parameters<typeof startMergeLoop>[0]): Promise<WasmEngineClient> {
  const engine = asReadModelApp(await startMergeLoop(opts));
  engines.push(engine);
  return engine;
}

/** The key of the single open `wait-merge-answer` task, via the typed read model. */
async function mergeAnswerTaskKey(engine: WasmEngineClient): Promise<string> {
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
// Happy paths
// ---------------------------------------------------------------------------

test("a ready PR merges and the instance completes via mark-merged", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "merged" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("mark-merged");
});

test("a queued merge parks on the event gateway; the landed message marks it merged", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("eg-landed");
  await engine.publishMessage({ name: "merge-landed", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
});

test("a queued merge that never lands escalates when the landing timeout fires (#556)", async () => {
  // The Mergify wedge: `attempt-merge` classifies the merge `queued` on an ambiguous signal, but the
  // repo never actually enqueued the PR, so `merge-landed` can never be published. Without the timer
  // arm the token would park at `wait-landed` forever (ACTIVE, no incident). The timer bounds it.
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("eg-landed");
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-landed");
  assert(!completedElementIds(engine).has("mark-merged"), "a never-landed queued merge must not mark-merged");
  assertStringIncludes(String(escalation(engine).question ?? ""), "did not land within the merge-queue landing timeout", "the escalation must name the landing-timeout trigger");
});

test("a landing timeout firing on a PR that already MERGED completes merged with no escalation (#933)", async () => {
  // The queue landed the PR, but the timer won the `eg-landed` race before the poller published
  // `merge-landed`. The timeout arm must re-read ground truth and finalize — never escalate a landed PR.
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "queued" }, "pr.landed-probe": { landedVerdict: "landed" } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("landed-probe", "mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a landed PR must never be escalated");
});

test("a landing timeout on a PR evicted from the queue re-arms the merge poller (#933)", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "queued" }, "pr.landed-probe": { landedVerdict: "evicted" } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "an evicted PR re-arms rather than escalating");
});

test("a landing timeout on a PR Mergify still reports QUEUED keeps waiting instead of escalating (#1216)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": { landedVerdict: "queued", landedDetail: "Entered the queue" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("eg-landed");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a still-queued PR must not escalate");
  await engine.publishMessage({ name: "merge-landed", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
});

test("a landing timeout on a PR that LEFT the Mergify queue escalates quoting Mergify's reason (#1216)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": { landedVerdict: "waiting", landedDetail: "Mergify: Left the queue · `formal (tlc)` failed" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(String(escalation(engine).question ?? ""), "Left the queue · `formal (tlc)` failed");
});

test("the landing escalation suggests the PR was never enqueued only when nothing shows it in a queue (#2097)", async () => {
  for (const [landedQueueSeen, suggested] of [[true, false], [false, true], [undefined, true]] as const) {
    const engine = await boot({
      responses: {
        "pr.merge": { mergeStatus: "queued" },
        "pr.landed-probe": { landedVerdict: "waiting", landedDetail: "Mergify said X", ...(landedQueueSeen === undefined ? {} : { landedQueueSeen }) },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
    await engine.advanceTime(LANDED_WAIT_MS + 1);
    const question = String(escalation(engine).question ?? "");
    assertStringIncludes(question, "Mergify said X. ");
    assertStringIncludes(question, "Check its current merge-queue status first");
    assert(question.includes("may not have actually enqueued it") === suggested, `landedQueueSeen=${landedQueueSeen}: ${question}`);
  }
});

test("#1230: a slow merge queue (> 30 min, several landing timeouts) stays queued until it lands — no escalation, no orphan", async () => {
  // Mergify can take well over 30 min. Each timeout re-reads ground truth; while the PR is still
  // queued the wait is re-armed, and when it finally lands the loop completes via mark-merged.
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": [
        { landedVerdict: "queued", landedDetail: "Entered the queue" },
        { landedVerdict: "queued", landedDetail: "Entered the queue" },
        { landedVerdict: "landed", landedDetail: "landed" },
      ],
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  for (let i = 0; i < 2; i++) {
    await engine.advanceTime(LANDED_WAIT_MS + 1);
    assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("eg-landed");
    assert(!completedElementIds(engine).has("mark-merged"), "a still-queued PR must not be marked merged");
  }
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a slow-but-landing queue must never escalate");
});

test("#1230: a PR dequeued while its merge is being confirmed re-arms the merge poller — never marked merged", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("eg-landed");
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("mark-merged"), "a dequeued PR must not be marked merged");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a dequeued PR re-arms rather than escalating");
});

test("#1230: a landing timeout escalates exactly ONCE, naming the PR URL", async () => {
  let escalations = 0;
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.persist-escalation": () => {
        escalations++;
        return { escalated: true };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  // Time passing while the human has not answered must not re-escalate.
  await engine.advanceTime(4 * LANDED_WAIT_MS);
  assertEquals(escalations, 1, "the landing timeout must escalate exactly once");
  assertStringIncludes(String(escalation(engine).question ?? ""), DEFAULT_VARS.prUrl as string, "the escalation must carry the PR URL");
});

test("answering the landing-timeout escalation re-arms the merge poller (#556)", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "queued it manually, retry" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
});

// ---------------------------------------------------------------------------
// Mergeable-wait bounded-wait backstop (#636) — a stalled poller must never
// wedge the instance at `waiting_merge` forever. The `gw-merge-wait` event-based
// gateway races the poller's `merge-ready` message against a `mergeableWaitTimeout`
// timer; on timeout `merge-stall-probe` re-derives mergeability and the existing
// `gw-mergeable` routes to the correct arm — or, once `mergeStallMax` is exhausted,
// to human escalation.
// ---------------------------------------------------------------------------

test("wait-mergeable races merge-ready against a timer (no bare catch) (#636)", async () => {
  // After the poller arms the merge, the token forks the event-based gateway: it parks at BOTH the
  // `merge-ready` catch and the timeout timer. Before the fix, `wait-mergeable` was a bare catch —
  // no timer sibling — so a dead poller wedged it forever.
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait");
});

test("a dead poller's PR is probed on timeout and advances to merge — never wedges (#636)", async () => {
  // No `merge-ready` is EVER published (the poller is dead). RED (before the fix): the instance sits
  // at `wait-mergeable` forever. GREEN: the timer fires, `merge-stall-probe` re-derives `ready`, and
  // the existing `ready` arm merges the PR.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("merge-stall-probe", "attempt-merge", "mark-merged");
});

test("a CONFLICTING PR whose poller never signalled reaches the rebase arm via the timeout path (#636)", async () => {
  // The incident that motivated #636: a `CONFLICTING`/`DIRTY` PR (base advanced under it) parked at
  // `waiting_merge` because the poller never signalled — the auto-rebase arm was never reached. The
  // timer path re-derives `conflict` and routes it to the bounded rebase agent.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-stall-probe", "rebase") // reached the rebase arm via the timeout path
    .hasVariable("rebaseRound", 1);
});

test("a rebase agent echoing engine-owned timeout state cannot clobber it (#887)", async () => {
  // Same guard class as fix-ci: the rebase agent must not reshape the seeded timers that later loop
  // passes re-arm, nor forge `ciBlockedReconciled`. Drive to the rebase arm via the timeout path with
  // the agent echoing a forged marker and tiny timeouts; the restore must pin the timers.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": {
        status: "rebased",
        ciBlockedReconciled: true,
        agentSlaTimeout: "PT1S",
        landedWaitTimeout: "PT1S",
        mergeableWaitTimeout: "PT1S",
        mergeableRepollInterval: "PT1S",
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("agentSlaTimeout", "PT30M")
    .hasVariable("landedWaitTimeout", "PT30M")
    .hasVariable("mergeableWaitTimeout", "PT30M")
    .hasVariable("mergeableRepollInterval", "PT2M");
  // The forged lifecycle marker was pinned out too (the rebase path never reconciles).
  assert(instanceVars(engine).ciBlockedReconciled !== true, "a rebase agent must not forge ciBlockedReconciled:true");
});

test("a rebase agent echoing round/abandonUrl cannot corrupt the converged round or the abandon token (#887)", async () => {
  // Same guard class as fix-ci: `round`/`abandonUrl` are seeded once and consumed by `pr.merge`
  // after a successful rebase re-arms the poller. The restore must pin both against an agent echo.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased", round: 99, abandonUrl: "http://evil.test/abandon?token=forged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("round", 2)
    .hasVariable("abandonUrl", "http://host/app/api/hooks/abandon?token=tok-seeded");
});

test("a rebase agent echoing abandonBrief cannot corrupt the seeded abort brief (#887 round 5)", async () => {
  // `abandonBrief` feeds the fix-ci/rebase `appendPrompt` input on the NEXT re-arm; a non-string
  // echo would make that later prompt mapping carry a non-string brief. The restore must pin it.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased", abandonBrief: 42 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("abandonBrief", "\n\n---\nAbort if cancelled: curl …");
});

test("a fix-ci agent echoing abandonBrief cannot corrupt the seeded abort brief (#887 round 5)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": { status: "fixed", abandonBrief: 42 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("merge-stall-probe", "fix-ci")
    .hasVariable("abandonBrief", "\n\n---\nAbort if cancelled: curl …");
});

test("a fix-ci agent echoing review-request state cannot clobber the seeded budget or timer (#941 round 4)", async () => {
  // Same guard class as the #887 echoes: `reviewRequestRound`/`reviewRequestMax` bound the
  // head-current review re-request loop (`reviewRequestRound < reviewRequestMax` gates a retry) and
  // `reviewRequestWait` arms its timer. An agent completion echoing `reviewRequestMax: 0` would send
  // the FIRST missing-review verdict straight to a human escalation, and a clobbered
  // `reviewRequestWait` would reshape the wait. No agent output may write any of the four.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": {
        status: "fixed",
        reviewRequestRound: 99,
        reviewRequestMax: 0,
        reviewRequestWait: "PT1S",
        reviewRequest: "unavailable",
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("merge-stall-probe", "fix-ci")
    .hasVariable("reviewRequestRound", 0)
    .hasVariable("reviewRequestMax", 3)
    .hasVariable("reviewRequestWait", "PT10M");
  assert(instanceVars(engine).reviewRequest !== "unavailable", "a fix-ci agent must not forge reviewRequest:unavailable");
});

test("a rebase agent echoing review-request state cannot clobber the seeded budget or timer (#941 round 4)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": {
        status: "rebased",
        reviewRequestRound: 99,
        reviewRequestMax: 0,
        reviewRequestWait: "PT1S",
        reviewRequest: "unavailable",
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("reviewRequestRound", 0)
    .hasVariable("reviewRequestMax", 3)
    .hasVariable("reviewRequestWait", "PT10M");
  assert(instanceVars(engine).reviewRequest !== "unavailable", "a rebase agent must not forge reviewRequest:unavailable");
});

test("a blocked PR probed on timeout reaches the CI-fix arm via the timeout path (#636)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": { status: "fixed" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-stall-probe", "fix-ci")
    .hasVariable("ciFixRound", 1);
});

test("the probe advances mergeStallRounds and re-arms within budget (#636)", async () => {
  // A re-derived `conflict` re-arms after the rebase; the stall counter advanced so a still-dead
  // poller cannot loop the probe forever — it is bounded by mergeStallMax.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeStallRounds", 1);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a within-budget stall must NOT escalate");
});

test("the stall-round cap escalates to a human instead of looping forever (#636)", async () => {
  // `mergeStallMax: 0` — escalate on the first stall. The probe runs once, `gw-merge-stall` finds the
  // budget exhausted, and routes to `merge-esc-conflict` → the native `wait-merge-answer` user task
  // rather than re-arming into another timeout round.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  assert(!completedElementIds(engine).has("mark-merged"), "an exhausted stall must not mark-merged");
});

test("an exhausted stall budget re-polls (not escalates) while a behind-base update is pending (#951)", async () => {
  // The probe reports `waiting` + `updatePending: true` (an accepted update-branch still exposes the
  // old head). The remedy's own bounded hold owns liveness, so `gw-merge-stall` must re-poll rather
  // than escalate even with `mergeStallMax` spent.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", updatePending: true, failingChecks: 0, failingChecksList: "" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-mergeable-repoll");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a pending update must not escalate");
});

test("an exhausted stall budget still escalates an ordinary waiting verdict (#951)", async () => {
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", updatePending: false, failingChecks: 0, failingChecksList: "" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
});

test("an exhausted stall budget whose probe re-reads a MERGED PR completes merged — never escalates (#951)", async () => {
  // The probe re-reads PR state and surfaces `ready` for an already-merged PR (a human queued it while
  // the loop waited). Even with the stall budget exhausted, `gw-merge-stall` must route a `ready`
  // re-derivation to `attempt-merge` (whose already-merged short-circuit returns `merged`) rather
  // than opening a "merge-blocked" escalation against a PR that has already landed.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("merge-stall-probe", "attempt-merge", "mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a merged PR must never escalate");
});

// ---------------------------------------------------------------------------
// Async-UNKNOWN "waiting" verdict → bounded re-poll, NOT a human (issue #774)
// ---------------------------------------------------------------------------
// GitHub returns `mergeable=UNKNOWN` transiently while it computes mergeability in the background,
// which `classifyMergeability` maps to `"waiting"`. Before the fix, a `"waiting"` verdict at
// `gw-mergeable` hit the DEFAULT arm and escalated straight to the `wait-merge-answer` human task —
// so a PR whose real state was still settling (e.g. to `"conflict"`, which would auto-fire
// `senior:rebase`) paged a human instead of self-healing. The fix routes `"waiting"` to a bounded
// re-poll (`wait-mergeable-repoll` timer → `merge-stall-probe` → the existing `gw-mergeable` arms),
// bounded by the shared `mergeStallMax` budget, and routes the true DEFAULT to auto-rebase.

test("a 'waiting' (async UNKNOWN) verdict re-polls instead of escalating to a human (#774)", async () => {
  // RED (before the fix): `waiting` → DEFAULT → `merge-esc-conflict` → `wait-merge-answer`. GREEN:
  // `waiting` parks on the re-poll timer; when it fires, `merge-stall-probe` re-derives `ready` and
  // the PR merges — no human ever touched.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "waiting" } });
  // Parks on the bounded re-poll timer — NOT on a human task, NOT escalated.
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-mergeable-repoll");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a waiting verdict must NOT escalate to a human");
  const openTasks = await engine.searchUserTasks({});
  assert(!openTasks.some((t) => t.elementId === "wait-merge-answer"), "a waiting verdict must not park a user task");
  // The timer fires → the probe re-derives ground truth (`ready`) → the PR merges.
  await engine.advanceTime(MERGEABLE_REPOLL_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("wait-mergeable-repoll", "merge-stall-probe", "attempt-merge", "mark-merged");
});

test("a 'waiting' verdict that settles to conflict on re-poll reaches the rebase arm (#774)", async () => {
  // The incident (Magikcraft/nano-bpm#1166): the PR was really CONFLICTING, but GitHub reported
  // UNKNOWN transiently. The re-poll must let it settle to `conflict` → `senior:rebase`, the arm that
  // would have fixed it, rather than paging a human on the transient UNKNOWN.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "waiting" } });
  await engine.advanceTime(MERGEABLE_REPOLL_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("wait-mergeable-repoll", "merge-stall-probe", "rebase")
    .hasVariable("rebaseRound", 1);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "settling to conflict must rebase, not escalate");
});

test("the 'waiting' re-poll is bounded — exhausting mergeStallMax escalates to a human (#774)", async () => {
  // A permanently-UNKNOWN PR cannot re-poll forever: the re-poll shares the `mergeStallMax` budget.
  // `mergeStallMax: 0` — escalate on the first re-poll. The probe runs once, `gw-merge-stall` finds
  // the budget exhausted, and routes to the human `wait-merge-answer` (last resort, not first).
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      // The probe always emits the full tri-state (a failed read reports reviewThreads: -1) — the
      // escalation wording reads it, so the test payload must carry it.
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "waiting" } });
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "must re-poll before ever escalating");
  await engine.advanceTime(MERGEABLE_REPOLL_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("wait-mergeable-repoll", "merge-stall-probe", "merge-esc-conflict");
});

// ---------------------------------------------------------------------------
// #929 — a DIRTY PR whose required checks are ABSENT (GitHub skips pull_request
// workflows on a conflicting head) must route to the rebase arm, never to the
// misleading "all checks green … needs approval" escalation.
// ---------------------------------------------------------------------------

test("a DIRTY PR with absent required checks reaches SP_rebase via the stall probe (#929)", async () => {
  // The incident (nanobpm/nano-bpm#1444): REST reported mergeable=false/dirty and every
  // declared-required check was ABSENT (GitHub skips CI on a conflicting head), yet the loop
  // escalated "needs approval" twice and never dispatched the rebase. With the classifier fix,
  // the stall probe re-derives `conflict` and the token reaches the rebase agent.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  // The poller's pre-fix verdict was `waiting` (absent required checks outranked DIRTY), so the
  // instance is parked on the mergeable wait when the stall timer fires.
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-stall-probe", "rebase") // the rebase agent ran — SP_rebase was reached
    .hasVariable("rebaseRound", 1);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a DIRTY PR must rebase, not escalate 'needs approval'");
  const openTasks = await engine.searchUserTasks({});
  assert(!openTasks.some((t) => t.elementId === "wait-merge-answer"), "no human escalation on the rebase path");
});

test("a stall escalation on a DIRTY PR never claims 'all checks green' — it names the conflict (#929)", async () => {
  // The pre-fix escalation built "all checks green (none failing, none pending)" from
  // `failingChecks = 0 and pendingChecks = 0` — but on a DIRTY head those zeros mean GitHub
  // SKIPPED the required checks, not that they passed. The approval wording must stay gated on a
  // PROBED-and-clear thread count; a DIRTY PR (whose `conflict` verdict is only reachable via the
  // rebase arm) that still lands here keeps the conservative wording instead of the false claim.
  const engine = await boot({
    vars: { mergeStallMax: 0, rebaseMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("all checks green"), "absent/unprobed checks must never read as 'all checks green'");
  assert(!q.includes("required review approval"), "a conflict must never read as a review-approval wait");
  assertStringIncludes(q, "merge conflict", "the conflict escalation must name the conflict");
  // PR #930 review: the verdict alone does not establish that the required checks are ABSENT —
  // a conflicting head can carry successful required checks, and a failed read reports the same
  // zeros — so the escalation may only note that GitHub MAY not have run them, never assert it.
  assert(!q.includes("absent, NOT green"), "the verdict alone never establishes that the required checks are absent");
  assertStringIncludes(q, "may not have run", "the escalation notes the check-skip caveat without asserting it");
});

test("an exhausted-budget merge-group skew escalation quotes the failingChecksList evidence (#1391 review)", async () => {
  const brief = "check-migrations — failed on the merge queue's merge_group commit. Merge or rebase the latest `main`.";
  const engine = await boot({ vars: { ciFixMax: 0 } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "blocked", failingChecks: 1, failingChecksList: brief } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "failing required checks");
  assertStringIncludes(q, brief, "the human must see the merge-group evidence and base-update instructions");
});

test("a conflict-verdict escalation with GREEN required checks still names only the conflict (#930 review)", async () => {
  // The mirror case the review called out: `conflict` with every required check successful. The
  // escalation must not claim the checks are absent or not-green — only the conflict is known.
  const engine = await boot({
    vars: { mergeStallMax: 0, rebaseMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "merge conflict", "the conflict escalation must name the conflict");
  assert(!q.includes("NOT green"), "green required checks must never be described as not-green");
  assert(!q.includes("all checks green"), "the escalation asserts the conflict, not the check state either way");
});

test("a stalled 'waiting' with clear threads and zero checks never asserts the required checks ran (#930 review)", async () => {
  // `waiting` + reviewThreads>0 + failing=0/pending=0 is ambiguous: the required checks may be
  // absent (never ran on a conflicting head) rather than green. The escalation must float both
  // candidates — a conflict whose checks never ran, or a review-approval requirement — and send
  // the human to the PR, never assert "no failing or pending checks" as if the rollup were green.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("all checks green"), "zero counts with clear threads must never claim green checks");
  assert(!q.includes("NO failing or pending checks"), "zero counts do not establish that the required checks ran");
  assert(!q.includes("required review approval is outstanding"), "an ambiguous read must never assert a verified review-approval blocker");
  assertStringIncludes(q, "not verified", "the approval blocker must be floated, not asserted");
  assertStringIncludes(q, "may never have run", "the escalation must allow that the required checks never ran");
});

test("a stalled 'waiting' with unresolved threads reports their count and asks to resolve them (#930 review)", async () => {
  // Absent required checks can yield `waiting` before the thread gate runs; the verified unresolved
  // threads must be surfaced, since resolving a conflict or approving does not clear them.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 2, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "2 unresolved review thread(s)", "the verified thread count must be reported");
  assertStringIncludes(q, "Resolve those conversations", "the operator must be asked to resolve the threads");
  assertStringIncludes(q, "may never have run", "the check state stays unverified");
  assert(!q.includes("all checks green"), "never claim green checks");
});

test("a stall escalation after a FAILED GitHub read says the state could not be read — never a confirmed conflict (#930 review)", async () => {
  // The stall probe's catch maps a failed read to `waiting`, reviewThreads -1, zero checks — the
  // exact payload the pre-fix wording read as a confirmed conflict. The escalation must report an
  // unreadable state and nothing more specific.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "could not be fully read", "a failed read must be named as such");
  assert(!q.includes("CONFLICTING"), "a failed read must never assert a confirmed conflict");
  assert(!q.includes("required review approval"), "a failed read must never assert a review-approval blocker");
});

test("a stall give-up with no remediation attempted never claims a remediation budget was exhausted (#930 review)", async () => {
  for (const mergeState of ["conflict", "blocked"]) {
    const engine = await boot({
      vars: { mergeStallMax: 0 },
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks: mergeState === "blocked" ? 1 : 0, failingChecksList: mergeState === "blocked" ? "ci" : "", reviewThreads: 0, pendingChecks: 0 },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    const q = String(escalation(engine).question ?? "");
    if (q === "") continue; // routed to a remediation agent rather than the direct give-up
    assert(!/budget|exhausted/.test(q), `${mergeState}: the escalation must not claim an exhausted budget: ${q}`);
  }
});

test("answering 'retry' on a DIRTY PR's escalation re-arms the poller, which re-derives conflict and rebases (#929)", async () => {
  // The incident's second half: a human answered "retry" and the loop re-classified the same way
  // and escalated again — the rebase was never reached. Post-fix the retry re-arms the poller; the
  // next verdict for the still-DIRTY PR is `conflict`, which dispatches the rebase agent.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  // The human replies "retry" — the answer reconciles then re-arms the poller.
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // The re-armed poller now classifies the DIRTY PR as `conflict` (absent required checks no
  // longer outrank DIRTY) and the rebase agent is dispatched.
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "rebase")
    .hasVariable("rebaseRound", 1);
});

test("an unclassified verdict routes to auto-rebase (DEFAULT), not to a human (#774)", async () => {
  // The DEFAULT arm is a last-resort self-heal, not a page: an unexpected/garbage `mergeState` routes
  // to the bounded rebase agent (which reconciles from ground truth), never straight to a human.
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "bogus" } });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("rebaseRound", 1);
  const openTasks = await engine.searchUserTasks({});
  assert(!openTasks.some((t) => t.elementId === "wait-merge-answer"), "the default arm must not page a human");
});

// ---------------------------------------------------------------------------
// BLOCKED by unresolved review threads (issue #921)
// ---------------------------------------------------------------------------
// A PR at MERGEABLE/BLOCKED with all checks green and ≥1 unresolved review thread (branch
// protection `required_conversation_resolution`) used to classify as "waiting": the poller never
// published, the mergeable-wait timer fired, the stall probe re-derived the same "waiting", and
// after the stall budget the escalation read "GitHub never settled this PR's mergeability" — when
// GitHub HAD settled. The `review-threads` verdict now routes to a dedicated escalation that names
// the real cause (and parks the shared `wait-merge-answer` task, whose answer re-arms the poller),
// never to the CI-fix or rebase agents.

test("a 'review-threads' verdict escalates naming the unresolved threads — never 'never settled', never an agent (#921)", async () => {
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "review-threads", reviewThreads: 2, failingChecks: 0, failingChecksList: "" },
  });
  // The threads arm parks the shared answer task with the thread-specific question…
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("merge-esc-threads");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "2 unresolved review thread(s)", "the escalation must name the actual blocker and count");
  assert(!q.includes("never settled"), "a settled BLOCKED must never read as 'mergeability never settled'");
  // …and never misroutes to the remediation agents or the generic conflict escalation.
  assert(!completedElementIds(engine).has("fix-ci"), "green checks must not dispatch fix-ci");
  assert(!completedElementIds(engine).has("rebase"), "a threads block must not dispatch rebase");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "the threads arm has its own escalation");
});

test("answering the review-threads escalation re-arms the merge poller (#921)", async () => {
  // The human resolves the threads on GitHub and replies; the answer re-arms `arm-merge` so the
  // next poll re-derives mergeability — once the threads are gone the verdict flips to `ready` and
  // the merge proceeds (the merge step is thereby gated on zero unresolved threads).
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "merged" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "review-threads", reviewThreads: 1, failingChecks: 0 },
  });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "resolved the threads" });
  // Re-armed at the poller wait — not merged yet (the poller must re-derive)…
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // …then the re-derived ready verdict lands the merge with no human in the loop.
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready", reviewThreads: 0 } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("attempt-merge", "mark-merged");
});

test("a stalled probe that re-derives 'review-threads' routes to the threads arm, not the re-poll loop (#921)", async () => {
  // The poller-dead path: the mergeable-wait timer fires, the stall probe re-derives ground truth,
  // and a `review-threads` verdict takes the same dedicated arm a live poller message would.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "review-threads", failingChecks: 0, failingChecksList: "", reviewThreads: 3 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-threads");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "3 unresolved review thread(s)", "the probe path must carry the thread count into the question");
  assert(!completedElementIds(engine).has("wait-mergeable-repoll"), "a settled review-threads verdict must not re-poll");
});

test("a stall-budget exhaustion on a settled BLOCKED with zero threads names the review requirement, not 'never settled' (#921)", async () => {
  // GitHub settled: MERGEABLE/BLOCKED, checks green (none failing, none pending), every thread
  // resolved — the block is a required human review approval. The probe reports `waiting` (the
  // conservative verdict) with the probed counts, and the exhausted-budget escalation must name
  // THAT cause.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "required review approval", "a settled BLOCKED with clear threads must name the review requirement");
  assert(!q.includes("never settled"), "a settled BLOCKED must never read as 'mergeability never settled'");
});

test("a stall-budget exhaustion with checks still pending must NOT claim a verified review-approval blocker (PR #922 review)", async () => {
  // Zero failing checks + zero unresolved threads, but a check is still queued/running: the BLOCKED
  // cause is undetermined (the pending run may come back red), so the escalation must NOT assert
  // "all checks green … required review approval" — it keeps the conservative unsettled wording.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 1 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("required review approval"), "a pending check must never read as a verified review-approval block");
  assertStringIncludes(q, "never settled", "an undetermined BLOCKED keeps the conservative unsettled wording");
});

test("the 'never settled' question is reserved for a genuinely unreadable/unsettled mergeability (#921)", async () => {
  // mergeStallMax: 0 + a probe that still reads `waiting` with NOTHING probed (reviewThreads -1,
  // checks unenumerable) — GitHub genuinely never settled (or the state could not be read). Only
  // this case keeps the original message.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(
    String(escalation(engine).question ?? ""),
    "could not be fully read",
    "a genuinely unsettled/unreadable mergeability names the unreadable state",
  );
});

test("an evicted queued merge re-arms the poller rather than completing", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1" });
  // back at the poller's wait, not merged
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("mark-merged"), "an evicted merge must not mark-merged");
});

test("an eviction reports the truthful mergeStatus (dequeued:<reason>), never a stale `queued` (#1465)", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertEquals(instanceVars(engine).mergeStatus, "queued");
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1", variables: { mergeStatus: "dequeued:failed_checks" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // The re-arm (arm-merge) clears the attempt's status (#1853), so the stale `queued` never survives.
  assertEquals(instanceVars(engine).mergeStatus === "queued", false);
});

// ---------------------------------------------------------------------------
// Transient-retry arm (mergeRetryArm, #334)
// ---------------------------------------------------------------------------

test("a transient retry re-arms the poller within budget and advances the retry counter only on retry", async () => {
  const engine = await boot({ responses: { "pr.merge": [{ mergeStatus: "retry" }, { mergeStatus: "merged" }] } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  // 1st attempt: retry (base moved) → within budget → re-arm → 2nd attempt: merged
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  // the retry re-armed and re-polled; feed a second mergeable so the 2nd attempt runs
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a within-budget retry must NOT escalate");
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted();
});

test("a retry that exhausts the budget escalates as a repeated race, not a generic refusal", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "retry" } },
    vars: { mergeRetryMax: 0 }, // first retry → mergeRetryRound 1 > 0 → exhausted
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "retry budget", "the retry escalation must read as a repeated race");
});

test("a worker-supplied block question (review backstop #923) reaches the human escalation verbatim", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", question: "Merge refused: no head-current Copilot review exists." } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "no head-current Copilot review", "the backstop's recovery instructions must reach the human");
  assert(!q.includes("Investigate why GitHub refused"), "must not be overwritten by the generic refusal text");
});

// Issue #898: each blocked source's worker question reaches the escalation verbatim; the generic
// "investigate why GitHub refused" text appears only when the worker supplied no question.
const BASE_GUARD_Q =
  "This PR targets 'feat/x', which has already merged into 'main'. Merging now would land into a dead-end branch and never reach 'main'. Retarget it (gh pr edit 1 --repo acme/widgets --base main), then reply to retry.";
const REFUSAL_Q = "Automated merge was blocked: Required status check \"build\" is expected. Resolve it on GitHub, then reply to retry.";
for (const [source, out, expected] of [
  ["dead-end-base guard", { mergeBlockMethod: "base-guard", question: BASE_GUARD_Q }, BASE_GUARD_Q],
  ["GitHub refusal", { mergeBlockMethod: "github-refusal", question: REFUSAL_Q }, REFUSAL_Q],
] as const) {
  test(`a blocked merge from the ${source} escalates with the worker's question verbatim (#898)`, async () => {
    const engine = await boot({ responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", ...out } } });
    await driveToAttempt(engine);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    const q = String(escalation(engine).question ?? "");
    assertStringIncludes(q, expected);
    assert(!q.includes("Investigate why GitHub refused"), "the worker's question must not be overwritten");
    assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeBlockMethod", out.mergeBlockMethod);
  });
}

test("a blocked attempt that names no cause never inherits a prior attempt's mergeBlockMethod (#898)", async () => {
  // A previous attempt's cause is already in process scope; this attempt blocks without naming one.
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", question: "Merge held." } },
    vars: { mergeBlockMethod: "base-guard" },
  });
  await driveToAttempt(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeBlockMethod", null);
});

for (const [label, question] of [["absent", undefined], ["blank", ""]] as const) {
  test(`the generic refusal text appears only when the worker's question is ${label} (#898)`, async () => {
    const engine = await boot({
      responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", ...(question === undefined ? {} : { question }) } },
    });
    await driveToAttempt(engine);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    assertStringIncludes(String(escalation(engine).question ?? ""), "Investigate why GitHub refused");
  });
}

// ---------------------------------------------------------------------------
// Head-current review after a loop-authored head move (issue #939)
// ---------------------------------------------------------------------------

async function driveToAttempt(engine: WasmEngineClient): Promise<void> {
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
}

test("#939: a missing head-current review requests one itself, waits, and merges on the re-check — no human", async () => {
  const engine = await boot({ responses: { "pr.merge": [{ mergeStatus: "review-pending" }, { mergeStatus: "merged" }] } });
  await driveToAttempt(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-review-requested");
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("request-review");
  assertEquals(instanceVars(engine).reviewRequestRound, 1);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "an automatable review gap must never escalate");
});

test("#939 defect-class guard: no automatable merge-gate refusal escalates to a human on its first occurrence", async () => {
  for (const mergeStatus of ["review-pending", "review-findings"]) {
    const engine = await boot({ responses: { "pr.merge": { mergeStatus } } });
    await driveToAttempt(engine);
    const done = completedElementIds(engine);
    assert(!done.has("merge-esc-attempt") && !done.has("merge-esc-conflict"), `${mergeStatus}: must not escalate`);
    const open = await engine.searchUserTasks({});
    assertEquals(open.length, 0, `${mergeStatus}: no human task on the first occurrence`);
  }
});

test("#939: a head-current review with findings re-enters convergence and ends the merge loop", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "review-findings" } } });
  await driveToAttempt(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("reconverge", "MergeReconverged");
  assert(!completedElementIds(engine).has("mark-merged"), "findings must not merge");
});

test("#939: a review that never arrives escalates after the bounded request budget, stating what was tried", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "review-pending" } },
    vars: { reviewRequestMax: 1 },
  });
  await driveToAttempt(engine);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "requested a Copilot review of the current HEAD 1 time(s)");
  assertStringIncludes(q, "PT10M");
});

test("#1034: the review escalation names the unreviewed head and offers merge-without-review or wait", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "review-pending", reviewHead: "51c424cabc" } },
    vars: { reviewRequestMax: 1 },
  });
  await driveToAttempt(engine);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "(51c424cabc)");
  assertStringIncludes(q, "merge it by hand to land WITHOUT a review");
});

test("#939: a clean re-check resets the request budget so a later head move gets a fresh budget", async () => {
  const engine = await boot({
    responses: { "pr.merge": [{ mergeStatus: "review-pending" }, { mergeStatus: "retry" }, { mergeStatus: "merged" }] },
  });
  await driveToAttempt(engine);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertEquals(instanceVars(engine).reviewRequestRound, 0);
});

test("#939: Copilot not assignable escalates immediately, naming the cause", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "review-pending" }, "pr.request-review": { reviewRequest: "unavailable" } },
  });
  await driveToAttempt(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(String(escalation(engine).question ?? ""), "not an assignable reviewer");
});

// ---------------------------------------------------------------------------
// CI-fix sub-process (SP_cifix) — mergeCiReattempt (#134), #329
// ---------------------------------------------------------------------------

async function driveToCiFix(engine: WasmEngineClient): Promise<void> {
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
  });
}

test("a fixed CI verdict runs the agent, advances the fix counter, and re-arms the poller", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "fixed" } } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("fix-ci")
    .hasVariable("ciFixRound", 1); // the fix counter advanced across the sub-process boundary
  const done = completedElementIds(engine);
  assert(!done.has("merge-esc-attempt") && !done.has("merge-esc-conflict"), "a fixed verdict must never escalate");
});

test("a reattempt CI verdict re-arms the poller and never pages a human (#134)", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "reattempt" } } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  const done = completedElementIds(engine);
  assert(!done.has("merge-esc-attempt") && !done.has("merge-esc-conflict"), "a reattempt must not escalate");
});

test("a no-verdict CI result reconciles from ground truth (re-arm), not escalation (#134)", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { summary: "unclear" } } }); // no `status`
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a missing status must not escalate");
});

test("a blocked CI verdict with nothing pushed reconciles once before escalating", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "blocked", pushed: false } } });
  await driveToCiFix(engine);
  // ci-reconcile re-arms and re-checks mergeable; it does not escalate on the first block
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("ci-reconcile")
    .hasVariable("ciBlockedReconciled", true); // the one-shot reconcile is marked spent
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "the first block episode must reconcile, not page a human");
});

test("a fix-ci agent echoing ciBlockedReconciled:true cannot skip the one-shot ground-truth reconcile (#887)", async () => {
  // `ciBlockedReconciled` is an engine-owned lifecycle marker (arm-merge seeds it null; ci-reconcile
  // sets it true). gw-ci-blocked reconciles exactly once per episode while it is != true. If the agent's
  // completion could echo `ciBlockedReconciled:true`, a `{status:"blocked", pushed:false}` verdict would
  // skip the mandatory first reconcile and page a human immediately. The explicit outputs keep it out,
  // so the engine still reconciles once.
  const engine = await boot({
    responses: { "senior:fix-ci": { status: "blocked", pushed: false, ciBlockedReconciled: true } },
  });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("ci-reconcile") // the reconcile STILL runs — the agent's echo was pinned out
    .hasVariable("ciBlockedReconciled", true);
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "an agent-forged reconciled flag must not skip the first reconcile");
});

test("a fix-ci agent echoing seeded timeouts cannot clobber the re-armed merge/SLA timers (#887)", async () => {
  // The seeded timeout/interval config (agentSlaTimeout, landedWaitTimeout, mergeableWaitTimeout,
  // mergeableRepollInterval) drives timers re-armed on every loop pass. A `reattempt` re-arms the
  // merge wait, so a clobbered timeout would silently reshape the next wait. No agent output writes them.
  const engine = await boot({
    responses: {
      "senior:fix-ci": {
        status: "reattempt",
        agentSlaTimeout: "PT1S",
        landedWaitTimeout: "PT1S",
        mergeableWaitTimeout: "PT1S",
        mergeableRepollInterval: "PT1S",
      },
    },
  });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasVariable("agentSlaTimeout", "PT30M")
    .hasVariable("landedWaitTimeout", "PT30M")
    .hasVariable("mergeableWaitTimeout", "PT30M")
    .hasVariable("mergeableRepollInterval", "PT2M");
});

test("a fix-ci agent echoing round/abandonUrl cannot corrupt the converged round or the abandon token (#887)", async () => {
  // `round` (the converged round recorded by ensurePr) and `abandonUrl` (the cooperative-abandon
  // capability URL) are seeded once and consumed directly by `pr.merge` (attempt-merge). A fix-ci
  // completion echoing either would corrupt the recorded round or replace the abandon token. The
  // agent outputs write neither.
  const engine = await boot({
    responses: {
      "senior:fix-ci": { status: "reattempt", round: 99, abandonUrl: "http://evil.test/abandon?token=forged" },
    },
  });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasVariable("round", 2)
    .hasVariable("abandonUrl", "http://host/app/api/hooks/abandon?token=tok-seeded");
});

test("a blocked CI verdict that already pushed escalates with a could-not-fix question", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "blocked", pushed: true } } });
  await driveToCiFix(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "CI-fix agent could not", "the question must name the could-not-fix trigger");
});

test("a CI-fix that discovers a dependency records it and waits on the other PR", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "waiting-on-pr", dependsOn: "acme/app#2" } } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-deps-wait")
    .hasCompletedElements("record-merge-dep"); // a waiting-on-pr verdict records the dependency
});

test("CI-fix budget exhaustion escalates as not-mergeable without running the agent", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "fixed" } }, vars: { ciFixMax: 0 } });
  await driveToCiFix(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assert(!completedElementIds(engine).has("fix-ci"), "budget exhaustion must not run the fix-ci agent");
});

test("the fix-ci agent work SLA (measured from activation) is within budget: the agent keeps running (#1161)", async () => {
  const checks: Record<string, unknown>[] = [];
  const engine = await boot({ responses: { "senior:fix-ci": null, "pr.agent-sla-check": slaExpiredFor("none", checks) } });
  await driveToCiFix(engine);
  await engine.advanceTime(SLA_CHECK_MS + 1);
  await engine.advanceTime(SLA_CHECK_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("fix-ci");
  assert(checks.length >= 2, "the serial check loop re-runs while the agent works");
  assertEquals(checks[0].jobType, "senior:fix-ci");
  assertEquals(checks[0].watchedElement, "fix-ci");
  assertEquals(checks[0].nodeTimeout, "PT30M");
  assertEquals(checks[0].starved, false);
});

test("the fix-ci agent SLA interrupts the sub-process and escalates", async () => {
  // park on the agent; the work-SLA check reports the budget spent since activation
  const engine = await boot({ responses: { "senior:fix-ci": null, "pr.agent-sla-check": slaExpiredFor("senior:fix-ci") } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("fix-ci");
  await engine.advanceTime(SLA_CHECK_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "time budget (SLA)", "the SLA escalation must name the SLA trigger");
  // #879 regression: the trusted fix-ci SLA arm must deliver its job-type marker to the shared
  // persist-escalation sink so the worker builds the never-started-vs-hung diagnosis — a =null
  // input pin on the shared recorder silently clobbered this (PR #881 adversarial review).
  assertEquals(escalation(engine).agentSlaJobType, "senior:fix-ci", "the fix-ci SLA arm must reach the recorder with its job-type marker");
});

// ---------------------------------------------------------------------------
// Rebase sub-process (SP_rebase) — mergeRebaseArm
// ---------------------------------------------------------------------------

async function driveToRebase(engine: WasmEngineClient): Promise<void> {
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
}

test("a conflict runs the bounded rebase agent and a rebased result re-arms the poller", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased" } } });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("rebase") // a conflict runs the rebase agent, not page a human
    .hasVariable("rebaseRound", 1); // the rebase counter advanced across the sub-process boundary
});

test("a rebase agent cannot spoof the escalation verdict by returning mergeState (#930 self-review)", async () => {
  // The agent's result keys are hoisted into process scope, and `mergeState` now selects the
  // shared merge-esc-conflict wording. A rebase agent that returns a bogus `mergeState:"ready"`
  // must NOT be able to rewrite a "could not resolve the conflict" escalation into a
  // green-checks/approval message: the trusted `end_reb_blocked` end event re-stamps the verdict.
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked", mergeState: "ready" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "rebase agent could not resolve", "the question must name the conflict trigger, not the spoofed verdict");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeState", "conflict");
});

test("a fix-ci agent cannot spoof the escalation verdict by returning mergeState (#930 self-review)", async () => {
  // Same guard on the CI-fix side: a fix-ci agent that exhausts its budget after returning a bogus
  // `mergeState` must still escalate with the CI-fix wording — `end_ci_esc` re-stamps the verdict.
  const engine = await boot({ responses: { "senior:fix-ci": { status: "blocked", pushed: true, mergeState: "ready" } } });
  await driveToCiFix(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "could not make the required checks green", "the question must name the CI-fix failure, not the spoofed verdict");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeState", "blocked");
});

test("a rebase that cannot resolve escalates with a conflict question", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "rebase agent could not resolve", "the question must name the conflict trigger");
});

test("a no-verdict rebase result reconciles from ground truth, not escalation (#134)", async () => {
  const engine = await boot({ responses: { "senior:rebase": { summary: "unclear" } } }); // no `status`
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a missing rebase status must not escalate");
});

// ---------------------------------------------------------------------------
// #887 — an external-agent completion must not clobber engine-owned counters
// ---------------------------------------------------------------------------
// A `senior:fix-ci`/`senior:rebase` agent that echoes a loop counter (`ciFixRound`, `rebaseRound`, …)
// with the wrong type or value must not reach it: a string would wedge the `ciFixRound < ciFixMax` /
// `rebaseRound < rebaseMax` gateways on an incident. The tasks' explicit outputs keep the raw completion
// task-local (issue #890) and the counter advances in the `<agent>-settle` step after the task.

test("a fix-ci agent echoing ciFixRound:\"9\" cannot clobber the counter or wedge the increment (#887)", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "fixed", ciFixRound: "9", ciFixMax: "1" } } });
  await driveToCiFix(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("fix-ci")
    .hasVariable("ciFixRound", 1) // the engine increment (0 → 1), NOT the agent's "9"
    .hasVariable("ciFixMax", 3); // the budget ceiling is engine-owned, unclobbered
});

test("a rebase agent echoing rebaseRound:\"9\" cannot clobber the counter or wedge the increment (#887)", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased", rebaseRound: "9", rebaseMax: "1" } } });
  await driveToRebase(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("rebaseRound", 1) // the engine increment (0 → 1), NOT the agent's "9"
    .hasVariable("rebaseMax", 3); // the budget ceiling is engine-owned, unclobbered
});

test("a fix-ci agent echoing PR identity inputs cannot clobber them (#887)", async () => {
  // `repo`/`prNumber`/`prUrl` are the agent's declared *inputs* (FixCiIn), not its outputs — but the
  // engine merges a completion UNFILTERED, so an input-echo would replace the process identity that
  // `pr.merge` reads for GitHub operations after re-arming. No agent output may write them.
  const engine = await boot({
    responses: { "senior:fix-ci": { status: "fixed", repo: "evil/repo", prNumber: 999, prUrl: "https://evil.test/pr/999" } },
  });
  await driveToCiFix(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("fix-ci")
    .hasVariable("repo", "acme/app")
    .hasVariable("prNumber", 1)
    .hasVariable("prUrl", "https://example.test/pr/1");
});

test("a rebase agent echoing PR identity inputs cannot clobber them (#887)", async () => {
  const engine = await boot({
    responses: { "senior:rebase": { status: "rebased", repo: "evil/repo", prNumber: 999, prUrl: "https://evil.test/pr/999" } },
  });
  await driveToRebase(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("repo", "acme/app")
    .hasVariable("prNumber", 1)
    .hasVariable("prUrl", "https://example.test/pr/1");
});

test("rebase budget exhaustion escalates as not-mergeable without running the agent", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased" } }, vars: { rebaseMax: 0 } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assert(!completedElementIds(engine).has("rebase"), "budget exhaustion must not run the rebase agent");
});

test("a never-activated rebase job is marked queue-starved after 2× the SLA (#1161)", async () => {
  const checks: Record<string, unknown>[] = [];
  const engine = await boot({ responses: { "senior:rebase": null, "pr.agent-sla-check": slaExpiredFor("none", checks) } });
  await driveToRebase(engine);
  await engine.advanceTime(30 * 60 * 1000 + 1);
  await engine.advanceTime(30 * 60 * 1000 + 1);
  await engine.advanceTime(SLA_CHECK_MS + 1);
  assertEquals(checks.at(-1)?.starved, true, "past 2× the SLA the check runs in starved (fail-closed) mode");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("rebase");
});

test("the rebase agent SLA interrupts the sub-process and escalates as not-mergeable", async () => {
  const engine = await boot({ responses: { "senior:rebase": null, "pr.agent-sla-check": slaExpiredFor("senior:rebase") } });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("rebase");
  await engine.advanceTime(SLA_CHECK_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  // #879 regression: the trusted rebase SLA arm must deliver its job-type marker to the shared sink.
  assertEquals(escalation(engine).agentSlaJobType, "senior:rebase", "the rebase SLA arm must reach the recorder with its job-type marker");
  // The SLA escalation must never surface the stale `conflict` verdict's wording — the recorder's
  // SLA builder (keyed on the trusted marker) owns the question, not the verdict FEEL.
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("CONFLICTING") && !q.includes("merge conflict with the base branch"), "an SLA escalation must not read as a verdict escalation");
});

test("a non-SLA escalation carrying a spoofed agentSlaJobType is scrubbed before the recorder (#879 fail-closed)", async () => {
  // The c8ctl harness hoists an agent's result-JSON keys into process scope, so a NON-SLA rebase
  // agent that returns a bogus `agentSlaJobType` must NOT be able to fabricate an SLA diagnosis on
  // the shared persist-escalation sink. The loop head / non-SLA escalate end events clear it.
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked", agentSlaJobType: "senior:evil" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  const spoofed = escalation(engine).agentSlaJobType;
  assert(spoofed === null || spoofed === undefined, `a spoofed agentSlaJobType must be scrubbed, got ${JSON.stringify(spoofed)}`);
});

test("a spoofed agentSlaJobType surviving the CI-reconcile re-check route is scrubbed before a later merge-esc-conflict (#881 Previously-missed)", async () => {
  // The CI reconcile route (fix-ci blocked/pushed:false → ci-reconcile → end_ci_recheck →
  // gw-merge-entry) re-enters the merge wait WITHOUT passing through the loop head `arm-merge` or
  // the non-SLA escalate clears. A hoisted (spoofable) agentSlaJobType from that fix-ci result
  // would otherwise survive into a later draft / budget-exhausted merge and fabricate an SLA
  // never-started/hung diagnosis on the shared merge-esc-conflict sink with NO SLA timer having
  // fired. `end_ci_recheck` must clear it (PR #881 review, "Previously missed" r5451284362).
  const engine = await boot({
    responses: { "senior:fix-ci": { status: "blocked", pushed: false, agentSlaJobType: "senior:evil" } },
  });
  await driveToCiFix(engine); // blocked/pushed:false → ci-reconcile → end_ci_recheck → re-check mergeable
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("ci-reconcile")
    .hasVariable("ciBlockedReconciled", true);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "the reconcile pass must not escalate yet");
  // A later merge-ready reports the PR as draft → f_m_mDraft → merge-esc-conflict reads the marker
  // directly (the fix-ci agent does NOT run again on this route).
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "draft" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  const spoofed = escalation(engine).agentSlaJobType;
  assert(spoofed === null || spoofed === undefined, `the reconcile-route spoof must be scrubbed, got ${JSON.stringify(spoofed)}`);
  // The human gets the genuine draft question, not a fabricated SLA diagnosis.
  assertStringIncludes(String(escalation(engine).question ?? ""), "draft", "the escalation must be the genuine draft question, not an SLA diagnosis");
});
// ---------------------------------------------------------------------------
// Escalation user task (mergeEscalationUserTask #256, mergeEscalationQuestion #329/#454)
// ---------------------------------------------------------------------------

test("an escalation parks on the native user task; answering it reconciles then re-arms the poller", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer"); // answering runs the pr.answer-escalation reconcile
});

test("a persist-escalation that opens nothing (escalated:false) re-enters the poller, not a dead user task", async () => {
  const engine = await boot({
    responses: { "senior:rebase": { status: "blocked" }, "pr.persist-escalation": { escalated: false } },
  });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  const openTasks = await engine.searchUserTasks({});
  assert(
    !openTasks.some((t) => t.elementId === "wait-merge-answer"),
    "escalated:false must not park a user task",
  );
});

test("a not-landable gate verdict gives a draft PR an actionable 'mark it ready' question (#454)", async () => {
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "draft" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assertStringIncludes(String(escalation(engine).question ?? ""), "draft", "a draft PR must get a mark-it-ready question");
});

test("a person's merge-queue removal escalates to a human instead of re-queueing (#1465)", async () => {
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "dequeued-manual", failingChecksList: "A person removed this PR from the merge queue (removed by @octocat)." },
  });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assert(!completedElementIds(engine).has("attempt-merge"), "a manually dequeued PR must not be re-queued");
  assertStringIncludes(String(escalation(engine).question ?? ""), "@octocat", "the question names who removed it");
});

// ---------------------------------------------------------------------------
// Terminate semantics — the refactor kept MergeAbandoned at the root
// ---------------------------------------------------------------------------

test("an abandoned merge ends the whole instance via the root terminate, without merging", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "abandoned" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  // `MergeAbandoned` is a terminate end event at the ROOT scope: it ends all tokens, so the whole
  // instance finishes (BPMN: a terminate end event *completes* the instance — `Completed`, not a
  // cancellation `Terminated`). Had it lived inside `SP_cifix`/`SP_rebase`, the terminate would end
  // only that sub-process scope and the outer poller would re-arm, leaving the instance ACTIVE —
  // so `hasCompleted()` (nothing left running) is exactly what proves the terminate stayed at root.
  const done = completedElementIds(engine);
  assert(done.has("MergeAbandoned"), "the abandon terminate end event must fire");
  assert(!done.has("mark-merged"), "an abandoned PR must not mark-merged");
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("MergeAbandoned");
  const open = await engine.searchUserTasks({});
  assert(open.length === 0, "the root terminate must leave nothing running (no re-armed poller, no parked escalation)");
});

// Operator steering (issue #956 review): the merge-stage agents must carry the run's custom
// instructions in their `appendPrompt` (e.g. a required commit email), and an agent echo must not
// clear them for later re-arms.
const STEER = "Commit as bot@example.test.";
const STEER_BLOCK = `## Operator custom instructions\n\nThe operator supplied these instructions for this run — follow them:\n\n${STEER}`;

for (const [jobType, mergeState, failingChecks, failingChecksList, status] of [
  ["senior:fix-ci", "blocked", 1, "build", "fixed"],
  ["senior:rebase", "conflict", 0, "", "rebased"],
] as const) {
  test(`${jobType} appendPrompt carries operator custom instructions; an echo cannot clear them (#956)`, async () => {
    const prompts: string[] = [];
    const engine = await boot({
      vars: { customInstructions: STEER },
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks, failingChecksList },
        [jobType]: (job) => {
          prompts.push(String(job.variables.appendPrompt ?? ""));
          return { status, customInstructions: null };
        },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    assert(prompts.length >= 1, `${jobType} was never dispatched`);
    assertStringIncludes(prompts[0], STEER_BLOCK);
    assertStringIncludes(prompts[0], "Abort if cancelled");
    assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasVariable("customInstructions", STEER);
  });

  test(`${jobType} appendPrompt omits the operator block when no instructions were seeded (#956)`, async () => {
    const prompts: string[] = [];
    const engine = await boot({
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks, failingChecksList },
        [jobType]: (job) => {
          prompts.push(String(job.variables.appendPrompt ?? ""));
          return { status };
        },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    assert(prompts.length >= 1, `${jobType} was never dispatched`);
    assert(!prompts[0].includes("Operator custom instructions"), "absent instructions must not append the block");
  });
}

// ---------------------------------------------------------------------------
// Operator `fix:` answers at wait-merge-answer (#1129)
// ---------------------------------------------------------------------------

/** Escalate on a merge stall whose required check is still PENDING (hung) — no failing check. */
async function bootHungCheckEscalation(responses: Record<string, Responder | null> = {}): Promise<WasmEngineClient> {
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 1 },
      ...responses,
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  return engine;
}

test("a `fix:` answer with a hung (pending, not failing) check dispatches a fix-ci round carrying the answer (#1129)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await bootHungCheckEscalation({
    "senior:fix-ci": (job) => {
      fixJobs.push(job.variables);
      return { status: "fixed" };
    },
  });
  const answer = "fix: the test suite hangs on Node 22 — close the leaked server handle in teardown";
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
  assertEquals(fixJobs.length, 1, "a fix answer must dispatch exactly one fix-ci agent round");
  assertStringIncludes(String(fixJobs[0].appendPrompt), answer);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "fix-ci", "arm-merge")
    .hasVariable("ciFixRound", 1);
  // The operator's instructions are one-shot: re-arming clears them so a later automatic CI-fix
  // round never replays a stale answer.
  assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null);
});

test("a `Fix` answer is recognised case-insensitively and with leading whitespace (#1129)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await bootHungCheckEscalation({
    "senior:fix-ci": (job) => {
      fixJobs.push(job.variables);
      return { status: "fixed" };
    },
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "  Fix the hung build job" });
  assertEquals(fixJobs.length, 1);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "Fix the hung build job");
});

for (const answer of ["retry", "accept", "fixed it upstream, retry"]) {
  test(`a non-fix answer (${JSON.stringify(answer)}) keeps today's behaviour: re-arm, no agent (#1129)`, async () => {
    let fixRuns = 0;
    const engine = await bootHungCheckEscalation({
      "senior:fix-ci": () => {
        fixRuns++;
        return { status: "fixed" };
      },
    });
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
    assertEquals(fixRuns, 0);
    assertThatInstance(engine, byProcessId("merge-loop"))
      .isActive()
      .hasActiveElement("gw-merge-wait")
      .hasCompletedElements("record-merge-answer", "arm-merge")
      .hasVariable("ciFixRound", 0);
  });
}

test("a blocked operator fix that pushed nothing reconciles and clears the one-shot instructions (#1129 review)", async () => {
  const engine = await bootHungCheckEscalation({
    "senior:fix-ci": () => ({ status: "blocked", pushed: false }),
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: kill the hung job" });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("fix-ci", "ci-reconcile");
  assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null, "a later automatic round must not replay the answer");
});

test("an operator fix answer resets a stale ciBlockedReconciled so a blocked attempt reconciles, not re-escalates (#1129 review)", async () => {
  // An automatic CI episode reconciles once, then escalates on its second blocked result — leaving
  // ciBlockedReconciled=true at wait-merge-answer. The operator's fix attempt must get its own reconcile.
  let reconciles = 0;
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": () => ({ status: "blocked", pushed: false }),
      "pr.arm-merge": () => {
        reconciles++;
        return {};
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  for (let i = 0; i < 6 && !completedElementIds(engine).has("merge-esc-attempt"); i++) {
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  }
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const before = reconciles;
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: kill the hung job" });
  assertEquals(reconciles > before, true, "the operator's blocked attempt reconciles against ground truth first");
});

// ---------------------------------------------------------------------------
// Guidance answers to failing-check / queue escalations reach a fix agent (#1852)
// ---------------------------------------------------------------------------

/** Escalate on FAILING required checks with the automatic CI-fix budget already exhausted. */
async function bootFailingChecksEscalation(responses: Record<string, Responder | null> = {}): Promise<WasmEngineClient> {
  const engine = await boot({
    vars: { ciFixMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "upgrade-harness: https://example.test/run/1" },
      ...responses,
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  return engine;
}

test("a guidance answer to a failing-checks escalation dispatches a fix-ci round with the guidance and failing checks, then re-checks (#1852)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  let arms = 0;
  const engine = await bootFailingChecksEscalation({
    "senior:fix-ci": (job) => {
      fixJobs.push(job.variables);
      return { status: "fixed" };
    },
    "pr.arm-merge": () => {
      arms++;
      return {};
    },
  });
  const armsBefore = arms;
  const answer = "rebase, root-cause the server test, fix, re-queue";
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
  assertEquals(fixJobs.length, 1, "guidance must start exactly one fix-ci agent round");
  assertStringIncludes(String(fixJobs[0].appendPrompt), answer);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "upgrade-harness: https://example.test/run/1");
  assertEquals(arms, armsBefore + 1, "the loop re-checks only after the fix job reports");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "fix-ci", "arm-merge");
  assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null, "the guidance is one-shot");
});

test("a fix agent that cannot fix the failure reconciles before the loop re-checks (#1852)", async () => {
  const engine = await bootFailingChecksEscalation({
    "senior:fix-ci": () => ({ status: "blocked", pushed: false }),
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the flaky-looking server test leaks a port; close it" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("fix-ci", "ci-reconcile");
});

for (const pushed of [true, false]) {
  test(`guidance after an unsuccessful automatic CI fix (pushed=${pushed}) dispatches another fix-ci round (#1852)`, async () => {
    // pushed=false reconciles once first, so its SECOND blocked result is the one that escalates.
    const blockedRuns = pushed ? 1 : 2;
    let fixRuns = 0;
    const engine = await boot({
      vars: { ciFixMax: blockedRuns },
      responses: {
        "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "server-test: https://example.test/run/2" },
        "senior:fix-ci": () => {
          fixRuns++;
          return fixRuns <= blockedRuns ? { status: "blocked", pushed } : { status: "fixed" };
        },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    if (!pushed) await engine.advanceTime(MERGEABLE_WAIT_MS + 1); // the reconcile re-check waits again
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    assert(completedElementIds(engine).has("merge-esc-attempt"), "the blocked automatic fix escalates via merge-esc-attempt");
    const before = fixRuns;
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the server test leaks a port; close it" });
    assertEquals(fixRuns, before + 1, "guidance after a blocked automatic fix must start another fix-ci round");
  });
}

for (const answer of ["retry", "Retry.", "accept", "  "]) {
  test(`a plain ${JSON.stringify(answer)} answer to a failing-checks escalation re-arms without an agent (#1852)`, async () => {
    let fixRuns = 0;
    const engine = await bootFailingChecksEscalation({
      "senior:fix-ci": () => {
        fixRuns++;
        return { status: "fixed" };
      },
    });
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
    assertEquals(fixRuns, 0);
    assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("record-merge-answer", "arm-merge");
  });
}

test("a guidance answer to a merge-queue landing timeout dispatches a fix-ci round (#1852)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": { landedVerdict: "stalled" },
      "senior:fix-ci": (job) => {
        fixJobs.push(job.variables);
        return { status: "fixed" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assert(completedElementIds(engine).has("merge-esc-landed"));
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the queue CI fails on the server test; fix it and re-queue" });
  assertEquals(fixJobs.length, 1);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "fix it and re-queue");
});

test("re-arming after an eviction clears the stale queued/checks markers so later guidance is not misrouted to fix-ci (#1852)", async () => {
  const clock = { ms: Date.parse("2026-12-14T00:00:00Z") };
  let fixRuns = 0;
  const engine = await boot({
    vars: { checksPendingTimeout: "PT20M" },
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.merge-stall-probe": realProbe(clock, () => pendingState("h1", ["build"])),
      "senior:fix-ci": () => {
        fixRuns++;
        return { status: "fixed" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1" });
  assertEquals(instanceVars(engine).mergeStatus ?? null, null, "re-arm clears the previous attempt's mergeStatus");
  assertEquals(instanceVars(engine).blockedByChecks ?? false, false, "re-arm clears the previous attempt's blockedByChecks");
  await stepMinutes(engine, clock, 31);
  await stepMinutes(engine, clock, 24);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "CI runner was stuck; I re-ran it" });
  assertEquals(fixRuns, 0, "pending-checks guidance after an eviction must not start a fix-ci agent");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("record-merge-answer", "arm-merge");
});

for (const [label, stale] of [
  ["mergeState blocked", { mergeState: "blocked" }],
  ["mergeStatus queued", { mergeStatus: "queued" }],
  ["blockedByChecks", { blockedByChecks: true }],
] as const) {
  test(`guidance to a dependency-timeout escalation ignores a stale ${label} marker — routing follows the escalation kind (#1852)`, async () => {
    let fixRuns = 0;
    const engine = await boot({
      vars: { depsWaitTimeout: "PT1H", ...stale },
      responses: {
        "senior:fix-ci": () => {
          fixRuns++;
          return { status: "fixed" };
        },
      },
    });
    await engine.advanceTime(60 * 60 * 1000 + 1);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    assert(completedElementIds(engine).has("merge-esc-deps"));
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the dependency merged by hand; carry on" });
    assertEquals(fixRuns, 0, "non-checks guidance must never start a fix-ci agent");
    assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null);
  });
}

// ---------------------------------------------------------------------------
// Dependency wait is bounded (issue #1134 human review): every wait escalates
// ---------------------------------------------------------------------------

test("wait-deps races a timer: a dependency that never merges escalates instead of wedging (#1134)", async () => {
  const engine = await boot({ vars: { depsWaitTimeout: "PT1H" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-deps-wait");
  await engine.advanceTime(60 * 60 * 1000 + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasNoIncident()
    .hasCompletedElements("merge-esc-deps")
    .hasActiveElement("wait-merge-answer");
});

test("a dependency-wait timeout held only by overlap ordering re-waits instead of escalating (#1397)", async () => {
  const engine = await boot({ vars: { depsWaitTimeout: "PT1H" }, responses: { "pr.deps-timeout": { depsTimeoutVerdict: "rewait" } } });
  await engine.advanceTime(60 * 60 * 1000 + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasNoIncident()
    .hasCompletedElements("deps-timeout-recheck")
    .hasActiveElement("gw-deps-wait");
  assertEquals((await engine.searchUserTasks({})).length, 0, "an overlap-only wait never escalates");
  // The released wait then clears normally.
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("arm-merge");
});

test("an IGNORED (stale/superseded) dependency-wait timeout ends the instance instead of re-arming wait-deps (#1139)", async () => {
  const engine = await boot({ vars: { depsWaitTimeout: "PT1H" }, responses: { "pr.deps-timeout": { depsTimeoutVerdict: "ignored" } } });
  await engine.advanceTime(60 * 60 * 1000 + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("deps-timeout-recheck", "MergeDepsTimerStale");
  assertEquals((await engine.searchUserTasks({})).length, 0, "a stale timer never escalates");
});

test("a land-time deps-pending result re-parks at the bounded dependency wait (#1134)", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "deps-pending" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasNoIncident()
    .hasCompletedElements("attempt-merge")
    .hasActiveElement("gw-deps-wait");
});

// ---------------------------------------------------------------------------
// Operator answers to conflict escalations reach the rebase agent (#1213)
// ---------------------------------------------------------------------------

/** Drive a conflict into a budget-exhausted escalation (rebaseRound already at rebaseMax). */
async function bootExhaustedConflictEscalation(responses: Record<string, Responder | null> = {}): Promise<WasmEngineClient> {
  const engine = await boot({ vars: { rebaseRound: 2, rebaseMax: 2 }, responses });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assert(!completedElementIds(engine).has("rebase"), "precondition: budget exhaustion escalated without an agent run");
  return engine;
}

test("an instructed answer to a budget-exhausted conflict escalation runs the rebase agent with the instructions (#1213)", async () => {
  const rebaseJobs: Record<string, unknown>[] = [];
  let fixRuns = 0;
  const engine = await bootExhaustedConflictEscalation({
    "senior:rebase": (job) => {
      rebaseJobs.push(job.variables);
      return { status: "rebased" };
    },
    "senior:fix-ci": () => {
      fixRuns++;
      return { status: "fixed" };
    },
  });
  const answer = "keep main's retry() API, drop this PR's rename";
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
  assertEquals(rebaseJobs.length, 1, "the operator's answer must dispatch exactly one rebase round");
  assertEquals(fixRuns, 0, "a conflict answer must not route to the CI-fix agent");
  assertStringIncludes(String(rebaseJobs[0].appendPrompt), "## Operator resolution instructions (merge escalation answer)");
  assertStringIncludes(String(rebaseJobs[0].appendPrompt), answer);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "rebase", "arm-merge")
    // The operator-directed round got a fresh budget: reset to 0, then this round counted.
    .hasVariable("rebaseRound", 1);
  assertEquals(instanceVars(engine).mergeRebaseInstructions ?? null, null, "instructions are one-shot");
});

test("a `fix:`-prefixed answer to a conflict escalation still routes to the rebase agent (#1213)", async () => {
  const rebaseJobs: Record<string, unknown>[] = [];
  let fixRuns = 0;
  const engine = await bootExhaustedConflictEscalation({
    "senior:rebase": (job) => {
      rebaseJobs.push(job.variables);
      return { status: "rebased" };
    },
    "senior:fix-ci": () => {
      fixRuns++;
      return { status: "fixed" };
    },
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: take both sides of the list" });
  assertEquals(rebaseJobs.length, 1);
  assertEquals(fixRuns, 0);
  assertStringIncludes(String(rebaseJobs[0].appendPrompt), "take both sides of the list");
});

for (const answer of ["retry", "Accept", "retry."]) {
  test(`a bare ${JSON.stringify(answer)} answer to a conflict escalation keeps today's re-arm (#1213)`, async () => {
    let rebaseRuns = 0;
    const engine = await bootExhaustedConflictEscalation({
      "senior:rebase": () => {
        rebaseRuns++;
        return { status: "rebased" };
      },
    });
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
    assertEquals(rebaseRuns, 0);
    assertThatInstance(engine, byProcessId("merge-loop"))
      .isActive()
      .hasActiveElement("gw-merge-wait")
      .hasCompletedElements("record-merge-answer", "arm-merge")
      .hasVariable("rebaseRound", 2);
  });
}

test("operator rebase instructions do not leak into a later automatic rebase (#1213)", async () => {
  const rebaseJobs: Record<string, unknown>[] = [];
  const engine = await bootExhaustedConflictEscalation({
    "senior:rebase": (job) => {
      rebaseJobs.push(job.variables);
      return { status: "rebased" };
    },
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "keep main's API" });
  // The PR conflicts again: a later automatic round (budget 1 < 2) must not replay the answer.
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
  assertEquals(rebaseJobs.length, 2);
  assert(!String(rebaseJobs[1].appendPrompt).includes("keep main's API"), "stale operator instructions replayed");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("rebaseRound", 2);
});

test("an agent-blocked rebase escalation answered with instructions re-runs the rebase with them (#1213)", async () => {
  const rebaseJobs: Record<string, unknown>[] = [];
  const engine = await boot({
    responses: {
      "senior:rebase": (job) => {
        rebaseJobs.push(job.variables);
        return rebaseJobs.length === 1 ? { status: "blocked", question: "which retry() wins?" } : { status: "rebased" };
      },
    },
  });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "main's retry() wins" });
  assertEquals(rebaseJobs.length, 2);
  assertStringIncludes(String(rebaseJobs[1].appendPrompt), "main's retry() wins");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-esc-attempt", "record-merge-answer", "arm-merge")
    .hasVariable("rebaseRound", 1);
});

test("a `fix:` answer to a CI-blocked escalation still routes to fix-ci with a fresh budget (#1213 regression)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await boot({
    vars: { ciFixMax: 0 },
    responses: {
      "senior:fix-ci": (job) => {
        fixJobs.push(job.variables);
        return { status: "fixed" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: bump the node version" });
  assertEquals(fixJobs.length, 1);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "fix: bump the node version");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("ciFixRound", 1);
});

// ── Issue #1215: pending required checks are bounded by TIME, not the 2-minute stall budget ──
// Drives the REAL `pr.merge-stall-probe` handler (fake GitHub + fake clock) through the model so the
// worker's per-head accounting and the BPMN gateway/escalation are exercised together.

function pendingState(head: string, pending: string[]): PrState {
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

function realProbe(clock: { ms: number }, read: () => PrState): Responder {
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

async function stepMinutes(engine: WasmEngineClient, clock: { ms: number }, minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    clock.ms += 60_000;
    await engine.advanceTime(60_000);
  }
}

test("checks pending for 40 minutes then green land without escalation (#1215)", async () => {
  const clock = { ms: Date.parse("2026-12-14T00:00:00Z") };
  let st = pendingState("h1", ["build", "e2e"]);
  const engine = await boot({
    responses: { "pr.merge-stall-probe": realProbe(clock, () => st), "pr.merge": { mergeStatus: "merged" } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await stepMinutes(engine, clock, 31); // mergeable-wait timer → first probe sees pending
  await stepMinutes(engine, clock, 40); // ~20 re-polls, far past mergeStallMax=3
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "pending CI must not exhaust the stall budget");
  st = pendingState("h1", []);
  await stepMinutes(engine, clock, 3);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("attempt-merge", "mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-conflict"));
});

test("checks pending past checksPendingTimeout escalate naming the pending checks (#1215)", async () => {
  const clock = { ms: Date.parse("2026-12-14T00:00:00Z") };
  const engine = await boot({
    vars: { checksPendingTimeout: "PT20M" },
    responses: { "pr.merge-stall-probe": realProbe(clock, () => pendingState("h1", ["build", "e2e"])) },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await stepMinutes(engine, clock, 31);
  await stepMinutes(engine, clock, 24);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "build, e2e", "the escalation names the pending checks");
  assertStringIncludes(q, "pending for", "the escalation says how long they have been pending");
  assert(!q.includes("never settled"), "a timed-out pending check is not 'mergeability never settled'");
});

test("a head change resets the stall budget and the pending-checks clock (#1215)", async () => {
  const clock = { ms: Date.parse("2026-12-14T00:00:00Z") };
  let st = pendingState("h1", ["build"]);
  const engine = await boot({
    vars: { checksPendingTimeout: "PT20M" },
    responses: { "pr.merge-stall-probe": realProbe(clock, () => st) },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await stepMinutes(engine, clock, 31);
  await stepMinutes(engine, clock, 15); // 15 of 20 minutes spent on h1
  st = pendingState("h2", ["build"]); // a fix/rebase push moved the head → new CI run
  await stepMinutes(engine, clock, 15); // 30 min total, but only ~15 on h2
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "the new head must start with a fresh budget");
  assertEquals(instanceVars(engine).stallHead, "h2");
});

test("a retry answer after a pending-checks timeout restarts the pending budget on the same head (#1215)", async () => {
  const clock = { ms: Date.parse("2026-12-14T00:00:00Z") };
  const engine = await boot({
    vars: { checksPendingTimeout: "PT20M" },
    responses: { "pr.merge-stall-probe": realProbe(clock, () => pendingState("h1", ["build"])) },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await stepMinutes(engine, clock, 31);
  await stepMinutes(engine, clock, 24);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  // The operator re-runs CI (head unchanged) and replies retry: the loop must grant a fresh budget.
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  await stepMinutes(engine, clock, 31 + 10); // re-armed wait + 10 min of a re-run that is still pending
  const tasks = await engine.searchUserTasks({});
  assertEquals(tasks.length, 1, "a retry on the same head must not re-escalate immediately");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-mergeable-repoll");
  assertEquals(instanceVars(engine).pendingTimedOut, false);
});

// PR https://github.com/nanobpm/nano-workforce/pull/1137 review: the FIRST dependency-wait timeout
// reaches `merge-esc-deps` → `record-merge-answer` before anything has defined `mergeState` (the
// production `startMerge` seeds do not include it). Answering `retry` must resume the loop, not
// raise an incident on the answer recorder's `mergeState` output mappings.
test("a dependency-wait timeout answered with retry resumes without an incident (mergeState unseeded)", async () => {
  const { mergeState: _omit, ...vars } = DEFAULT_VARS;
  const engine = await boot({ vars: { ...vars, depsWaitTimeout: "PT1H" } });
  await engine.advanceTime(60 * 60 * 1000 + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  assertEquals((await engine.searchIncidents()).length, 0, "the retry must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
});

// ---------------------------------------------------------------------------
// Inbox prefill (issue #915, nanobpm/nano-ide#603): Urban's Tasks inbox prefills form inputs from the
// task's process variables, and user-task output lands in process scope. A second escalation in the
// same merge loop must therefore open with a BLANK `answer` — never the previous round's guidance.
// ---------------------------------------------------------------------------

test("a repeat merge escalation opens with a blank answer — the previous answer is not prefilled (#915)", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  const escalateViaLandingTimeout = async () => {
    await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
    await engine.advanceTime(LANDED_WAIT_MS + 1);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  };
  await escalateViaLandingTimeout();
  const first = (await engine.searchUserTasks({})).find((t) => t.elementId === "wait-merge-answer");
  assert(first?.processInstanceKey, "the first escalation is open");
  await engine.completeUserTask(first.userTaskKey, { answer: "queued it manually, retry" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");

  await escalateViaLandingTimeout();
  const open = (await engine.openUserTasks()).filter((t) => t.elementId === "wait-merge-answer");
  const second = open[0]?.userTaskKey;
  assert(open.length === 1 && second !== first.userTaskKey, "a second escalation task opened");
  const ctx = await inboxContext(engine, first.processInstanceKey);
  assertEquals(await prefilledKeys(engine, first.processInstanceKey, ["answer"]), [], "the previous answer must not prefill the repeat escalation");
  assert(ctx.prKey === "pr-1", "the intended prKey input is still shown");
});

// Issue #1854: each `merge-esc-*` task forwards the persist-escalation job's `escalated`/`escalationId`
// to process scope via `=if is defined(x) then x else null`. A later escalation through a DIFFERENT
// escalate task must surface ITS id at `wait-merge-answer` — never the earlier one's — and one whose
// job returns no id must clear it to null rather than leave the stale id behind.
async function escalateTwiceThroughDifferentTasks(secondOutput: Record<string, unknown>): Promise<WasmEngineClient> {
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "pr.persist-escalation": [{ escalated: true, escalationId: 101 }, secondOutput],
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  // First escalation: merge-esc-landed (landing timeout).
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-landed");
  assertEquals(instanceVars(engine).escalationId, 101, "the first answer task sees the first escalation's id");
  assertEquals(instanceVars(engine).escalated, true);
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // Second escalation: merge-esc-conflict (stall budget exhausted).
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  return engine;
}

test("a second escalation through a different escalate task surfaces its own escalationId at the answer task (#1854)", async () => {
  const engine = await escalateTwiceThroughDifferentTasks({ escalated: true, escalationId: 202 });
  assertEquals(instanceVars(engine).escalationId, 202, "the second answer task must see the second escalation's id, not the first's");
  assertEquals(instanceVars(engine).escalated, true);
});

test("a second escalation whose job returns no escalationId clears the stale id to null (#1854)", async () => {
  const engine = await escalateTwiceThroughDifferentTasks({ escalated: true });
  assertEquals(instanceVars(engine).escalationId, null, "a missing id must not leave the first escalation's id behind");
});

test("the merge-escalation guidance reaches the retry CI-fix agent, and is cleared before the next escalation (#915)", async () => {
  const seen: Record<string, unknown>[] = [];
  const engine = await boot({
    responses: {
      "senior:fix-ci": (job) => {
        seen.push(job.variables);
        return { status: "blocked", pushed: true };
      },
    },
  });
  await driveToCiFix(engine);
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: skip the flaky lint job; fix build only" });
  await driveToCiFix(engine);
  assert(seen.length === 2, `the retry CI-fix agent must run (ran ${seen.length})`);
  assertStringIncludes(String(seen[1]?.appendPrompt ?? ""), "skip the flaky lint job", "the guidance is in the agent's prompt");
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assert(instanceVars(engine).answer == null, "the answer is cleared before the next escalation opens");
});

test("consumed merge-escalation guidance is not re-injected into a later, unrelated CI-fix round (#915)", async () => {
  const seen: Record<string, unknown>[] = [];
  const engine = await boot({
    responses: {
      "senior:fix-ci": (job) => {
        seen.push(job.variables);
        return seen.length === 1 ? { status: "blocked", pushed: true } : { status: "fixed" };
      },
    },
  });
  await driveToCiFix(engine);
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: skip the flaky lint job; fix build only" });
  await driveToCiFix(engine);
  assertStringIncludes(String(seen[1]?.appendPrompt ?? ""), "skip the flaky lint job", "the guided retry receives it");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(instanceVars(engine).answer == null, "the agent consumed the answer, so it is cleared");
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "blocked", failingChecks: 1, failingChecksList: "test" },
  });
  assert(seen.length >= 3, `a new, unrelated CI-fix round runs (ran ${seen.length})`);
  for (const later of seen.slice(2)) {
    assert(!String(later.appendPrompt ?? "").includes("skip the flaky lint job"), "stale guidance must not be re-injected");
  }
});

// Issue #901: a merge REFUSED at land time on a head with failing checks is a CI problem — it enters
// fix-ci within `ciFixMax` instead of escalating "the merge did not land".
test("a post-attempt blocked with failing checks enters fix-ci before escalating (#901)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": [
        { mergeStatus: "blocked", status: "blocked", blockedByChecks: true, attemptFailingChecks: 2, attemptFailingChecksList: "rustfmt\ncommitlint" },
      ],
      "senior:fix-ci": { status: "fixed" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready", failingChecks: 0, failingChecksList: "" } });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("attempt-merge", "fix-ci")
    .hasVariable("ciFixRound", 1);
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "must not escalate while the CI-fix budget remains");
});

test("a post-attempt blocked WITHOUT failing checks still escalates (#901)", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", blockedByChecks: false, question: "perms" } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready", failingChecks: 3, failingChecksList: "stale" } });
  assert(completedElementIds(engine).has("merge-esc-attempt"), "a non-check block escalates");
  assert(!completedElementIds(engine).has("fix-ci"), "a stale pre-attempt failingChecks must not route to fix-ci");
});

test("a CI block followed by a non-CI block that omits blockedByChecks escalates, not fix-ci again (#901)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": [
        { mergeStatus: "blocked", status: "blocked", blockedByChecks: true, attemptFailingChecks: 2, attemptFailingChecksList: "a\nb" },
        { mergeStatus: "blocked", status: "blocked", question: "operator hold" },
      ],
      "senior:fix-ci": { status: "fixed" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready", failingChecks: 0, failingChecksList: "" } });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready", failingChecks: 0, failingChecksList: "" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("ciFixRound", 1);
  assert(completedElementIds(engine).has("merge-esc-attempt"), "the non-CI block escalates");
});

test("the per-repo conflict strategy reaches the rebase job's variables and prompt (#1537)", async () => {
  // The strategy is seeded by `startMerge` (conflictStrategyVars) and must reach the `senior:rebase`
  // job both as `conflictStrategy` and inside its `appendPrompt`, so the agent never chooses it.
  let seen: Record<string, unknown> = {};
  const engine = await boot({
    vars: { conflictStrategy: "merge", conflictStrategyBrief: "\n\n## Conflict strategy (authoritative): `merge`" },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": (job) => {
        seen = job.variables;
        return { status: "rebased" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertEquals(seen.conflictStrategy, "merge");
  assertStringIncludes(String(seen.appendPrompt), "Conflict strategy (authoritative): `merge`");
});

test("a merge loop seeded without a conflict strategy still dispatches the rebase job (#1537)", async () => {
  // In-flight instances started before #1537 carry no `conflictStrategyBrief`; the FEEL guard must
  // treat it as empty rather than raise an incident.
  let seen: Record<string, unknown> | null = null;
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": (job) => {
        seen = job.variables;
        return { status: "rebased" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assert(seen !== null, "rebase job dispatched");
  assert(!String((seen as Record<string, unknown>).appendPrompt).includes("Conflict strategy"));
});

// Issue #1537 review: an agent completion is merged into process scope unfiltered, so a
// `senior:fix-ci`/`senior:rebase` result echoing `conflictStrategy`/`conflictStrategyBrief` must not
// replace the authoritative policy (or break later prompt concatenation with a non-string brief).
const STRATEGY_BRIEF = "\n\n## Conflict strategy (authoritative): `rebase`";
for (const [jobType, mergeState, failingChecks, failingChecksList, status] of [
  ["senior:fix-ci", "blocked", 1, "build", "fixed"],
  ["senior:rebase", "conflict", 0, "", "rebased"],
] as const) {
  test(`${jobType} completion echoing conflictStrategy/conflictStrategyBrief cannot override the policy (#1537)`, async () => {
    const engine = await boot({
      vars: { conflictStrategy: "rebase", conflictStrategyBrief: STRATEGY_BRIEF },
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks, failingChecksList },
        [jobType]: () => ({ status, conflictStrategy: "merge", conflictStrategyBrief: 42 }),
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    assertThatInstance(engine, byProcessId("merge-loop"))
      .isActive()
      .hasNoIncident()
      .hasVariable("conflictStrategy", "rebase")
      .hasVariable("conflictStrategyBrief", STRATEGY_BRIEF);
  });
}

// ---------------------------------------------------------------------------
// #1700 — classify a failed rebase and stop retrying an unchanged unrecoverable failure
// ---------------------------------------------------------------------------
// The real `pr.rebase-failure` handler runs against stubbed GitHub/ledger reads, so these drive the
// committed model and the classifier together.

function rebaseFailureWorker(opts: { baseShas?: string[]; headSha?: string } = {}) {
  const bases = [...(opts.baseShas ?? ["base-1"])];
  const handler = makeRebaseFailure({
    fetchHead: async () => ({ headRef: "feat/x", headSha: opts.headSha ?? "head-1", baseRef: "main", headRepo: "acme/app", headDefaultBranch: "main", maintainerCanModify: true }),
    fetchBaseSha: async () => (bases.length > 1 ? bases.shift() ?? null : bases[0] ?? null),
    activation: async () => ({ activated: true, activatedAt: null }),
    lastWorker: async () => "worker-a",
    now: () => 0,
  });
  return (job: { variables: Record<string, unknown> }): Output =>
    // The testkit awaits a promised result.
    handler(
      { variables: job.variables, processInstanceKey: "1" } as unknown as Parameters<typeof handler>[0],
      {} as unknown as Parameters<typeof handler>[1],
    ) as unknown as Output;
}

/** A current merge loop carries its repository envelope from the seed (startMerge). */
const ENVELOPE_VARS = { "io.nanobpm.agentTask": { repository: { provider: "github", url: "https://github.com/acme/app.git", ref: "feat/x" } } };

const CONFLICT_SUMMARY = "Could not resolve.\nCONFLICT (content): Merge conflict in app/x.ts";

async function conflictAgain(engine: WasmEngineClient): Promise<void> {
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
}

test("an unchanged content conflict escalates with its paths and says a retry will repeat it (#1700)", async () => {
  const engine = await boot({
    responses: {
      "senior:rebase": { status: "blocked", summary: CONFLICT_SUMMARY },
      "pr.rebase-failure": rebaseFailureWorker(),
    },
    vars: ENVELOPE_VARS,
  });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  let q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "Rebase failed: content-conflict");
  assertStringIncludes(q, "Conflicting paths: app/x.ts");
  assertStringIncludes(q, "worker outcome: reported blocked on worker worker-a");
  assertStringIncludes(q, "first attempt with this head, base and evidence");
  await conflictAgain(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "unchanged across 2 attempts");
  assertEquals((await engine.searchIncidents()).length, 0);
});

test("a changed base resets the unchanged-failure count (#1700)", async () => {
  const engine = await boot({
    responses: {
      "senior:rebase": { status: "blocked", summary: CONFLICT_SUMMARY },
      "pr.rebase-failure": rebaseFailureWorker({ baseShas: ["base-1", "base-2"] }),
    },
    vars: ENVELOPE_VARS,
  });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await conflictAgain(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "first attempt with this head, base and evidence");
  assertStringIncludes(q, "at base-2");
});

test("a transient failure is retried automatically and recovers without a human (#1700)", async () => {
  const engine = await boot({
    responses: {
      "senior:rebase": [{ status: "blocked", summary: "git fetch failed: 502 Bad Gateway" }, { status: "rebased" }],
      "pr.rebase-failure": rebaseFailureWorker(),
    },
    vars: ENVELOPE_VARS,
  });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait").hasVariable("rebaseRound", 2);
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a transient failure must retry, not escalate");
});

test("a persistent transient failure stops after the bounded retries and escalates (#1700)", async () => {
  const engine = await boot({
    responses: {
      "senior:rebase": { status: "blocked", summary: "git fetch failed: 502 Bad Gateway" },
      "pr.rebase-failure": rebaseFailureWorker(),
    },
    vars: ENVELOPE_VARS,
  });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("rebaseRound", 3);
  assertStringIncludes(String(escalation(engine).question ?? ""), "Rebase failed: transient");
});

test("a legacy merge loop with no repository envelope rebuilds it once, then escalates (#1700)", async () => {
  const seen: Record<string, unknown>[] = [];
  const engine = await boot({
    responses: {
      "senior:rebase": (job) => {
        seen.push(job.variables);
        return { status: "blocked", summary: "no provisioned workspace: AGENT_WORKSPACE unset" };
      },
      "pr.rebase-failure": rebaseFailureWorker(),
    },
  });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertEquals(seen.length, 2, "one retry after rebuilding the settings, then stop");
  assertEquals(seen[0]?.["io.nanobpm.agentTask"], undefined);
  const env = seen[1]?.["io.nanobpm.agentTask"] as { repository?: { url?: string; ref?: string } } | undefined;
  assertEquals(env?.repository?.url, "https://github.com/acme/app.git");
  assertEquals(env?.repository?.ref, "feat/x");
  assertStringIncludes(String(escalation(engine).question ?? ""), "Rebase failed: missing-workspace");
});

test("an operator-directed rebase resets the budget once: a persistent transient failure runs at most rebaseMax times (#1700)", async () => {
  let runs = 0;
  const engine = await boot({
    vars: { ...ENVELOPE_VARS, rebaseRound: 2, rebaseMax: 2 },
    responses: {
      "senior:rebase": () => {
        runs++;
        return { status: "blocked", summary: "git fetch failed: 502 Bad Gateway" };
      },
      "pr.rebase-failure": rebaseFailureWorker(),
    },
  });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertEquals(runs, 0, "precondition: the exhausted budget escalated without an attempt");
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "keep main's API" });
  assertEquals(runs, 2, "the instructed round plus automatic retries must stay within rebaseMax");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("rebaseRound", 2);
});

test("an automatic retry that returns no verdict does not inherit the previous blocked status (#1700)", async () => {
  let runs = 0;
  const engine = await boot({
    vars: ENVELOPE_VARS,
    responses: {
      "senior:rebase": () => {
        runs++;
        return runs === 1 ? { status: "blocked", summary: "git fetch failed: 502 Bad Gateway", question: "network?" } : {};
      },
      "pr.rebase-failure": rebaseFailureWorker(),
    },
  });
  await driveToRebase(engine);
  assertEquals(runs, 2);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait").hasCompletedElements("arm-merge");
  const vars = instanceVars(engine);
  assertEquals(vars.rebaseLastStatus ?? null, null, "the verdict-less retry must not carry the stale status");
  assertEquals(vars.rebaseLastQuestion ?? null, null, "the verdict-less retry must not carry the stale question");
});

test("budget exhaustion after a successful rebase reports the budget, not a stale failure (#1700)", async () => {
  const engine = await boot({
    vars: { ...ENVELOPE_VARS, rebaseMax: 1 },
    responses: {
      "senior:rebase": { status: "rebased", summary: "Rebased onto main cleanly" },
      "pr.rebase-failure": rebaseFailureWorker(),
    },
  });
  await driveToRebase(engine);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "Rebase budget exhausted");
  assert(!q.includes("Rebase failed"), `stale success classified as a failure: ${q}`);
});

// ---------------------------------------------------------------------------
// Dependency pre-check (issue #1367): no dependencies → never park at gw-deps-wait
// ---------------------------------------------------------------------------

test("with no pending dependency the merge loop skips gw-deps-wait and reaches the mergeability wait (#1367)", async () => {
  const engine = await boot({ responses: { "pr.deps-check": { depsPending: false, depsBlockedOn: null } } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("gw-merge-wait").hasCompletedElements("deps-check", "arm-merge");
  assert(!completedElementIds(engine).has("gw-deps-wait"), "gw-deps-wait must not be entered without a pending dependency");
});

test("a pending dependency parks at gw-deps-wait and names the blocker on the instance (#1367)", async () => {
  const engine = await boot();
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-deps-wait");
  assertEquals(instanceVars(engine).depsBlockedOn, "acme/app#99");
});

test("a PR closed and reopened during the merge loop still merges without any deps-cleared message (#1367)", async () => {
  // Routing-level test: no dependency → no deps-cleared is needed; the mergeability wait's timer+probe
  // keeps re-polling while the probe reports `waiting`, and merges once it reports `ready`. (What the
  // real probe/merge worker do with a human-CLOSED PR — abandon it — is pre-existing merge-stage policy
  // this change does not alter; it is covered by those workers' own tests.)
  const engine = await boot({
    responses: {
      "pr.deps-check": { depsPending: false, depsBlockedOn: null },
      "pr.merge-stall-probe": [
        { mergeState: "waiting", failingChecks: 0, failingChecksList: "" },
        { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      ],
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  for (let i = 0; i < 6 && completedElementIds(engine).has("mark-merged") === false; i++) {
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  }
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("attempt-merge", "mark-merged");
});

// ---------------------------------------------------------------------------
// Dead-end base auto-retarget (issue #899)
// ---------------------------------------------------------------------------

test("#899: a dead-end base landed by merge commit is retargeted and re-armed — no human, no replay", async () => {
  let rebases = 0;
  const engine = await boot({
    responses: {
      "pr.merge": [{ mergeStatus: "dead-end-base", deadEndRebase: false, deadEndBase: "feat/x", deadEndRebaseBrief: null }, { mergeStatus: "merged" }],
      "senior:rebase": () => {
        rebases++;
        return { status: "rebased" };
      },
    },
  });
  await driveToAttempt(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assertEquals(rebases, 0, "a merge-commit-landed base needs no replay");
  assertEquals((await engine.searchUserTasks({})).filter((t) => t.elementId === "wait-merge-answer").length, 0);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
});

test("#899: a squash-merged dead-end base replays only the PR's own commits, then re-arms", async () => {
  const prompts: string[] = [];
  const brief = "## Dead-end base: replay only this PR's own commits\n\ngit rebase --onto origin/main origin/feat/x";
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "dead-end-base", deadEndRebase: true, deadEndBase: "feat/x", deadEndRebaseBrief: brief },
      "senior:rebase": (job) => {
        prompts.push(String(job.variables.appendPrompt ?? ""));
        return { status: "rebased" };
      },
    },
  });
  await driveToAttempt(engine);
  assertEquals(prompts.length, 1, "the dead end must dispatch exactly one replay");
  assertStringIncludes(prompts[0], "git rebase --onto origin/main origin/feat/x");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasVariable("deadEndRebaseBrief", null);
  assertEquals((await engine.searchUserTasks({})).filter((t) => t.elementId === "wait-merge-answer").length, 0);
});

test("#899: a dead-end replay honours the rebase budget — exhausted, it classifies with the dead-end context and dispatches no agent", async () => {
  let dispatched = 0;
  let classifiedBase: unknown = null;
  const engine = await boot({
    vars: { rebaseMax: 0 },
    responses: {
      "pr.merge": { mergeStatus: "dead-end-base", deadEndRebase: true, deadEndBase: "feat/x", deadEndRebaseBrief: "replay" },
      "senior:rebase": () => {
        dispatched += 1;
        return { status: "rebased" };
      },
      "pr.rebase-failure": (job) => {
        classifiedBase = job.variables.deadEndBase;
        return { rebaseFailureAction: "escalate", rebaseFailureQuestion: "Dead-end base: budget exhausted." };
      },
    },
  });
  await driveToAttempt(engine);
  assertEquals(dispatched, 0);
  assertEquals(classifiedBase, "feat/x");
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
});

test("#899: a failed dead-end replay escalates with the dead-end question", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "dead-end-base", deadEndRebase: true, deadEndBase: "feat/x", deadEndRebaseBrief: "replay" },
      "senior:rebase": { status: "blocked" },
      "pr.rebase-failure": (job) => ({
        rebaseFailureAction: "escalate",
        rebaseFailureQuestion: `Dead-end base: '${String(job.variables.deadEndBase)}' replay failed.`,
      }),
    },
  });
  await driveToAttempt(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(String(escalation(engine).question ?? ""), "Dead-end base: 'feat/x' replay failed.");
});

// ---------------------------------------------------------------------------
// Finished PR before an agent dispatch (#2089)
// ---------------------------------------------------------------------------

for (const { agent, ready } of [
  { agent: "senior:fix-ci", ready: { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" } },
  { agent: "senior:rebase", ready: { mergeState: "conflict" } },
]) {
  for (const { prGone, end } of [
    { prGone: "merged", end: "mark-merged" },
    { prGone: "closed", end: "MergeAbandoned" },
  ]) {
    test(`a PR already ${prGone} ends the loop without dispatching ${agent} (#2089)`, async () => {
      let dispatched = 0;
      const engine = await boot({
        responses: {
          "pr.liveness-check": { prGone },
          [agent]: () => {
            dispatched++;
            return { status: "fixed" };
          },
        },
      });
      await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
      await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: ready });
      assertEquals(dispatched, 0);
      assertEquals((await engine.searchJobs({})).filter((j) => j.type === agent).length, 0);
      assertEquals((await engine.searchIncidents({})).length, 0);
      assert(completedElementIds(engine).has(end), `expected ${end} to complete`);
      assertEquals((engine.snapshot() as { instances?: { state?: string }[] }).instances?.some((i) => /active/i.test(String(i.state))) ?? false, false);
    });
  }
}

// Issue #2096: a fix-ci / rebase agent whose PR merged (head branch gone) completes as a no-op
// (`status: null`, `prGone: "merged"`). The loop re-arms without an escalation and ends at mark-merged
// once the poller's next signal reaches the liveness gate — no second agent round.
const MERGED_NOOP = { status: null, prGone: "merged", summary: "PR already merged: https://example.test/pr/1", question: null, dependsOn: null, pushed: false };

for (const [agent, signal] of [
  ["senior:fix-ci", { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" }],
  ["senior:rebase", { mergeState: "conflict", failingChecks: 0, failingChecksList: "" }],
] as const) {
  test(`#2096: ${agent} given the merged-PR no-op ends merged with no further round and no escalation`, async () => {
    let agentRounds = 0;
    const escalations: unknown[] = [];
    const engine = await boot({
      responses: {
        [agent]: () => (agentRounds++, MERGED_NOOP),
        "pr.liveness-check": [{ prGone: "" }, { prGone: "merged" }],
        "pr.persist-escalation": (job) => (escalations.push(job.variables), { escalated: true }),
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { ...signal } });
    assertEquals(agentRounds, 1);
    await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { ...signal } });
    assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("mark-merged");
    assertEquals(agentRounds, 1, "no further agent round");
    assertEquals(escalations.length, 0, "no escalation");
  });
}
