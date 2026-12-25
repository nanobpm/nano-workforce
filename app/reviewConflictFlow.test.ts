// Issue #2014: the convergence loop's review wait, released by the poller for a merge conflict, runs a
// review round whose prompt carries the conflict brief; released with a conflict escalation, it escalates
// to a human with the poller's question (naming the conflicted files). Runs the committed model on the
// testkit WASM engine with stubbed workers.
import { after, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";
import { assertThatInstance, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");

type Output = Record<string, unknown>;
type Job = { variables: Record<string, unknown> };
type Responder = Output | Output[] | ((job: Job) => Output);

const JOB_TYPES = [
  "senior:pr-review",
  "senior:adversarial-review",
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
  "pr.finalize",
  "pr.persist-escalation",
  "pr.answer-escalation",
] as const;

const DEFAULTS: Record<string, Responder> = {
  "senior:pr-review": { status: "converged", summary: "done" },
  "senior:adversarial-review": { adversarialFindings: "" },
  "lock.acquire": { lockGranted: true },
  "lock.release": {},
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": { scopeRulingsChanged: false },
  "pr.finalize": {},
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
};

const VARS: Record<string, unknown> = {
  prKey: "nanobpm/nano-bpm#1984",
  repo: "nanobpm/nano-bpm",
  prNumber: 1984,
  prUrl: "https://github.com/nanobpm/nano-bpm/pull/1984",
  round: 1,
  maxRounds: 20,
  reviewWaitTimeout: "PT30M",
  ackRetryRound: 0,
  ackRetryMax: 2,
  advPass: 0,
  advMax: 0,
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
  autoMerge: true,
  humanApproval: false,
};


const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function boot(responses: Record<string, Responder>, vars: Record<string, unknown> = {}) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const all = { ...DEFAULTS, ...responses };
  const seen: Record<string, Record<string, unknown>[]> = {};
  for (const jobType of JOB_TYPES) {
    const responder = all[jobType];
    const queue = Array.isArray(responder) ? [...responder] : null;
    seen[jobType] = [];
    await engine.registerWorker(jobType, (job) => {
      seen[jobType].push({ ...(job as Job).variables });
      if (queue) return queue.length > 1 ? queue.shift()! : (queue[0] ?? {});
      if (typeof responder === "function") return responder(job as Job);
      return responder ?? {};
    });
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: { ...VARS, ...vars } });
  return { engine, seen };
}

function completions(engine: WasmEngineClient, elementId: string): number {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return (snap.elementStats ?? []).find((s) => s.elementId === elementId)?.completed ?? 0;
}

const KEY = "nanobpm/nano-bpm#1984";
const waiting = { status: "waiting", summary: "awaiting review" };
const ready = (engine: WasmEngineClient, variables: Record<string, unknown>) =>
  engine.publishMessage({ name: "readiness-ready", correlationKey: KEY, variables: { ready: true, ...variables } });

test("#2014: a conflict release runs a review round whose prompt carries the conflict brief, once", async () => {
  const { engine, seen } = await boot({ "senior:pr-review": waiting });
  assertEquals(seen["senior:pr-review"].length, 1, "round 1 parks on the review wait");
  await ready(engine, { detail: "merge conflict", baseConflictBrief: "\n## This PR conflicts with its base branch\n- `src/a.ts`\n" });
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assertEquals(seen["senior:pr-review"].length, 2, "the conflict release starts one round");
  const brief = String(seen["senior:pr-review"][1].appendPrompt);
  assert(brief.includes("conflicts with its base branch") && brief.includes("src/a.ts"), brief);
  assertEquals(completions(engine, "persist-escalation-conflict"), 0);
  // An ordinary review release afterwards: the brief does not leak into the next round.
  await ready(engine, { detail: "review 9 (COMMENTED)" });
  assertEquals(seen["senior:pr-review"].length, 3);
  assert(!String(seen["senior:pr-review"][2].appendPrompt).includes("conflicts with its base branch"));
});

test("#2014: a conflict escalation release escalates with the poller's question, not a round", async () => {
  const { engine, seen } = await boot({ "senior:pr-review": waiting });
  const question = "This PR still conflicts with its base branch at head abc1234 after 1 automated conflict-resolution round(s). Conflicted files: db/x.sql.";
  await ready(engine, { detail: "merge conflict unresolved", conflictEscalation: question });
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assertEquals(completions(engine, "persist-escalation-conflict"), 1);
  assertEquals(seen["senior:pr-review"].length, 1, "no agent round runs");
  assertEquals(seen["pr.persist-escalation"].at(-1)?.question, question);
  assertEquals((await engine.openUserTasks()).length, 1, "parks on the human escalation");
});

test("#2014: a conflict release at the round cap waits for a review of the resolved head, not escalate", async () => {
  const { engine, seen } = await boot({ "senior:pr-review": [waiting, { status: "addressed", summary: "resolved" }] }, { round: 20, maxRounds: 20 });
  await ready(engine, { detail: "merge conflict", baseConflictBrief: "\n## This PR conflicts with its base branch\n" });
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assertEquals(seen["senior:pr-review"].length, 2, "the conflict round runs");
  assertEquals(seen["pr.persist-escalation"].length, 0, "no cap escalation before the resolved head is reviewed");
  assertEquals((await engine.openUserTasks()).length, 0);
});
