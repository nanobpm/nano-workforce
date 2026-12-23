// Engine-backed coverage for issue #1880: the closer-look assessor's instruction reaches ONLY the
// round it was meant for (and a same-head retry of it), never a later round; and a `waiting` round on
// an already-reviewed head is re-run once with its open threads, then escalated — never parked for a
// review that already landed.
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
  "senior:closer-look-assess",
  "pr.apply-closer-look-assessment",
  "pr.finalize",
  "pr.persist-escalation",
  "pr.answer-escalation",
  "pr.workspace-fault",
  "pr.review-timeout-reconcile",
  "senior:adversarial-review",
  "pr.adversarial-triage",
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


const SEND_BACK = {
  "pr.converge-gate": [GATE_ASSESS, GATE_CLEAR],
  "senior:closer-look-assess": { closerLookDecision: "send-back", closerLookCategory: "fixable", closerLookReason: "bounded wait missing", closerLookInstruction: "Bound the wait." },
  "pr.apply-closer-look-assessment": { convergeBlocked: true, convergeBlockReason: "Convergence blocked: the closer-look assessor sent abc back for a narrow fix (fixable): Bound the wait.", convergeAckOnly: true, operatorFeedbackBrief: "## narrow fix", assessorDecision: "send-back" },
};
const CLOSER_LOOK_VARS = ["closerLookDecision", "closerLookCategory", "closerLookReason", "closerLookInstruction", "assessorHead", "assessorVerdict"] as const;

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 25));
}

test("send-back → the fix round pushes → a new review with findings: the next round has no closer-look state", async () => {
  const seen: Record<string, unknown>[] = [];
  const heads = [HEAD, HEAD, "fedcba9876543210fedcba9876543210fedcba98"];
  const engine = await boot({
    ...SEND_BACK,
    "pr.capture-head": () => ({ roundEntryHead: heads.length > 1 ? heads.shift()! : heads[0]! }),
    "senior:pr-review": (job) => {
      seen.push({ ...job.variables });
      // Round 1 converges into the assessor; the send-back round pushes its fix; the next round
      // addresses the new review's findings.
      return seen.length === 1 ? { status: "converged", summary: "done" } : { status: "addressed", summary: "fixed" };
    },
  });
  await settle();
  assertEquals(seen.length, 2, "the send-back round ran and the loop now waits for the new review");
  assertEquals(seen[1]!.closerLookInstruction, "Bound the wait.", "the send-back round sees the assessor's instruction");
  assertEquals(seen[1]!.operatorFeedbackBrief, "## narrow fix");
  // The new Copilot review (with findings) lands on the pushed head.
  await engine.publishMessage({ name: "readiness-ready", correlationKey: "o/r#1", variables: { ready: true } });
  await settle();
  assertEquals(seen.length, 3, "the next round ran on the new review");
  for (const name of CLOSER_LOOK_VARS) {
    assert(seen[2]![name] == null, `${name} must not reach the round after the send-back round; saw ${JSON.stringify(seen[2]![name])}`);
  }
  assert(seen[2]!.operatorFeedbackBrief == null, "the narrow-fix brief must not reach a later round");
  for (const name of ["roundFeedbackBrief", "roundFeedbackHead", "roundWaitingBrief"]) {
    assert(seen[2]![name] == null, `the consumed retry snapshot ${name} must not reach a later round; saw ${JSON.stringify(seen[2]![name])}`);
  }
  assert(!String(seen[2]!.appendPrompt ?? "").includes("## narrow fix"), "the stale instruction must not ride the prompt");
  assert(!String(seen[2]!.convergeBlockReason ?? "").includes("Bound the wait."), "the consumed block reason must not carry the narrow-fix instruction into a later round");
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
  assert(!(await openWaitAnswer(engine)));
});

