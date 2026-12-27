// Issue #1384: a follow-up whose subject code exists only on an UNMERGED parent PR parks in the
// implement cell (no human task), resumes when the parent merges, and escalates ONCE when the parent
// closes unmerged.
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import { assert, assertEquals } from "#test-assert";
import { createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

const model = (name: string) => ({ name: `${name}.bpmn`, content: readFileSync(`resources/processes/${name}.bpmn`, "utf8"), contentType: "text/xml" });
const vars = (job: unknown): Record<string, unknown> => (job as { variables: Record<string, unknown> }).variables;
const settle = () => new Promise((r) => setTimeout(r, 300));

async function boot(parentStates: string[], extra: Record<string, unknown> = {}) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("implement-cell"), model("prerequisite-wait"), model("human-escalation")]);
  const agentRuns: Record<string, unknown>[] = [];
  const probes: string[] = [];
  const lastAttempts: unknown[] = [];
  await engine.registerWorker("senior:feature", (job) => {
    agentRuns.push(vars(job));
    if (agentRuns.length === 1) return { status: "waiting", blockedOnPr: "o/r#7", summary: "needs o/r#7" };
    return { status: "opened", pr: "o/r#9" };
  });
  await engine.registerWorker("pr.slice-branch", () => ({}));
  await engine.registerWorker("pr.capture-friction", () => ({}));
  await engine.registerWorker("pr.detect-prerequisite", (job) => ({ prerequisitePr: vars(job).blockedOnPr ?? null }));
  await engine.registerWorker("pr.prerequisite-probe", (job) => {
    lastAttempts.push(vars(job).lastAttempt ?? null);
    // Mirror the real probe: the last attempt on a still-open parent settles as `timed_out` and escalates.
    const s0 = parentStates[Math.min(probes.length, parentStates.length - 1)];
    const s = s0 === "open" && vars(job).lastAttempt === true ? "timed_out" : s0;
    probes.push(s);
    if (s === "timed_out") return { prerequisiteState: s, status: "escalated", question: "Parent o/r#7 still open after the wait bound." };
    if (s === "merged") return { prerequisiteState: s, retryNudge: "\n\nparent merged" };
    if (s === "closed") return { prerequisiteState: s, status: "escalated", question: "Parent o/r#7 closed unmerged." };
    return { prerequisiteState: s };
  });
  await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.registerWorker("pr.record-feature-implementing", () => ({}));
  await engine.createInstance({
    processDefinitionId: "implement-cell",
    awaitCompletion: false,
    variables: { task: { id: "t1", prompt: "Build it." }, subjectKey: "o/r#100", agentSlaTimeout: "PT1H", escalationSlaTimeout: "PT1H", status: null, answer: null, question: null, ...extra },
  });
  await settle();
  return { engine, agentRuns, probes, lastAttempts };
}

const escalations = async (engine: WasmEngineClient) => (await engine.openUserTasks()).filter((t) => t.elementId === "escalation");

test("a follow-up on an unmerged parent parks without a human task, and the parent merging resumes it", async () => {
  const { engine, agentRuns, probes } = await boot(["open", "open", "merged"]);
  assertEquals(agentRuns.length, 1, "the agent ran once and is now parked");
  assertEquals((await escalations(engine)).length, 0, "parking opens no human task");
  assertEquals(probes, ["open"]);
  await engine.advanceTime(11 * 60_000);
  await settle();
  assertEquals(agentRuns.length, 1, "still parked while the parent is open");
  await engine.advanceTime(11 * 60_000);
  await settle();
  assertEquals(probes, ["open", "open", "merged"]);
  assertEquals(agentRuns.length, 2, "the parent merging re-dispatched the agent");
  assert(String(agentRuns[1].appendPrompt).includes("parent merged"), "the re-run is told the parent merged");
  assertEquals((await escalations(engine)).length, 0, "no escalation at any point");
});

