// Engine-backed coverage for the closer-look assessor branch of the convergence loop (issue #1398).
//
// Deploys the committed convergence-loop into the WASM engine and drives the converge-gate's
// `assessorNeeded` route through `assess-closer-look` → `apply-closer-look-assessment` →
// `gw-assessor-outcome`, asserting what the loop DOES: an accept re-checks the gate and converges, a
// send-back re-dispatches the bounded narrow-fix review round, an escalation (security / cap) parks a
// human, a result-less assessor reaches the apply step with blank decision fields (which the apply step
// fails closed on), and the engine-owned variables survive an agent that echoes forged values.
import { after, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";
import { assertThatInstance, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");

type Output = Record<string, unknown>;
type Responder = Output | Output[] | ((job: { variables: Record<string, unknown> }) => Output);

const ALL_JOB_TYPES = [
  "senior:pr-review",
  "lock.acquire",
  "lock.release",
  "pr.issue-claim",
  "pr.capture-head",
  "pr.liveness-check",
  "pr.persist-round",
  "pr.progress-check",
  "pr.converge-gate",
  "senior:scope-classify",
  "pr.scope-rulings",
  "pr.scope-rulings-check",
  "senior:closer-look-assess",
  "pr.apply-closer-look-assessment",
  "pr.finalize",
  "pr.persist-escalation",
  "pr.answer-escalation",
] as const;

const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const GATE_ASSESS: Output = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, assessorNeeded: true, assessorHead: HEAD, assessorVerdict: "Needs a closer look" };
const GATE_CLEAR: Output = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, assessorNeeded: false };
const APPLY_ESCALATE: Output = { convergeBlocked: true, convergeBlockReason: "security — needs a human", convergeAckOnly: false, operatorFeedbackBrief: "", assessorDecision: "escalate" };

const DEFAULT_RESPONSES: Record<string, Responder> = {
  "senior:pr-review": { status: "converged", summary: "done" },
  "lock.acquire": { lockGranted: true },
  "lock.release": {},
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha-entry" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
  "senior:closer-look-assess": { closerLookDecision: "accept", closerLookCategory: "trade-off", closerLookReason: "fine" },
  "pr.finalize": {},
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
};

const DEFAULT_VARS: Record<string, unknown> = {
  prKey: "o/r#1",
  repo: "o/r",
  prNumber: 1,
  prUrl: "https://example.test/pr/1",
  round: 1,
  maxRounds: 20,
  reviewWaitTimeout: "PT30M",
  ackRetryRound: 0,
  ackRetryMax: 2,
  abandonBrief: null,
  status: null,
  question: null,
  summary: null,
  answer: null,
  scopePending: false,
  scopeAnswer: null,
  convergeBlocked: null,
  convergeBlockReason: null,
  convergeAckOnly: null,
  reviewStale: null,
  roundEntryHead: null,
  huskRetries: 0,
  progressed: true,
  escalated: null,
};

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function boot(responses: Record<string, Responder>, vars: Record<string, unknown> = {}): Promise<WasmEngineClient> {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  (engine as unknown as { engine: WasmEngineClient }).engine = engine;
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const all: Record<string, Responder> = { ...DEFAULT_RESPONSES, ...responses };
  for (const jobType of ALL_JOB_TYPES) {
    const responder = all[jobType];
    const queue = Array.isArray(responder) ? [...responder] : null;
    await engine.registerWorker(jobType, (job) => {
      if (queue) return queue.length > 1 ? queue.shift()! : (queue[0] ?? {});
      if (typeof responder === "function") return responder(job as { variables: Record<string, unknown> });
      return (responder as Output | undefined) ?? {};
    });
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: { ...DEFAULT_VARS, ...vars } });
  return engine;
}

function completions(engine: WasmEngineClient, elementId: string): number {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return (snap.elementStats ?? []).find((s) => s.elementId === elementId)?.completed ?? 0;
}
function instanceVars(engine: WasmEngineClient): Record<string, unknown> {
  const snap = engine.snapshot() as { instances?: { variables?: Record<string, unknown> }[] };
  return snap.instances?.[0]?.variables ?? {};
}
async function openWaitAnswer(engine: WasmEngineClient): Promise<boolean> {
  return (await engine.searchUserTasks({})).some((t) => t.elementId === "wait-answer");
}

test("accept → the gate re-checks and the PR converges without a human", async () => {
  const engine = await boot({
    "pr.converge-gate": [GATE_ASSESS, GATE_CLEAR],
    "pr.apply-closer-look-assessment": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, operatorFeedbackBrief: "", assessorDecision: "accept" },
  });
  assertThatInstance(engine, byProcessId("convergence-loop")).hasCompleted().hasNoIncident();
  assertEquals(completions(engine, "assess-closer-look"), 1);
  assertEquals(completions(engine, "check-converge"), 2);
  assertEquals(completions(engine, "review-round"), 1);
  assert(!(await openWaitAnswer(engine)), "an accept must not park a human");
  assert(completions(engine, "persist-converged") === 1, "the PR must finalize as converged");
});

