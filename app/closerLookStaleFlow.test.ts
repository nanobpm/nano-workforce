// Engine-backed coverage for issue #1880: the closer-look assessor's instruction reaches ONLY the
// round it was meant for (and a same-head retry of it), never a later round; and a `waiting` round on
// an already-reviewed head is re-run once with its open threads, then escalated — never parked for a
// review that already landed.
import { after, describe, test } from "node:test";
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

// Combinatorial coverage (issues #1893, #1930): every sequence of two steps after an initial send-back
// round, each step drawn from {husk retry, workspace-fault retry, waiting re-run, send-back} and each
// re-capturing the head as the same head, an empty (failed) read, or a new head. The invariants:
// - a send-back brings the narrow-fix brief to its round, unless that round's head differs from the
//   assessed head;
// - a same-round retry (husk / workspace fault) carries the previous dispatch's briefs over while the
//   head is unchanged (an empty read is unknown, not a change); once the head changes the narrow-fix
//   brief is gone for good;
// - a waiting re-run carries only its open-thread brief, never a stale narrow-fix brief;
// - neither brief ever reaches the next review round.
type StepKind = "husk" | "fault" | "waiting" | "send-back";
type HeadRead = "same" | "empty" | "changed";
type Step = [StepKind, HeadRead];
const NARROW = "## narrow fix";
const NEW_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const WAITING = "\n## Open review threads on the current head\n1. fix it";
const STEPS: Step[] = (["husk", "fault", "waiting", "send-back"] as const).flatMap((k) =>
  (["same", "empty", "changed"] as const).map((h): Step => [k, h]),
);
const SEQUENCES: Step[][] = STEPS.flatMap((a) => STEPS.map((b) => [["send-back", "same"], a, b]));

interface Expected {
  narrow: boolean;
  waiting: boolean;
}

/** The reference model of the carry-over invariants: what each dispatch after round 1 must see. */
function expectedBriefs(seq: Step[]): Expected[] {
  const out: Expected[] = [{ narrow: false, waiting: false }];
  let head = HEAD;
  let fresh = 0;
  let prev: Expected = out[0]!;
  let briefHead: string | null = null; // the head the live narrow-fix brief was assessed for
  for (const [kind, read] of seq) {
    const dispatchHead = head; // the head the triggering dispatch ran on
    const captured = read === "same" ? head : read === "empty" ? "" : `${NEW_HEAD.slice(0, -2)}${String(++fresh).padStart(2, "0")}`;
    if (captured !== "") head = captured;
    const moved = (anchor: string | null): boolean => anchor != null && captured !== "" && captured !== anchor;
    let next: Expected;
    if (kind === "send-back") {
      briefHead = dispatchHead;
      next = { narrow: !moved(briefHead), waiting: false };
    } else if (kind === "waiting") {
      next = { narrow: false, waiting: true };
    } else {
      next = { narrow: prev.narrow && !moved(briefHead), waiting: prev.waiting };
    }
    if (!next.narrow) briefHead = null;
    out.push(next);
    prev = next;
  }
  return out;
}

// Each sequence boots its own engine, so they run concurrently to keep the file well inside the
// per-file test timeout.
describe("convergence-loop retry-state sequences", { concurrency: 16 }, () => {
for (const seq of SEQUENCES) {
  const label = seq.map(([k, h]) => `${k}/${h}`).join(" → ");
  test(`retry-state sequence ${label}: briefs reach only their round and same-head retries`, async () => {
    const expected = expectedBriefs(seq);
    // Head reads: round 1, then one per step (in the same derivation as the model); afterwards the
    // last known head.
    let fresh = 0;
    const captureQueue = [HEAD, ...seq.map(([, h]) => h)];
    let lastKnown = HEAD;
    const seen: { narrow: unknown; prompt: string }[] = [];
    let pending: StepKind | null = null;
    let gateAssess = false;
    const engine = await boot({
      ...SEND_BACK,
      "pr.capture-head": () => {
        const read = captureQueue.length > 0 ? captureQueue.shift()! : "same";
        const next = read === "empty" ? "" : read === "changed" ? `${NEW_HEAD.slice(0, -2)}${String(++fresh).padStart(2, "0")}` : read === "same" ? lastKnown : read;
        if (next !== "") lastKnown = next;
        return { roundEntryHead: next };
      },
      "pr.converge-gate": () => {
        if (!gateAssess) return GATE_CLEAR;
        gateAssess = false;
        return { ...GATE_ASSESS, assessorHead: lastKnown };
      },
      "pr.workspace-fault": { workspaceFaultCount: 1, workspaceFaultHosts: "h", workspaceFaultEscalate: false },
      "pr.progress-check": () => {
        const step = pending;
        pending = null;
        if (step === "husk") return { progressed: false, huskRetries: 1, huskRetry: true };
        if (step === "waiting") return { progressed: false, huskRetries: 0, huskRetry: false, waitingRerun: true, waitingRerunHead: lastKnown, waitingRerunBrief: WAITING };
        return { progressed: true };
      },
      "senior:pr-review": (job) => {
        seen.push({ narrow: job.variables.operatorFeedbackBrief, prompt: String(job.variables.appendPrompt ?? "") });
        const next = seq[seen.length - 1]?.[0]; // the step this dispatch triggers (none after the last)
        if (next === "fault") return { status: "blocked", summary: "no provisioned workspace: AGENT_WORKSPACE unset", question: "" };
        if (next === "send-back") {
          gateAssess = true;
          return { status: "converged", summary: "done" };
        }
        pending = next ?? null;
        if (next === "waiting") return { status: "waiting", summary: "waiting for review" };
        return { status: "addressed", summary: "fixed" };
      },
    }, { ackRetryMax: SEQUENCES[0]!.length + 1 }); // room for every send-back's ack-only round
    await settle();
    assertEquals(seen.length, expected.length, `round 1 and every step's dispatch ran; saw ${seen.length}`);
    expected.forEach((want, i) => {
      if (want.narrow) {
        assertEquals(seen[i]!.narrow, NARROW, `dispatch ${i} must carry the narrow-fix brief`);
        assert(seen[i]!.prompt.includes(NARROW), `dispatch ${i} prompt must include the narrow-fix brief`);
      } else {
        assert(seen[i]!.narrow == null, `dispatch ${i} must not carry the narrow-fix brief; saw ${JSON.stringify(seen[i]!.narrow)}`);
        assert(!seen[i]!.prompt.includes(NARROW), `dispatch ${i} prompt must not include the narrow-fix brief`);
      }
      assertEquals(seen[i]!.prompt.includes("Open review threads on the current head"), want.waiting, `dispatch ${i} open-thread brief presence`);
    });
    // The next review lands: the following round must see neither brief.
    await engine.publishMessage({ name: "readiness-ready", correlationKey: "o/r#1", variables: { ready: true } });
    await settle();
    assertEquals(seen.length, expected.length + 1, "the next round ran on the new review");
    assert(seen.at(-1)!.narrow == null, `the narrow-fix brief must not reach the next round; saw ${JSON.stringify(seen.at(-1)!.narrow)}`);
    assert(!seen.at(-1)!.prompt.includes(NARROW), "the narrow-fix instruction must not ride the next round's prompt");
    assert(!seen.at(-1)!.prompt.includes("Open review threads"), "the open-thread brief must not reach the next round");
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
});
