// Issue #1176 — the assessment-aware wait. Once a thread-less "Needs a closer look" verdict has been
// escalated for a head, a later converge-gate pass on that head emits `assessmentPending`; the token
// parks on `gw-assessment-wait` and returns STRAIGHT to `check-converge` — never through an agent
// round — when the poller signals an accept comment, a new head, or a new verdict.

import { after, test } from "node:test";
import { assert } from "#test-assert";
import { readFileSync } from "node:fs";
import { assertThatInstance, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { assessmentTrigger } from "./reviewStage.ts";
import { stewardAssessmentMarker } from "./humanAssessment.ts";
import { afterAssessmentRelease, endAssessmentWait, isSameAssessmentWait } from "./closerLook.ts";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");

type Output = Record<string, unknown>;

const PENDING: Output = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false, assessmentPending: true, reviewWaitCutoff: "2026-12-07T00:00:00Z" };
const CLEAN: Output = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false };

const RESPONSES: Record<string, Output> = {
  "senior:pr-review": { status: "converged", summary: "nothing left" },
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "lock.acquire": { lockGranted: true },
  "lock.release": {},
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha-entry" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true, huskRetries: 0, huskRetry: false, ciRed: false, prGone: "" },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
  "pr.finalize": {},
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
};

const VARS: Record<string, unknown> = {
  prKey: "o/r#1",
  repo: "o/r",
  prNumber: 1,
  prUrl: "https://example.test/pr/1",
  round: 3,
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
  assessmentPending: null,
  roundEntryHead: null,
  huskRetries: 0,
  progressed: true,
  escalated: null,
  humanApproval: false,
};

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

/** Boot a loop whose FIRST gate pass parks on the assessment wait and whose later passes are clean. */
async function bootParked() {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const calls: Record<string, number> = {};
  const all: Record<string, Output> = { ...RESPONSES };
  for (const jobType of [...Object.keys(all), "pr.converge-gate"]) {
    calls[jobType] = 0;
    await engine.registerWorker(jobType, () => {
      calls[jobType]++;
      if (jobType === "pr.converge-gate") return calls[jobType] === 1 ? PENDING : CLEAN;
      return all[jobType];
    });
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: VARS });
  return { engine, calls };
}

function completions(engine: WasmEngineClient, elementId: string): number {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return (snap.elementStats ?? []).find((s) => s.elementId === elementId)?.completed ?? 0;
}

function assertReleasedToGate(engine: WasmEngineClient, calls: Record<string, number>) {
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assert(calls["pr.converge-gate"] === 2, `the gate must re-run once, got ${calls["pr.converge-gate"]}`);
  assert(calls["senior:pr-review"] === 1, `no agent round after the park, got ${calls["senior:pr-review"]}`);
  assert(completions(engine, "wait-assessment") === 1, "the release must come through the assessment wait");
  assert(completions(engine, "liveness-scope") === 1, "the clean re-check must take the converged (scope) path");
}

test("#1176: a same-head assessment pass parks on gw-assessment-wait with no agent round and no escalation", async () => {
  const { engine, calls } = await bootParked();
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assert(calls["pr.converge-gate"] === 1, "the gate ran once");
  assert(calls["senior:pr-review"] === 1, "only the initial round ran");
  assert(calls["pr.persist-escalation"] === 0, "parking must not re-raise an escalation");
  assert(calls["pr.persist-round"] === 0, "parking must not go through the review-round path");
});

for (const trigger of ["assessment accepted 68de21c", "new head 99de21c", "review 42 (COMMENTED)"]) {
  test(`#1176: the assessment wait returns straight to the converge-gate on "${trigger}"`, async () => {
    const { engine, calls } = await bootParked();
    await engine.publishMessage({ name: "readiness-ready", correlationKey: "o/r#1", variables: { ready: true, detail: trigger } });
    assertReleasedToGate(engine, calls);
  });
}

test("#1176: the assessment wait is bounded — the re-check timer returns to the gate, not an agent round", async () => {
  const { engine, calls } = await bootParked();
  await engine.advanceTime(31 * 60_000);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assert(calls["pr.converge-gate"] === 2, "the timer must re-run the gate");
  assert(calls["senior:pr-review"] === 1, "no agent round on the re-check");
});