test("review #1392: the 7-day bound interrupts polling, runs ONE last-attempt probe, escalates once, then stops polling", async () => {
  const { engine, agentRuns, probes, lastAttempts } = await boot(["open"]);
  assertEquals(probes, ["open"]);
  // Keep the parent open, polling every ten minutes, until just before the bound.
  for (let i = 0; i < 6; i++) {
    await engine.advanceTime(24 * 60 * 60_000);
    await settle();
  }
  const before = probes.length;
  assert(before > 1, "the ten-minute loop kept polling while the parent stayed open");
  assert(lastAttempts.every((l) => l !== true), "no last-attempt marker before the bound");
  assertEquals((await escalations(engine)).length, 0, "no escalation before the bound");
  await engine.advanceTime(24 * 60 * 60_000 + 60_000);
  await settle();
  assertEquals(lastAttempts.filter((l) => l === true).length, 1, "exactly one last-attempt probe, carrying lastAttempt: true");
  assertEquals(lastAttempts[lastAttempts.length - 1], true, "the last-attempt probe is the final probe");
  assertEquals(probes[probes.length - 1], "timed_out");
  assertEquals((await escalations(engine)).length, 1, "exactly one escalation for the timed-out parent");
  const after = probes.length;
  await engine.advanceTime(60 * 60_000 - 120_000); // stay inside the escalation SLA
  await settle();
  assertEquals(probes.length, after, "the boundary interrupted the polling loop: no probe after the bound");
  assertEquals(agentRuns.length, 1, "the agent is not re-run before the human answers");
});

test("the parent closing unmerged escalates exactly once", async () => {
  const { engine, agentRuns, probes } = await boot(["closed"]);
  const open = await escalations(engine);
  assertEquals(open.length, 1, "one escalation for the closed parent");
  assertEquals(probes, ["closed"]);
  assertEquals(agentRuns.length, 1);
});

test("review #1392: an epic slice (noPark) never parks under the plan's repo lock — it escalates as before", async () => {
  const { engine, agentRuns, probes } = await boot(["open"], { noPark: true });
  assertEquals(probes, [], "no prerequisite-wait park for an epic slice");
  assertEquals(agentRuns.length, 1);
  assertEquals((await escalations(engine)).length, 1, "the prerequisite question reaches a human");
});

test("plan-fanout's implement-cell call opts epic slices out of parking", () => {
  const xml = readFileSync("resources/processes/plan-fanout.bpmn", "utf8");
  assert(xml.includes('<zeebe:input source="=true" target="noPark" />'), "plan-fanout must pass noPark=true");
});

test("an ordinary escalation without a prerequisite PR still reaches a human", async () => {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("implement-cell"), model("prerequisite-wait"), model("human-escalation")]);
  await engine.registerWorker("senior:feature", () => ({ status: "escalated", question: "Which API?" }));
  for (const t of ["pr.slice-branch", "pr.capture-friction", "pr.record-feature-implementing"]) await engine.registerWorker(t, () => ({}));
  await engine.registerWorker("pr.detect-prerequisite", () => ({ prerequisitePr: null }));
  let probed = false;
  await engine.registerWorker("pr.prerequisite-probe", () => {
    probed = true;
    return { prerequisiteState: "open" };
  });
  await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.createInstance({
    processDefinitionId: "implement-cell",
    awaitCompletion: false,
    variables: { task: { id: "t1", prompt: "x" }, subjectKey: "o/r#1", agentSlaTimeout: "PT1H", escalationSlaTimeout: "PT1H", status: null, answer: null, question: null },
  });
  await settle();
  assertEquals((await escalations(engine)).length, 1);
  assert(!probed, "no park without a prerequisite PR");
});