test("a send-back round retried for the same head after a workspace fault still receives the instruction", async () => {
  const briefs: unknown[] = [];
  const engine = await boot({
    ...SEND_BACK,
    "pr.capture-head": { roundEntryHead: HEAD },
    "pr.workspace-fault": { workspaceFaultCount: 1, workspaceFaultHosts: "h", workspaceFaultEscalate: false },
    "senior:pr-review": (job) => {
      briefs.push(job.variables.operatorFeedbackBrief);
      if (briefs.length === 1) return { status: "converged", summary: "done" };
      if (briefs.length === 2) return { status: "blocked", summary: "no provisioned workspace: AGENT_WORKSPACE unset", question: "" };
      return { status: "converged", summary: "done" };
    },
  });
  await settle();
  assertEquals(briefs.length, 3, `the faulted round is retried; saw ${JSON.stringify(briefs)}`);
  assertEquals(briefs[1], "## narrow fix");
  assertEquals(briefs[2], "## narrow fix", "the retry of the send-back round must still carry its instruction");
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

test("a send-back round retried after a lost worker (husk) still receives the instruction", async () => {
  const briefs: unknown[] = [];
  let checks = 0;
  const engine = await boot({
    ...SEND_BACK,
    "pr.capture-head": { roundEntryHead: HEAD },
    "pr.progress-check": () => (++checks === 1 ? { progressed: false, huskRetries: 1, huskRetry: true } : { progressed: true }),
    "senior:pr-review": (job) => {
      briefs.push(job.variables.operatorFeedbackBrief);
      return briefs.length === 1 ? { status: "converged", summary: "done" } : { status: "addressed", summary: "fixed" };
    },
  });
  await settle();
  assert(briefs.length >= 3, `the husked round is retried; saw ${JSON.stringify(briefs)}`);
  assertEquals(briefs[1], "## narrow fix");
  assertEquals(briefs[2], "## narrow fix", "the husk retry of the send-back round must still carry its instruction");
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

test("waiting on an already-reviewed head with open threads: one re-run with the threads, then an escalation, no review request", async () => {
  const prompts: string[] = [];
  const waitingSnapshots: unknown[] = [];
  const engine = await boot({
    "pr.converge-gate": GATE_CLEAR,
    "senior:pr-review": (job) => {
      prompts.push(String(job.variables.appendPrompt ?? ""));
      waitingSnapshots.push(job.variables.roundWaitingBrief);
      return { status: "waiting", summary: "waiting for review" };
    },
    "pr.progress-check": [
      { progressed: false, huskRetries: 0, huskRetry: false, waitingRerun: true, waitingRerunHead: HEAD, waitingRerunBrief: "\n## Open review threads on the current head\n1. fix it" },
      { progressed: false, huskRetries: 0, huskRetry: false, noProgressReason: "waiting-reviewed-head", noProgressQuestion: "waited twice on a reviewed head" },
    ],
  });
  await settle();
  assertEquals(prompts.length, 2, "exactly one re-run");
  assert(!prompts[0]!.includes("Open review threads"), "the first round carries no re-run brief");
  assert(prompts[1]!.includes("Open review threads on the current head"), "the re-run carries the open threads");
  assert(waitingSnapshots.every((v) => v == null), `no consumed roundWaitingBrief snapshot reaches a round; saw ${JSON.stringify(waitingSnapshots)}`);
  assertEquals(completions(engine, "wait-review"), 0, "no review is requested on the reviewed head");
  assert(await openWaitAnswer(engine), "the second waiting round escalates to a human");
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
});

test("a send-back captured on a DIFFERENT head than the assessed one drops the stale instruction", async () => {
  const seen: Record<string, unknown>[] = [];
  const engine = await boot({
    ...SEND_BACK,
    "pr.capture-head": { roundEntryHead: "fedcba9876543210fedcba9876543210fedcba98" },
    "senior:pr-review": (job) => {
      seen.push({ ...job.variables });
      return seen.length === 1 ? { status: "converged", summary: "done" } : { status: "addressed", summary: "fixed" };
    },
  });
  await settle();
  assert(seen.length >= 2, `the send-back round ran; saw ${seen.length}`);
  assert(seen[1]!.operatorFeedbackBrief == null, "a brief assessed for another head must not reach this head's round");
  assert(!String(seen[1]!.appendPrompt ?? "").includes("## narrow fix"));
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

test("a waiting re-run retried after a lost worker (husk) still receives the open-thread brief", async () => {
  const prompts: string[] = [];
  const engine = await boot({
    "pr.converge-gate": GATE_CLEAR,
    "pr.capture-head": { roundEntryHead: HEAD },
    "senior:pr-review": (job) => {
      prompts.push(String(job.variables.appendPrompt ?? ""));
      return { status: "waiting", summary: "waiting for review" };
    },
    "pr.progress-check": [
      { progressed: false, huskRetries: 0, huskRetry: false, waitingRerun: true, waitingRerunHead: HEAD, waitingRerunBrief: "\n## Open review threads on the current head\n1. fix it" },
      { progressed: false, huskRetries: 1, huskRetry: true },
      { progressed: false, huskRetries: 0, huskRetry: false, noProgressReason: "waiting-reviewed-head", noProgressQuestion: "waited twice" },
    ],
  });
  await settle();
  assertEquals(prompts.length, 3, `re-run + its husk retry; saw ${prompts.length}`);
  assert(prompts[1]!.includes("Open review threads on the current head"));
  assert(prompts[2]!.includes("Open review threads on the current head"), "the husk retry of the re-run keeps the threads");
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
});

test("a send-back retry whose head read fails (empty captured head) keeps the instruction — unknown is not a change", async () => {
  const briefs: unknown[] = [];
  let captures = 0;
  let checks = 0;
  const engine = await boot({
    ...SEND_BACK,
    "pr.capture-head": () => (++captures <= 2 ? { roundEntryHead: HEAD } : { roundEntryHead: "" }),
    "pr.progress-check": () => (++checks === 1 ? { progressed: false, huskRetries: 1, huskRetry: true } : { progressed: true }),
    "senior:pr-review": (job) => {
      briefs.push(job.variables.operatorFeedbackBrief);
      return briefs.length === 1 ? { status: "converged", summary: "done" } : { status: "addressed", summary: "fixed" };
    },
  });
  await settle();
  assert(briefs.length >= 3, `the husked round is retried; saw ${JSON.stringify(briefs)}`);
  assertEquals(briefs[1], "## narrow fix");
  assertEquals(briefs[2], "## narrow fix", "an empty (failed) head read must not discard the saved brief");
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

test("send-back → fix push → adversarial findings back-edge: neither agent sees the stale narrow-fix instruction", async () => {
  const rounds: Record<string, unknown>[] = [];
  const adversary: Record<string, unknown>[] = [];
  const heads = [HEAD, HEAD, "fedcba9876543210fedcba9876543210fedcba98"];
  const engine = await boot(
    {
      ...SEND_BACK,
      "pr.capture-head": () => ({ roundEntryHead: heads.length > 1 ? heads.shift()! : heads[0]! }),
      "senior:pr-review": (job) => {
        rounds.push({ ...job.variables });
        return rounds.length === 1 ? { status: "converged", summary: "done" } : { status: "addressed", summary: "fixed" };
      },
      "senior:adversarial-review": (job) => {
        adversary.push({ ...job.variables });
        return adversary.length === 1 ? { adversarialFindings: "a finding" } : { adversarialFindings: "" };
      },
      "pr.adversarial-triage": (job) => ({ adversarialFindings: job.variables.adversarialFindings ?? "", adversarialMinorCount: 0 }),
    },
    { advMax: 1, advPass: 0 },
  );
  await settle();
  assert(adversary.length >= 1, `the adversarial pass ran; saw ${adversary.length}`);
  assert(rounds.length >= 3, `the findings back-edge re-dispatched the round; saw ${rounds.length}`);
  for (const vars of [adversary[0]!, rounds[2]!]) {
    for (const name of ["roundFeedbackBrief", "roundFeedbackHead", "roundWaitingBrief", "operatorFeedbackBrief"]) {
      assert(vars[name] == null, `${name} must not reach an agent past the send-back round; saw ${JSON.stringify(vars[name])}`);
    }
    assert(!String(vars.convergeBlockReason ?? "").includes("Bound the wait."), "the narrow-fix instruction must not ride convergeBlockReason");
  }
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
});

// Combinatorial coverage (issue #1893): every sequence of two same-round retries (a lost worker / husk,
// or a workspace fault) after a send-back round, each re-capturing the head as the same head, an empty
// (failed) read, or a new head. The narrow-fix brief must reach the send-back round and each retry of
// it only while the head is unchanged (an empty read is unknown, not a change); once the head changes
// it is gone for good, and it never reaches the next review round.
type RetryKind = "husk" | "fault";
type HeadRead = "same" | "empty" | "changed";
const NEW_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const STEPS: [RetryKind, HeadRead][] = (["husk", "fault"] as const).flatMap((k) =>
  (["same", "empty", "changed"] as const).map((h): [RetryKind, HeadRead] => [k, h]),
);
const SEQUENCES: [RetryKind, HeadRead][][] = STEPS.flatMap((a) => STEPS.map((b) => [a, b]));

for (const seq of SEQUENCES) {
  const label = seq.map(([k, h]) => `${k}/${h}`).join(" → ");
  test(`retry-state sequence send-back → ${label}: the brief reaches only its round and same-head retries`, async () => {
    // Head reads: round 1, the send-back round, then one per retry; afterwards the last known head.
    const captureQueue = [HEAD, HEAD, ...seq.map(([, h]) => (h === "same" ? HEAD : h === "empty" ? "" : NEW_HEAD))];
    let lastKnown = HEAD;
    const expected: boolean[] = [false, true];
    let changed = false;
    for (const [, h] of seq) {
      if (h === "changed") changed = true;
      expected.push(!changed);
    }
    const briefs: unknown[] = [];
    let huskPending = false;
    const engine = await boot({
      ...SEND_BACK,
      "pr.capture-head": () => {
        const next = captureQueue.length > 0 ? captureQueue.shift()! : lastKnown;
        if (next !== "") lastKnown = next;
        return { roundEntryHead: next };
      },
      "pr.workspace-fault": { workspaceFaultCount: 1, workspaceFaultHosts: "h", workspaceFaultEscalate: false },
      "pr.progress-check": () => {
        if (!huskPending) return { progressed: true };
        huskPending = false;
        return { progressed: false, huskRetries: 1, huskRetry: true };
      },
      "senior:pr-review": (job) => {
        briefs.push(job.variables.operatorFeedbackBrief);
        const n = briefs.length;
        if (n === 1) return { status: "converged", summary: "done" };
        const next = seq[n - 2]; // the retry this dispatch triggers (none after the last)
        if (next?.[0] === "fault") return { status: "blocked", summary: "no provisioned workspace: AGENT_WORKSPACE unset", question: "" };
        if (next?.[0] === "husk") huskPending = true;
        return { status: "addressed", summary: "fixed" };
      },
    });
    await settle();
    assertEquals(briefs.length, expected.length, `round 1, the send-back round and both retries ran; saw ${JSON.stringify(briefs)}`);
    expected.forEach((want, i) => {
      if (want) assertEquals(briefs[i], "## narrow fix", `dispatch ${i} (same head) must carry the brief`);
      else assert(briefs[i] == null, `dispatch ${i} must not carry the brief; saw ${JSON.stringify(briefs[i])}`);
    });
    // The next review lands: the following round must never see the brief.
    await engine.publishMessage({ name: "readiness-ready", correlationKey: "o/r#1", variables: { ready: true } });
    await settle();
    assertEquals(briefs.length, expected.length + 1, "the next round ran on the new review");
    assert(briefs.at(-1) == null, `the brief must not reach the round after its retries; saw ${JSON.stringify(briefs.at(-1))}`);
    assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  });
}

// Issue #1897: one flow that runs a send-back, an escalation retry and a head change in sequence, and
// asserts each instruction — the assessor's narrow fix and the human's escalation answer — reaches
// exactly one round.
test("send-back → escalation retry → head change: each instruction reaches exactly one round", async () => {
  const seen: Record<string, unknown>[] = [];
  // Round 1, the send-back round and the escalation retry share the assessed head; the retry pushes.
  const heads = [HEAD, HEAD, HEAD, NEW_HEAD];
  const engine = await boot({
    ...SEND_BACK,
    "pr.capture-head": () => ({ roundEntryHead: heads.length > 1 ? heads.shift()! : heads[0]! }),
    "senior:pr-review": (job) => {
      seen.push({ ...job.variables });
      if (seen.length === 1) return { status: "converged", summary: "done" };
      if (seen.length === 2) return { status: "needs_input", summary: "need a ruling", question: "Which bound?" };
      return { status: "addressed", summary: "fixed" };
    },
  });
  await settle();
  assertEquals(seen.length, 2, `round 1 and the send-back round ran; saw ${seen.length}`);
  assertEquals(seen[1]!.operatorFeedbackBrief, "## narrow fix", "the send-back round carries the narrow fix");
  assert(await openWaitAnswer(engine), "the send-back round's escalation waits for a human");

  const task = (await engine.searchUserTasks({})).find((t) => t.elementId === "wait-answer")!;
  await engine.completeUserTask(task.userTaskKey, { answer: "Use PT15M." });
  await settle();
  assertEquals(seen.length, 3, `the escalation retry ran; saw ${seen.length}`);
  assertEquals(seen[2]!.answer, "Use PT15M.", "the escalation retry carries the human's answer");
  assert(seen[2]!.operatorFeedbackBrief == null, `the narrow fix already reached its round; saw ${JSON.stringify(seen[2]!.operatorFeedbackBrief)}`);

  // The retry pushed a new head; the new review lands on it.
  await engine.publishMessage({ name: "readiness-ready", correlationKey: "o/r#1", variables: { ready: true } });
  await settle();
  assertEquals(seen.length, 4, `the round on the new head ran; saw ${seen.length}`);
  const last = seen[3]!;
  assert(last.answer == null, `the consumed answer must not reach a later round; saw ${JSON.stringify(last.answer)}`);
  for (const name of [...CLOSER_LOOK_VARS, "operatorFeedbackBrief", "roundFeedbackBrief", "roundFeedbackHead", "roundWaitingBrief"]) {
    assert(last[name] == null, `${name} must not reach the round on the new head; saw ${JSON.stringify(last[name])}`);
  }
  for (const text of ["## narrow fix", "Use PT15M."]) {
    assert(!String(last.appendPrompt ?? "").includes(text), `the stale instruction ${text} must not ride the prompt`);
  }
  assert(!String(last.convergeBlockReason ?? "").includes("Bound the wait."));
  assertThatInstance(engine, byProcessId("convergence-loop")).isActive().hasNoIncident();
});