test("send-back → one bounded narrow-fix review round, then convergence", async () => {
  const briefs: unknown[] = [];
  const engine = await boot({
    "pr.converge-gate": [GATE_ASSESS, GATE_CLEAR],
    // The fix round runs on the head the assessor judged (a head change drops the brief, #1880).
    "pr.capture-head": { roundEntryHead: HEAD },
    "pr.apply-closer-look-assessment": { convergeBlocked: true, convergeBlockReason: "sent back", convergeAckOnly: true, operatorFeedbackBrief: "## narrow fix", assessorDecision: "send-back" },
    "senior:pr-review": (job) => {
      briefs.push(job.variables.operatorFeedbackBrief);
      return { status: "converged", summary: "done" };
    },
  });
  assertThatInstance(engine, byProcessId("convergence-loop")).hasCompleted().hasNoIncident();
  assertEquals(completions(engine, "review-round"), 2);
  assert(briefs.includes("## narrow fix"), `the re-dispatched round must carry the narrow instruction; saw ${JSON.stringify(briefs)}`);
  assert(!(await openWaitAnswer(engine)), "a send-back within budget must not park a human");
});

test("send-back with the retry budget exhausted escalates to a human (bounded)", async () => {
  const engine = await boot(
    {
      "pr.converge-gate": GATE_ASSESS,
      "pr.apply-closer-look-assessment": { convergeBlocked: true, convergeBlockReason: "sent back", convergeAckOnly: true, operatorFeedbackBrief: "## narrow fix", assessorDecision: "send-back" },
    },
    { ackRetryMax: 0 },
  );
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assert(await openWaitAnswer(engine), "an exhausted budget must park the human");
  assertEquals(completions(engine, "review-round"), 1);
});

test("security / cap escalation parks a human and runs no fix round", async () => {
  const engine = await boot({ "pr.converge-gate": GATE_ASSESS, "pr.apply-closer-look-assessment": APPLY_ESCALATE });
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assert(await openWaitAnswer(engine), "an escalation must park the human wait-answer");
  assertEquals(completions(engine, "review-round"), 1);
});

test("a superseded run ends side-effect-free: no escalation write, no human park, no fix round", async () => {
  const engine = await boot({
    "pr.converge-gate": GATE_ASSESS,
    "pr.apply-closer-look-assessment": { convergeBlocked: false, convergeBlockReason: "superseded", convergeAckOnly: false, operatorFeedbackBrief: "", assessorDecision: "superseded" },
  });
  assertThatInstance(engine, byProcessId("convergence-loop")).hasCompleted().hasNoIncident();
  assertEquals(completions(engine, "persist-escalation-blockedcomments"), 0);
  assertEquals(completions(engine, "persist-converged"), 0);
  assertEquals(completions(engine, "check-converge"), 1);
  assertEquals(completions(engine, "review-round"), 1);
  assert(!(await openWaitAnswer(engine)), "a superseded run must not park a human");
});

test("an assessor with no result reaches the apply step with blank decision fields (no stale carry-over)", async () => {
  const seen: Record<string, unknown>[] = [];
  const engine = await boot(
    {
      "pr.converge-gate": GATE_ASSESS,
      "senior:closer-look-assess": {},
      "pr.apply-closer-look-assessment": (job) => {
        seen.push(job.variables);
        return APPLY_ESCALATE;
      },
    },
    // A stale decision from an earlier pass must not leak into this one.
    { closerLookDecision: "accept", closerLookCategory: "trade-off", closerLookReason: "old" },
  );
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assertEquals(seen.length, 1);
  assertEquals(seen[0]?.closerLookDecision ?? null, null);
  assertEquals(seen[0]?.closerLookReason ?? null, null);
  assertEquals(seen[0]?.assessorHead, HEAD);
});

test("engine-owned variables are restored even when the assessor echoes forged values", async () => {
  const engine = await boot({
    "pr.converge-gate": GATE_ASSESS,
    "senior:closer-look-assess": { closerLookDecision: "escalate", round: 99, prKey: "evil/x#9", ackRetryMax: 50, autoMerge: true, assessorHead: "f00" },
    "pr.apply-closer-look-assessment": APPLY_ESCALATE,
  });
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  const v = instanceVars(engine);
  assertEquals(v.round, 1);
  assertEquals(v.prKey, "o/r#1");
  assertEquals(v.ackRetryMax, 2);
  assertEquals(v.assessorHead, HEAD);
});

test("scope-state guard fields survive an assessor that echoes forged scope values", async () => {
  const engine = await boot(
    {
      "pr.converge-gate": GATE_ASSESS,
      "senior:closer-look-assess": { closerLookDecision: "escalate", scopeFixRound: "2", scopeAnswer: "forged", scopeAnsweredBy: "evil" },
      "pr.apply-closer-look-assessment": APPLY_ESCALATE,
    },
    { scopeFixRound: 1, scopeAnswer: "real", scopeAnsweredBy: "op" },
  );
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  const v = instanceVars(engine);
  assertEquals(v.scopeFixRound, 1);
  assertEquals(v.scopeAnswer, "real");
  assertEquals(v.scopeAnsweredBy, "op");
});

test("the gate job carries the assessorCapable marker only this (assessor-aware) definition seeds", async () => {
  const seen: unknown[] = [];
  const engine = await boot({
    "pr.converge-gate": (job) => {
      seen.push(job.variables.assessorCapable);
      return GATE_CLEAR;
    },
  });
  assertThatInstance(engine, byProcessId("convergence-loop")).hasCompleted().hasNoIncident();
  assertEquals(seen, [true]);
  // A legacy definition (no f_assessorNeeded arm) never seeds it, so the worker keeps the human path.
  assert(MODEL.includes('<zeebe:input source="=true" target="assessorCapable" />'));
});