// Human decision on PR #1392: a 7-day wait must never hold the repo lock. feature.bpmn passes
// `parkInCaller`, so the cell hands the park back; the feature run RELEASES its lock, parks on the
// canonical `prerequisite-wait` process, and re-acquires the lock only once the parent has settled.
async function bootFeature(
  parentStates: string[],
  firstResult: Record<string, unknown> = { status: "waiting", blockedOnPr: "o/r#7", summary: "needs o/r#7" },
  resumeResult: Record<string, unknown> = { status: "opened", pr: "o/r#9" },
  middleResults: Record<string, unknown>[] = [],
) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([model("feature"), model("implement-cell"), model("prerequisite-wait"), model("human-escalation")]);
  const lockLog: string[] = [];
  let held = false;
  const agentRuns: { vars: Record<string, unknown>; lockHeld: boolean }[] = [];
  const probes: { state: string; lockHeld: boolean }[] = [];
  await engine.registerWorker("lock.acquire", () => {
    held = true;
    lockLog.push("acquire");
    return { lockGranted: true };
  });
  await engine.registerWorker("lock.release", (job) => {
    held = false;
    lockLog.push(vars(job).park === true ? "park" : "release");
    return {};
  });
  await engine.registerWorker("senior:feature", (job) => {
    agentRuns.push({ vars: vars(job), lockHeld: held });
    if (agentRuns.length === 1) return firstResult;
    return middleResults[agentRuns.length - 2] ?? resumeResult;
  });
  for (const t of ["pr.slice-branch", "pr.capture-friction", "pr.ensure-base-branch", "pr.record-feature-implementing"]) await engine.registerWorker(t, () => ({}));
  await engine.registerWorker("pr.delivery-precheck", () => ({ deliveryVerdict: "none" }));
  await engine.registerWorker("pr.issue-claim", () => ({ claimOutcome: "unknown", claimHolders: "", issueClaimedByUs: false, claimTakeover: false }));
  await engine.registerWorker("pr.issue-claim-release", () => ({ issueClaimedByUs: false }));
  const recorded: Record<string, unknown>[] = [];
  await engine.registerWorker("pr.record-feature", (job) => (recorded.push(vars(job)), { featureStatus: vars(job).status === "opened" ? "opened" : "blocked", prKey: null }));
  await engine.registerWorker("pr.detect-prerequisite", (job) => ({ prerequisitePr: vars(job).blockedOnPr ?? null }));
  await engine.registerWorker("pr.prerequisite-probe", () => {
    const s = parentStates[Math.min(probes.length, parentStates.length - 1)];
    probes.push({ state: s, lockHeld: held });
    if (s === "merged") return { prerequisiteState: s, retryNudge: "\n\nparent merged" };
    if (s === "closed") return { prerequisiteState: s, status: "escalated", question: "Parent o/r#7 closed unmerged." };
    return { prerequisiteState: s };
  });
  await engine.registerWorker("pr.reconcile-implement", () => ({ reconciled: false, retry: false }));
  await engine.registerWorker("pr.record-feature-escalation", (job) => ({ question: vars(job).question }));
  await engine.createInstance({
    processDefinitionId: "feature",
    awaitCompletion: false,
    variables: {
      featureKey: "o/r#100",
      repo: "o/r",
      task: { id: "t1", prompt: "Build it." },
      baseBranch: "main",
      readinessProbes: null,
      converge: false,
      agentSlaTimeout: "PT1H",
      escalationSlaTimeout: "PT1H",
      status: null,
      answer: null,
      question: null,
    },
  });
  await settle();
  return { engine, agentRuns, probes, lockLog, recorded, isHeld: () => held };
}

