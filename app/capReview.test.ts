// Issue #1876 — the round cap limits FIX rounds, not reviews. At the cap the convergence loop used
// to escalate before the last pushed head was ever reviewed (gw-guard → max-rounds sat before the
// only review wait), so the operator decided on an unreviewed head and a `retry:` answer
// re-escalated at once. Now, at the cap, the loop waits (once per head) for the review of the
// current head and then decides: a clean review converges, findings escalate listing them, a review
// timeout escalates saying the head is unreviewed, and a `retry:` answer grants one fix round plus
// the review of whatever it pushed.
//
// These deploy the committed convergence-loop into the WASM engine and drive tokens through it.
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
const READY = "readiness-ready";
const FINDINGS = "Convergence blocked: 1 unresolved thread — https://example.com/o/r/pull/1#discussion_r1";

type Out = Record<string, unknown>;
type Responder = Out | ((job: { variables: Record<string, unknown> }, n: number) => Out);

const DEFAULTS: Record<string, Responder> = {
  "senior:pr-review": { status: "addressed", summary: "pushed a fix" },
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "lock.acquire": { lockGranted: true },
  "lock.release": {},
  "pr.adversarial-triage": { adversarialFindings: "", adversarialMinorCount: 0 },
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha-entry" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true, huskRetries: 0, huskRetry: false, ciRed: false, prGone: "", readinessWaitKey: "" },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
  "pr.review-timeout-reconcile": { reviewFound: false, reviewExtend: false, reviewWaitExtensions: 0 },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.finalize": { finalizeStatus: "converged" },
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
};

const VARS: Record<string, unknown> = {
  prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "https://example.com/o/r/pull/1",
  // Entering the final allowed round: its fix round runs, then the cap applies.
  round: 2, maxRounds: 2,
  reviewWaitTimeout: "PT30M", ackRetryRound: 0, ackRetryMax: 2, advPass: 0, advMax: 0,
  abandonBrief: null, status: null, question: null, summary: null, answer: null, scopePending: false,
  scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null, convergeAckOnly: null,
  reviewStale: null, assessmentPending: null, roundEntryHead: null, huskRetries: 0, progressed: true,
  escalated: null, humanApproval: false, readinessWaitKey: "",
};

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function boot(responses: Record<string, Responder> = {}) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const all = { ...DEFAULTS, ...responses };
  const seen: Record<string, Record<string, unknown>[]> = {};
  for (const [jobType, r] of Object.entries(all)) {
    seen[jobType] = [];
    await engine.registerWorker(jobType, (job) => {
      const j = job as { variables: Record<string, unknown> };
      seen[jobType].push({ ...j.variables });
      return typeof r === "function" ? r(j, seen[jobType].length) : r;
    });
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: VARS });
  return { engine, seen };
}

function done(engine: WasmEngineClient, elementId: string): number {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return (snap.elementStats ?? []).find((s) => s.elementId === elementId)?.completed ?? 0;
}
async function waitingOnReview(engine: WasmEngineClient): Promise<boolean> {
  return (await engine.searchElementInstances({})).some((e) => e.elementId === "gw-review-wait");
}
const ready = (engine: WasmEngineClient) =>
  engine.publishMessage({ name: READY, correlationKey: "o/r#1", variables: { ready: true, detail: "review (COMMENTED)" } });
async function answer(engine: WasmEngineClient, text: string) {
  const tasks = await engine.openUserTasks();
  assertEquals(tasks.length, 1, "exactly one open escalation");
  await engine.completeUserTask(tasks[0].userTaskKey, { answer: text });
}

test("#1876 at the cap an unreviewed head is reviewed first, never escalated straight away", async () => {
  const { engine } = await boot();
  assertEquals(done(engine, "review-round"), 1);
  assertEquals(done(engine, "persist-escalation-maxrounds"), 0, "the cap must not escalate an unreviewed head");
  assert(await waitingOnReview(engine), "parked on the review wait for the final head");
});

test("#1876 cap + clean review of the head converges without asking", async () => {
  const { engine, seen } = await boot();
  await ready(engine);
  assertEquals(done(engine, "review-round"), 1, "no extra fix round past the cap");
  assertEquals(done(engine, "check-converge"), 1);
  assertEquals(done(engine, "persist-converged"), 1);
  assertEquals(seen["pr.persist-escalation"].length, 0, "nothing escalated");
  assertEquals(seen["pr.finalize"][0].round, 2, "the review wait at the cap does not advance the round");
});

test("#1876 cap + review with findings escalates and lists them", async () => {
  const { engine, seen } = await boot({
    "pr.converge-gate": { convergeBlocked: true, convergeBlockReason: FINDINGS, convergeAckOnly: false },
  });
  await ready(engine);
  assertEquals(done(engine, "review-round"), 1);
  assertEquals(done(engine, "persist-escalation-blockedcomments"), 1);
  assertEquals(done(engine, "persist-escalation-maxrounds"), 0);
  const q = String(seen["pr.persist-escalation"][0].question);
  assertStringIncludes(q, "Not converged after 2 rounds"); // keeps the cap-task class (app/capReconcile.ts)
  assertStringIncludes(q, "https://example.com/o/r/pull/1#discussion_r1");
});

test("#1876 cap + review timeout escalates and says the head is unreviewed", async () => {
  const { engine, seen } = await boot();
  await engine.advanceTime(31 * 60_000);
  assertEquals(done(engine, "reconcile-review-timeout"), 1);
  assertEquals(done(engine, "persist-review-stalled"), 1);
  assertEquals(done(engine, "persist-escalation-maxrounds"), 0);
  assertStringIncludes(String(seen["pr.persist-escalation"][0].question), "UNREVIEWED");
});

for (const roundStatus of ["addressed", "waiting"] as const) {
  test(`#1876 a retry: answer at the cap whose round returns ${roundStatus} waits for the head's review before deciding`, async () => {
    const { engine, seen } = await boot({
      "senior:pr-review": (_j, n) => (n === 1 ? { status: "addressed", summary: "fix" } : { status: roundStatus, summary: "round 2" }),
      "pr.converge-gate": (_j, n) =>
        n === 1
          ? { convergeBlocked: true, convergeBlockReason: FINDINGS, convergeAckOnly: false }
          : { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
    });
    await ready(engine);
    assertEquals(seen["pr.persist-escalation"].length, 1, "findings escalated");
    await answer(engine, "retry: fix the thread");
    assertEquals(done(engine, "review-round"), 2, "the retry grants one fix round");
    assertEquals(seen["pr.persist-escalation"].length, 1, "no re-escalation before the head is reviewed");
    assertEquals(done(engine, "persist-escalation-maxrounds"), 0);
    assert(await waitingOnReview(engine), "parked on the review of the retried head");
    await ready(engine);
    assertEquals(done(engine, "review-round"), 2, "no further fix round");
    assertEquals(done(engine, "persist-converged"), 1, "clean review of the retried head converges");
    assertEquals(seen["pr.persist-escalation"].length, 1);
  });
}

test("#1876 the cap review is bounded: a reviewed head at the cap that needs another round escalates max rounds", async () => {
  // An ack-only block after the cap review re-enters a round; that round finds the cap already spent
  // on this head's review and escalates instead of waiting again.
  const { engine } = await boot({
    "pr.converge-gate": { convergeBlocked: true, convergeBlockReason: "ack needed", convergeAckOnly: true },
  });
  await ready(engine);
  assertEquals(done(engine, "review-round"), 2);
  assertEquals(done(engine, "persist-escalation-maxrounds"), 1);
});
