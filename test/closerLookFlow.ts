// Shared engine harness for the convergence-loop closer-look flow tests (issues #1880, #1893, #1930).
// Split out of app/closerLookStaleFlow.test.ts (issue #2107) so the combinatorial retry-state matrix
// runs as several small test files instead of one file that outgrew the per-file timeout.
import { after, describe, test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";
import { assertThatInstance, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

export const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");

export type Output = Record<string, unknown>;
export type Responder = Output | Output[] | ((job: { variables: Record<string, unknown> }) => Output);

export const ALL_JOB_TYPES = [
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

export const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
export const GATE_ASSESS: Output = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, assessorNeeded: true, assessorHead: HEAD, assessorVerdict: "Needs a closer look" };
export const GATE_CLEAR: Output = { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, assessorNeeded: false };
export const APPLY_ESCALATE: Output = { convergeBlocked: true, convergeBlockReason: "security — needs a human", convergeAckOnly: false, operatorFeedbackBrief: "", assessorDecision: "escalate" };

export const DEFAULT_RESPONSES: Record<string, Responder> = {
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

export const DEFAULT_VARS: Record<string, unknown> = {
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

export const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

export async function boot(responses: Record<string, Responder>, vars: Record<string, unknown> = {}): Promise<WasmEngineClient> {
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

export function completions(engine: WasmEngineClient, elementId: string): number {
  const snap = engine.snapshot() as { elementStats?: { elementId: string; completed: number }[] };
  return (snap.elementStats ?? []).find((s) => s.elementId === elementId)?.completed ?? 0;
}
export function instanceVars(engine: WasmEngineClient): Record<string, unknown> {
  const snap = engine.snapshot() as { instances?: { variables?: Record<string, unknown> }[] };
  return snap.instances?.[0]?.variables ?? {};
}
export async function openWaitAnswer(engine: WasmEngineClient): Promise<boolean> {
  return (await engine.searchUserTasks({})).some((t) => t.elementId === "wait-answer");
}


export const SEND_BACK = {
  "pr.converge-gate": [GATE_ASSESS, GATE_CLEAR],
  "senior:closer-look-assess": { closerLookDecision: "send-back", closerLookCategory: "fixable", closerLookReason: "bounded wait missing", closerLookInstruction: "Bound the wait." },
  "pr.apply-closer-look-assessment": { convergeBlocked: true, convergeBlockReason: "Convergence blocked: the closer-look assessor sent abc back for a narrow fix (fixable): Bound the wait.", convergeAckOnly: true, operatorFeedbackBrief: "## narrow fix", assessorDecision: "send-back" },
};
export const CLOSER_LOOK_VARS = ["closerLookDecision", "closerLookCategory", "closerLookReason", "closerLookInstruction", "assessorHead", "assessorVerdict"] as const;

/** Serve every activatable job to quiescence (a fixpoint, no real-time sleep; issue #2107). */
export async function settle(engine: WasmEngineClient): Promise<void> {
  await engine.drain();
}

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
export type StepKind = "husk" | "fault" | "waiting" | "send-back";
export type HeadRead = "same" | "empty" | "changed";
export type Step = [StepKind, HeadRead];
export const NARROW = "## narrow fix";
export const NEW_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
export const WAITING = "\n## Open review threads on the current head\n1. fix it";
export const STEPS: Step[] = (["husk", "fault", "waiting", "send-back"] as const).flatMap((k) =>
  (["same", "empty", "changed"] as const).map((h): Step => [k, h]),
);
export const SEQUENCES: Step[][] = STEPS.flatMap((a) => STEPS.map((b): Step[] => [["send-back", "same"], a, b]));

export interface Expected {
  narrow: boolean;
  waiting: boolean;
}

/** The reference model of the carry-over invariants: what each dispatch after round 1 must see. */
export function expectedBriefs(seq: Step[]): Expected[] {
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

/**
 * Register the retry-state sequences whose first step after the initial send-back is `first`: one
 * shard of the 144-sequence matrix per test file (issue #2107), so no file nears the per-file timeout.
 */
export function registerRetrySequences(first: StepKind): void {
  const shard = SEQUENCES.filter((seq) => seq[1]![0] === first);
  assert(shard.length > 0, `no retry-state sequences start with ${first}`);
  describe(`convergence-loop retry-state sequences starting ${first}`, { concurrency: 16 }, () => {
    for (const seq of shard) {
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
    await settle(engine);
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
    await settle(engine);
    assertEquals(seen.length, expected.length + 1, "the next round ran on the new review");
    assert(seen.at(-1)!.narrow == null, `the narrow-fix brief must not reach the next round; saw ${JSON.stringify(seen.at(-1)!.narrow)}`);
    assert(!seen.at(-1)!.prompt.includes(NARROW), "the narrow-fix instruction must not ride the next round's prompt");
    assert(!seen.at(-1)!.prompt.includes("Open review threads"), "the open-thread brief must not reach the next round");
    // The DSL reads through a booted-app port; `boot` self-references `.engine`, so the client is its own read model.
    assertThatInstance(engine as unknown as Parameters<typeof assertThatInstance>[0], byProcessId("convergence-loop")).hasNoIncident();
  });
}
  });
}
