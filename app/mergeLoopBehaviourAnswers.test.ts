// Behavioural coverage for the sub-process merge-loop (issue #466): dependency waits, conflict answers, pending checks, inbox prefill, rebase-failure classification, retarget, finished PR.
// The harness and the rationale live in test/mergeLoopHarness.ts; the suite is split across
// app/mergeLoopBehaviour*.test.ts so no file nears the per-file test timeout (issue #2107).
import { test } from "node:test";
import { makeHandler as makeRebaseFailure } from "../workers/rebase-failure/worker.ts";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import { inboxContext, prefilledKeys } from "../test/inboxContext.ts";
import {
  assertThatInstance,
  assertThatUserTask,
  byProcessId,
  createWasmEngineClient,
  type WasmEngineClient,
} from "@nanobpm/urban-testkit";
import {
  DEFAULT_VARS,
  LANDED_WAIT_MS,
  MERGEABLE_WAIT_MS,
  type Output,
  type Responder,
  boot,
  completedElementIds,
  driveToAttempt,
  driveToCiFix,
  driveToRebase,
  escalation,
  instanceVars,
  mergeAnswerTaskKey,
  pendingState,
  realProbe,
  stepMinutes,
} from "../test/mergeLoopHarness.ts";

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