test("a feature run parked behind its parent PR holds NO repo lock while it waits, and re-acquires it to resume", async () => {
  const { engine, agentRuns, probes, lockLog, isHeld } = await bootFeature(["open", "open", "merged"]);
  assertEquals(agentRuns.length, 1);
  assert(agentRuns[0].lockHeld, "the first attempt ran under the lock");
  assertEquals(lockLog, ["acquire", "park"], "parking released the lock as a resumable park");
  assert(!isHeld(), "a parked run holds no repo lock");
  assertEquals(probes, [{ state: "open", lockHeld: false }]);
  await engine.advanceTime(11 * 60_000);
  await settle();
  assert(!isHeld(), "still no lock while the parent stays open");
  await engine.advanceTime(11 * 60_000);
  await settle();
  assertEquals(probes.map((p) => p.lockHeld), [false, false, false], "every probe ran with the lock released");
  assertEquals(agentRuns.length, 2, "the parent merging resumed the run");
  assert(agentRuns[1].lockHeld, "the resumed attempt re-acquired the lock first");
  assert(String(agentRuns[1].vars.appendPrompt).includes("parent merged"), "the re-run is told the parent merged");
  assertEquals(lockLog, ["acquire", "park", "acquire", "release"]);
  assertEquals((await escalations(engine)).length, 0);
});

test("review #1392: a LEGACY escalated result whose parent then merges resumes the agent, not a human", async () => {
  const { engine, agentRuns, lockLog } = await bootFeature(["merged"], {
    status: "escalated",
    question: "Blocked until o/r#7 merges",
    blockedOnPr: "o/r#7",
  });
  assertEquals(agentRuns.length, 2, "the merged parent re-dispatched the agent");
  assertEquals((await escalations(engine)).length, 0, "the inherited escalated status/question never reaches a human");
  assertEquals(lockLog, ["acquire", "park", "acquire", "release"]);
});

test("a feature run whose parent closes unmerged escalates once — after re-acquiring the lock, never while parked", async () => {
  const { engine, agentRuns, lockLog } = await bootFeature(["closed"]);
  const open = await escalations(engine);
  assertEquals(open.length, 1, "one escalation for the closed parent");
  assertEquals(agentRuns.length, 1, "the agent is not re-run before the human answers");
  assertEquals(lockLog, ["acquire", "park", "acquire"]);
});

test("review #1392 r8: a merged-parent resume does not inherit the parked attempt's draft PR/result", async () => {
  const { agentRuns, recorded } = await bootFeature(
    ["merged"],
    { status: "waiting", blockedOnPr: "o/r#7", pr: "o/r#55", summary: "draft parked on o/r#7" },
    { status: "opened" },
  );
  assertEquals(agentRuns.length, 2, "the merged parent re-dispatched the agent");
  assertEquals(agentRuns[1].vars.pr ?? null, null, "the resumed agent job does not see the stale draft PR");
  // A resumed `opened` result that omits `pr` is not clean, so it goes to reconciliation instead of
  // being recorded against the parked attempt's stale draft key.
  assert(
    recorded.every((r) => r.pr !== "o/r#55"),
    "a resumed result that omits pr never reuses the parked attempt's key",
  );
});

test("review #1392 r13: an operator's escalation answer survives park + resume, so the question is never re-asked", async () => {
  const { engine, agentRuns } = await bootFeature(
    ["open", "merged"],
    { status: "escalated", question: "Wait for o/r#7 or stack on it?" },
    { status: "opened", pr: "o/r#9" },
    [{ status: "waiting", blockedOnPr: "o/r#7", summary: "waiting on o/r#7 as instructed" }],
  );
  const [task] = await escalations(engine);
  assert(task, "the first attempt escalated to a human");
  await engine.completeUserTask(task.userTaskKey, { resolution: "answer", answer: "Wait for o/r#7 to merge." });
  await settle();
  assertEquals(agentRuns.length, 2, "the answer re-dispatched the agent");
  assertEquals(agentRuns[1].vars.answer, "Wait for o/r#7 to merge.");
  await engine.advanceTime(11 * 60_000);
  await settle();
  assertEquals(agentRuns.length, 3, "the merged parent resumed the parked run");
  assertEquals(agentRuns[2].vars.answer, "Wait for o/r#7 to merge.", "the resumed agent still carries the operator's answer");
  assertEquals((await escalations(engine)).length, 0, "the answered question is never asked again");
});