// ── Poller trigger detection (the publisher side of the three triggers) ─────────────────────────
const H = "68de21c0aaaabbbbccccddddeeeeffff00001111";
const accept = [{ id: 1, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" }];

test("#1176 poller: a new head releases the assessment wait", async () => {
  const t = await assessmentTrigger("o/r", 1, "", H, { readHead: async () => "99de21c0aaaa", readComments: async () => [] });
  assert(t === "new head 99de21c", String(t));
});

test("#1176 poller: an accept comment for the escalated head releases the assessment wait", async () => {
  const t = await assessmentTrigger("o/r", 1, "", H, { readHead: async () => H, readComments: async () => accept });
  assert(t === "assessment accepted 68de21c", String(t));
});

test("#1176 poller: no change (or an unreadable head) keeps waiting", async () => {
  assert((await assessmentTrigger("o/r", 1, "", H, { readHead: async () => H, readComments: async () => [] })) === null);
  assert((await assessmentTrigger("o/r", 1, "", H, { readHead: async () => null, readComments: async () => accept })) === null);
});

test("#1176 poller: a new-head release demotes the awaiting row so the next pass does not re-release", async () => {
  const awaiting = { phase: "awaiting" as const, head: H, jobKey: "7", result: "{}" };
  const t = await assessmentTrigger("o/r", 1, "", awaiting.head, { readHead: async () => "99de21c0aaaa", readComments: async () => [] });
  assert(t !== null);
  const next = afterAssessmentRelease(awaiting, t);
  assert(next !== null && next.phase === "escalated" && next.head === H, JSON.stringify(next));
  assert(next.jobKey === "7" && next.result === "{}", "replay fields must survive for a parking-job redelivery");
  // The poller only releases an 'awaiting' row, so the stale gate's early return can no longer re-trigger.
  assert(afterAssessmentRelease(next, t) === null);
});

test("#1176 poller: an accept release leaves the row for the gate to clear", () => {
  assert(afterAssessmentRelease({ phase: "awaiting", head: H }, "assessment accepted 68de21c") === null);
});

test("#1176 poller: a timer-driven gate re-entry during the trigger read voids the stale release", async () => {
  const sampled = { phase: "awaiting" as const, head: H, jobKey: "7", result: "{}" };
  // While assessmentTrigger awaited GitHub, the re-check timer re-entered the gate (job 8), which demoted the row.
  const t = await assessmentTrigger("o/r", 1, "", sampled.head, { readHead: async () => "99de21c0aaaa", readComments: async () => [] });
  assert(t !== null);
  const afterTimer = endAssessmentWait(sampled, "8");
  assert(!isSameAssessmentWait(sampled, afterTimer), "a demoted row must void the release");
  // ...or re-parked on a fresh assessment wait (new parking job): still not the wait we sampled.
  assert(!isSameAssessmentWait(sampled, { phase: "awaiting", head: H, jobKey: "9", result: "{}" }));
  assert(!isSameAssessmentWait(sampled, null));
  assert(isSameAssessmentWait(sampled, { ...sampled }));
});

test("#1525 poller: a host-granted steward acceptance releases the wait on the poller wakeup (live grants)", async () => {
  const steward = [{ id: 2, body: `nano-assessment: accept 68de21c\n${stewardAssessmentMarker("42")}\n<!-- nano-agent -->`, login: "jwulf", association: "MEMBER", createdAt: "" }];
  const deps = { readHead: async () => H, readComments: async () => steward };
  assert((await assessmentTrigger("o/r", 1, "", H, deps)) === null, "without grants the steward marker grants nothing");
  const t = await assessmentTrigger("o/r", 1, "", H, { ...deps, readGrants: async () => new Map([["42", H]]) });
  assert(t === "assessment accepted 68de21c", String(t));
  const failed = await assessmentTrigger("o/r", 1, "", H, { ...deps, readGrants: async () => { throw new Error("db"); } });
  assert(failed === null, "a grant read failure fails closed");
});
