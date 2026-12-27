// Issue #1316: the convergence loop acquires the repo lock before its first round and releases it on
// every terminal path except the merge handoff (where the lock follows the PR into the merge loop and
// is released by pr.mark-merged / abandon / cancel). Executed on the testkit engine.
import { after, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
type Output = Record<string, unknown>;

const BASE: Record<string, Output> = {
  "senior:pr-review": { status: "converged", summary: "done" },
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
  "pr.finalize": {},
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
  "lock.release": {},
};

const VARS = {
  prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "u", round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M",
  ackRetryRound: 0, ackRetryMax: 2, advPass: 0, advMax: 0, abandonBrief: null, status: null, question: null,
  summary: null, answer: null, scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
  convergeAckOnly: null, reviewStale: null, assessmentPending: null, roundEntryHead: null, huskRetries: 0,
  progressed: true, escalated: null, humanApproval: false,
};

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function boot(overrides: Record<string, Output | ((n: number) => Output)>, extraVars: Record<string, unknown> = {}) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const calls: Record<string, number> = {};
  const all = { ...BASE, ...overrides };
  for (const [type, out] of Object.entries(all)) {
    calls[type] = 0;
    await engine.registerWorker(type, () => {
      calls[type]++;
      return typeof out === "function" ? out(calls[type]) : out;
    });
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: { ...VARS, ...extraVars } });
  return { engine, calls };
}

const completed = (engine: WasmEngineClient, id: string) =>
  ((engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] }).elementStats ?? []).find((s) => s.elementId === id)?.completed ?? 0;

test("acquire runs before the first round; a converged terminal releases the lock", async () => {
  const { engine, calls } = await boot({ "lock.acquire": { lockGranted: true }, "pr.finalize": { finalizeStatus: "converged" } });
  assertEquals(calls["lock.acquire"], 1);
  assertEquals(calls["lock.release"], 1, "the converged terminal releases the lock");
  assertEquals(completed(engine, "lock-release-converged"), 1);
  assertEquals(completed(engine, "End"), 1);
});

test("a queued run waits for lock-granted (correlated on prKey) and dispatches no round meanwhile", async () => {
  const { engine, calls } = await boot({ "lock.acquire": (n) => ({ lockGranted: n > 1 }), "pr.finalize": { finalizeStatus: "converged" } });
  assertEquals(calls["senior:pr-review"], 0, "no agent round while waiting for the lock");
  assertEquals(calls["pr.capture-head"], 0);
  await engine.publishMessage({ name: "lock-granted", correlationKey: "o/r#1", variables: { lockGranted: true } });
  assertEquals(calls["lock.acquire"], 2, "the grant re-runs the (idempotent) acquire");
  assert(calls["senior:pr-review"] >= 1);
  assertEquals(completed(engine, "End"), 1);
});

test("the wait is re-checked on a timer so a lost grant never wedges the loop", async () => {
  const { engine, calls } = await boot({ "lock.acquire": (n) => ({ lockGranted: n > 1 }), "pr.finalize": { finalizeStatus: "converged" } });
  await engine.advanceTime(2 * 60_000);
  assertEquals(calls["lock.acquire"], 2);
  assertEquals(completed(engine, "End"), 1);
});

test("the merge handoff keeps the lock held (released later by mark-merged)", async () => {
  const { engine, calls } = await boot({ "lock.acquire": { lockGranted: true }, "pr.finalize": { finalizeStatus: "waiting_deps" } });
  assertEquals(calls["lock.release"], 0);
  assertEquals(completed(engine, "End"), 1);
});

test("a PR merged/closed externally releases the lock on the way to EndPrGone", async () => {
  const { engine, calls } = await boot({ "lock.acquire": { lockGranted: true }, "pr.liveness-check": { prGone: "closed" } });
  assertEquals(calls["lock.release"], 1);
  assertEquals(completed(engine, "EndPrGone"), 1);
});

// Issue #1318: the lock wait is bounded by `lockDrainTimeout`; when it fires a human decides.
const openDrainTasks = async (engine: WasmEngineClient) =>
  (await engine.searchUserTasks({})).filter((t) => t.elementId === "lock-drain-escalation");

test("a lock wait past lockDrainTimeout escalates; keep waiting re-arms the wait and a grant resumes it", async () => {
  let granted = false;
  const { engine, calls } = await boot({ "lock.acquire": () => ({ lockGranted: granted }), "pr.finalize": { finalizeStatus: "converged" } }, { lockDrainTimeout: "PT5M" });
  for (let i = 0; i < 6; i++) await engine.advanceTime(61_000);
  const open = await openDrainTasks(engine);
  assertEquals(open.length, 1, "the drain timer escalates to the human lock-drain task");
  assertEquals(calls["senior:pr-review"], 0, "a timed-out wait dispatches no round");
  await engine.completeUserTask(open[0].userTaskKey, { resolution: "wait" });
  granted = true;
  await engine.publishMessage({ name: "lock-granted", correlationKey: "o/r#1", variables: { lockGranted: true } });
  assert(calls["senior:pr-review"] >= 1, "the re-armed wait resumes on grant");
  assertEquals(completed(engine, "End"), 1);
  assertEquals(completed(engine, "EndLockAbandoned"), 0);
});

test("abandoning at the drain escalation releases the lock and records the abandon before ending", async () => {
  const { engine, calls } = await boot({ "lock.acquire": { lockGranted: false }, "pr.record-pr-abandoned": {} }, { lockDrainTimeout: "PT2M" });
  for (let i = 0; i < 3; i++) await engine.advanceTime(61_000);
  const open = await openDrainTasks(engine);
  assertEquals(open.length, 1);
  await engine.completeUserTask(open[0].userTaskKey, { resolution: "abandon" });
  assertEquals(calls["lock.release"], 1, "the abandoned run leaves the lock queue");
  assertEquals(calls["pr.record-pr-abandoned"], 1, "the abandon is persisted on the PR row");
  assertEquals(calls["senior:pr-review"], 0);
  assertEquals(completed(engine, "EndLockAbandoned"), 1);
});

test("without a seeded lockDrainTimeout the wait falls back to the canonical default", async () => {
  const { engine } = await boot({ "lock.acquire": { lockGranted: false } });
  await engine.advanceTime(5 * 60 * 60_000);
  assertEquals((await openDrainTasks(engine)).length, 0, "not before the default");
  await engine.advanceTime(61 * 60_000);
  assertEquals((await openDrainTasks(engine)).length, 1, "escalates once the default PT6H elapses");
});
