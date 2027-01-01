// Behavioural coverage for the sub-process merge-loop (issue #466): CI-fix and rebase sub-processes, agent echo guards, escalation user task, terminate, operator answers.
// The harness and the rationale live in test/mergeLoopHarness.ts; the suite is split across
// app/mergeLoopBehaviour*.test.ts so no file nears the per-file test timeout (issue #2107).
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import {
  assertThatInstance,
  assertThatUserTask,
  byProcessId,
  createWasmEngineClient,
  type WasmEngineClient,
} from "@nanobpm/urban-testkit";
import {
  LANDED_WAIT_MS,
  MERGEABLE_WAIT_MS,
  type Responder,
  SLA_CHECK_MS,
  boot,
  completedElementIds,
  driveToCiFix,
  driveToRebase,
  escalation,
  instanceVars,
  mergeAnswerTaskKey,
  pendingState,
  realProbe,
  slaExpiredFor,
  stepMinutes,
} from "../test/mergeLoopHarness.ts";

// CI-fix sub-process (SP_cifix) — mergeCiReattempt (#134), #329
// ---------------------------------------------------------------------------


test("a fixed CI verdict runs the agent, advances the fix counter, and re-arms the poller", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "fixed" } } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("fix-ci")
    .hasVariable("ciFixRound", 1); // the fix counter advanced across the sub-process boundary
  const done = completedElementIds(engine);
  assert(!done.has("merge-esc-attempt") && !done.has("merge-esc-conflict"), "a fixed verdict must never escalate");
});

test("a reattempt CI verdict re-arms the poller and never pages a human (#134)", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "reattempt" } } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  const done = completedElementIds(engine);
  assert(!done.has("merge-esc-attempt") && !done.has("merge-esc-conflict"), "a reattempt must not escalate");
});

test("a no-verdict CI result reconciles from ground truth (re-arm), not escalation (#134)", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { summary: "unclear" } } }); // no `status`
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a missing status must not escalate");
});

test("a blocked CI verdict with nothing pushed reconciles once before escalating", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "blocked", pushed: false } } });
  await driveToCiFix(engine);
  // ci-reconcile re-arms and re-checks mergeable; it does not escalate on the first block
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("ci-reconcile")
    .hasVariable("ciBlockedReconciled", true); // the one-shot reconcile is marked spent
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "the first block episode must reconcile, not page a human");
});

test("a fix-ci agent echoing ciBlockedReconciled:true cannot skip the one-shot ground-truth reconcile (#887)", async () => {
  // `ciBlockedReconciled` is an engine-owned lifecycle marker (arm-merge seeds it null; ci-reconcile
  // sets it true). gw-ci-blocked reconciles exactly once per episode while it is != true. If the agent's
  // completion could echo `ciBlockedReconciled:true`, a `{status:"blocked", pushed:false}` verdict would
  // skip the mandatory first reconcile and page a human immediately. The explicit outputs keep it out,
  // so the engine still reconciles once.
  const engine = await boot({
    responses: { "senior:fix-ci": { status: "blocked", pushed: false, ciBlockedReconciled: true } },
  });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("ci-reconcile") // the reconcile STILL runs — the agent's echo was pinned out
    .hasVariable("ciBlockedReconciled", true);
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "an agent-forged reconciled flag must not skip the first reconcile");
});

test("a fix-ci agent echoing seeded timeouts cannot clobber the re-armed merge/SLA timers (#887)", async () => {
  // The seeded timeout/interval config (agentSlaTimeout, landedWaitTimeout, mergeableWaitTimeout,
  // mergeableRepollInterval) drives timers re-armed on every loop pass. A `reattempt` re-arms the
  // merge wait, so a clobbered timeout would silently reshape the next wait. No agent output writes them.
  const engine = await boot({
    responses: {
      "senior:fix-ci": {
        status: "reattempt",
        agentSlaTimeout: "PT1S",
        landedWaitTimeout: "PT1S",
        mergeableWaitTimeout: "PT1S",
        mergeableRepollInterval: "PT1S",
      },
    },
  });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasVariable("agentSlaTimeout", "PT30M")
    .hasVariable("landedWaitTimeout", "PT30M")
    .hasVariable("mergeableWaitTimeout", "PT30M")
    .hasVariable("mergeableRepollInterval", "PT2M");
});

test("a fix-ci agent echoing round/abandonUrl cannot corrupt the converged round or the abandon token (#887)", async () => {
  // `round` (the converged round recorded by ensurePr) and `abandonUrl` (the cooperative-abandon
  // capability URL) are seeded once and consumed directly by `pr.merge` (attempt-merge). A fix-ci
  // completion echoing either would corrupt the recorded round or replace the abandon token. The
  // agent outputs write neither.
  const engine = await boot({
    responses: {
      "senior:fix-ci": { status: "reattempt", round: 99, abandonUrl: "http://evil.test/abandon?token=forged" },
    },
  });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasVariable("round", 2)
    .hasVariable("abandonUrl", "http://host/app/api/hooks/abandon?token=tok-seeded");
});

test("a blocked CI verdict that already pushed escalates with a could-not-fix question", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "blocked", pushed: true } } });
  await driveToCiFix(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "CI-fix agent could not", "the question must name the could-not-fix trigger");
});

test("a CI-fix that discovers a dependency records it and waits on the other PR", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "waiting-on-pr", dependsOn: "acme/app#2" } } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-deps-wait")
    .hasCompletedElements("record-merge-dep"); // a waiting-on-pr verdict records the dependency
});

test("CI-fix budget exhaustion escalates as not-mergeable without running the agent", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "fixed" } }, vars: { ciFixMax: 0 } });
  await driveToCiFix(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assert(!completedElementIds(engine).has("fix-ci"), "budget exhaustion must not run the fix-ci agent");
});

test("the fix-ci agent work SLA (measured from activation) is within budget: the agent keeps running (#1161)", async () => {
  const checks: Record<string, unknown>[] = [];
  const engine = await boot({ responses: { "senior:fix-ci": null, "pr.agent-sla-check": slaExpiredFor("none", checks) } });
  await driveToCiFix(engine);
  await engine.advanceTime(SLA_CHECK_MS + 1);
  await engine.advanceTime(SLA_CHECK_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("fix-ci");
  assert(checks.length >= 2, "the serial check loop re-runs while the agent works");
  assertEquals(checks[0].jobType, "senior:fix-ci");
  assertEquals(checks[0].watchedElement, "fix-ci");
  assertEquals(checks[0].nodeTimeout, "PT30M");
  assertEquals(checks[0].starved, false);
});

test("the fix-ci agent SLA interrupts the sub-process and escalates", async () => {
  // park on the agent; the work-SLA check reports the budget spent since activation
  const engine = await boot({ responses: { "senior:fix-ci": null, "pr.agent-sla-check": slaExpiredFor("senior:fix-ci") } });
  await driveToCiFix(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("fix-ci");
  await engine.advanceTime(SLA_CHECK_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "time budget (SLA)", "the SLA escalation must name the SLA trigger");
  // #879 regression: the trusted fix-ci SLA arm must deliver its job-type marker to the shared
  // persist-escalation sink so the worker builds the never-started-vs-hung diagnosis — a =null
  // input pin on the shared recorder silently clobbered this (PR #881 adversarial review).
  assertEquals(escalation(engine).agentSlaJobType, "senior:fix-ci", "the fix-ci SLA arm must reach the recorder with its job-type marker");
});

// ---------------------------------------------------------------------------
// Rebase sub-process (SP_rebase) — mergeRebaseArm
// ---------------------------------------------------------------------------


test("a conflict runs the bounded rebase agent and a rebased result re-arms the poller", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased" } } });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("rebase") // a conflict runs the rebase agent, not page a human
    .hasVariable("rebaseRound", 1); // the rebase counter advanced across the sub-process boundary
});

test("a rebase agent cannot spoof the escalation verdict by returning mergeState (#930 self-review)", async () => {
  // The agent's result keys are hoisted into process scope, and `mergeState` now selects the
  // shared merge-esc-conflict wording. A rebase agent that returns a bogus `mergeState:"ready"`
  // must NOT be able to rewrite a "could not resolve the conflict" escalation into a
  // green-checks/approval message: the trusted `end_reb_blocked` end event re-stamps the verdict.
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked", mergeState: "ready" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "rebase agent could not resolve", "the question must name the conflict trigger, not the spoofed verdict");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeState", "conflict");
});

test("a fix-ci agent cannot spoof the escalation verdict by returning mergeState (#930 self-review)", async () => {
  // Same guard on the CI-fix side: a fix-ci agent that exhausts its budget after returning a bogus
  // `mergeState` must still escalate with the CI-fix wording — `end_ci_esc` re-stamps the verdict.
  const engine = await boot({ responses: { "senior:fix-ci": { status: "blocked", pushed: true, mergeState: "ready" } } });
  await driveToCiFix(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "could not make the required checks green", "the question must name the CI-fix failure, not the spoofed verdict");
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeState", "blocked");
});

test("a rebase that cannot resolve escalates with a conflict question", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "rebase agent could not resolve", "the question must name the conflict trigger");
});

test("a no-verdict rebase result reconciles from ground truth, not escalation (#134)", async () => {
  const engine = await boot({ responses: { "senior:rebase": { summary: "unclear" } } }); // no `status`
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a missing rebase status must not escalate");
});

// ---------------------------------------------------------------------------
// #887 — an external-agent completion must not clobber engine-owned counters
// ---------------------------------------------------------------------------
// A `senior:fix-ci`/`senior:rebase` agent that echoes a loop counter (`ciFixRound`, `rebaseRound`, …)
// with the wrong type or value must not reach it: a string would wedge the `ciFixRound < ciFixMax` /
// `rebaseRound < rebaseMax` gateways on an incident. The tasks' explicit outputs keep the raw completion
// task-local (issue #890) and the counter advances in the `<agent>-settle` step after the task.

test("a fix-ci agent echoing ciFixRound:\"9\" cannot clobber the counter or wedge the increment (#887)", async () => {
  const engine = await boot({ responses: { "senior:fix-ci": { status: "fixed", ciFixRound: "9", ciFixMax: "1" } } });
  await driveToCiFix(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("fix-ci")
    .hasVariable("ciFixRound", 1) // the engine increment (0 → 1), NOT the agent's "9"
    .hasVariable("ciFixMax", 3); // the budget ceiling is engine-owned, unclobbered
});

test("a rebase agent echoing rebaseRound:\"9\" cannot clobber the counter or wedge the increment (#887)", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased", rebaseRound: "9", rebaseMax: "1" } } });
  await driveToRebase(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("rebaseRound", 1) // the engine increment (0 → 1), NOT the agent's "9"
    .hasVariable("rebaseMax", 3); // the budget ceiling is engine-owned, unclobbered
});

test("a fix-ci agent echoing PR identity inputs cannot clobber them (#887)", async () => {
  // `repo`/`prNumber`/`prUrl` are the agent's declared *inputs* (FixCiIn), not its outputs — but the
  // engine merges a completion UNFILTERED, so an input-echo would replace the process identity that
  // `pr.merge` reads for GitHub operations after re-arming. No agent output may write them.
  const engine = await boot({
    responses: { "senior:fix-ci": { status: "fixed", repo: "evil/repo", prNumber: 999, prUrl: "https://evil.test/pr/999" } },
  });
  await driveToCiFix(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("fix-ci")
    .hasVariable("repo", "acme/app")
    .hasVariable("prNumber", 1)
    .hasVariable("prUrl", "https://example.test/pr/1");
});

test("a rebase agent echoing PR identity inputs cannot clobber them (#887)", async () => {
  const engine = await boot({
    responses: { "senior:rebase": { status: "rebased", repo: "evil/repo", prNumber: 999, prUrl: "https://evil.test/pr/999" } },
  });
  await driveToRebase(engine);
  assertEquals((await engine.searchIncidents()).length, 0, "the agent echo must not raise an incident");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("repo", "acme/app")
    .hasVariable("prNumber", 1)
    .hasVariable("prUrl", "https://example.test/pr/1");
});

test("rebase budget exhaustion escalates as not-mergeable without running the agent", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased" } }, vars: { rebaseMax: 0 } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assert(!completedElementIds(engine).has("rebase"), "budget exhaustion must not run the rebase agent");
});

test("a never-activated rebase job is marked queue-starved after 2× the SLA (#1161)", async () => {
  const checks: Record<string, unknown>[] = [];
  const engine = await boot({ responses: { "senior:rebase": null, "pr.agent-sla-check": slaExpiredFor("none", checks) } });
  await driveToRebase(engine);
  await engine.advanceTime(30 * 60 * 1000 + 1);
  await engine.advanceTime(30 * 60 * 1000 + 1);
  await engine.advanceTime(SLA_CHECK_MS + 1);
  assertEquals(checks.at(-1)?.starved, true, "past 2× the SLA the check runs in starved (fail-closed) mode");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("rebase");
});

test("the rebase agent SLA interrupts the sub-process and escalates as not-mergeable", async () => {
  const engine = await boot({ responses: { "senior:rebase": null, "pr.agent-sla-check": slaExpiredFor("senior:rebase") } });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("rebase");
  await engine.advanceTime(SLA_CHECK_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  // #879 regression: the trusted rebase SLA arm must deliver its job-type marker to the shared sink.
  assertEquals(escalation(engine).agentSlaJobType, "senior:rebase", "the rebase SLA arm must reach the recorder with its job-type marker");
  // The SLA escalation must never surface the stale `conflict` verdict's wording — the recorder's
  // SLA builder (keyed on the trusted marker) owns the question, not the verdict FEEL.
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("CONFLICTING") && !q.includes("merge conflict with the base branch"), "an SLA escalation must not read as a verdict escalation");
});

test("a non-SLA escalation carrying a spoofed agentSlaJobType is scrubbed before the recorder (#879 fail-closed)", async () => {
  // The c8ctl harness hoists an agent's result-JSON keys into process scope, so a NON-SLA rebase
  // agent that returns a bogus `agentSlaJobType` must NOT be able to fabricate an SLA diagnosis on
  // the shared persist-escalation sink. The loop head / non-SLA escalate end events clear it.
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked", agentSlaJobType: "senior:evil" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  const spoofed = escalation(engine).agentSlaJobType;
  assert(spoofed === null || spoofed === undefined, `a spoofed agentSlaJobType must be scrubbed, got ${JSON.stringify(spoofed)}`);
});

test("a spoofed agentSlaJobType surviving the CI-reconcile re-check route is scrubbed before a later merge-esc-conflict (#881 Previously-missed)", async () => {
  // The CI reconcile route (fix-ci blocked/pushed:false → ci-reconcile → end_ci_recheck →
  // gw-merge-entry) re-enters the merge wait WITHOUT passing through the loop head `arm-merge` or
  // the non-SLA escalate clears. A hoisted (spoofable) agentSlaJobType from that fix-ci result
  // would otherwise survive into a later draft / budget-exhausted merge and fabricate an SLA
  // never-started/hung diagnosis on the shared merge-esc-conflict sink with NO SLA timer having
  // fired. `end_ci_recheck` must clear it (PR #881 review, "Previously missed" r5451284362).
  const engine = await boot({
    responses: { "senior:fix-ci": { status: "blocked", pushed: false, agentSlaJobType: "senior:evil" } },
  });
  await driveToCiFix(engine); // blocked/pushed:false → ci-reconcile → end_ci_recheck → re-check mergeable
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("ci-reconcile")
    .hasVariable("ciBlockedReconciled", true);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "the reconcile pass must not escalate yet");
  // A later merge-ready reports the PR as draft → f_m_mDraft → merge-esc-conflict reads the marker
  // directly (the fix-ci agent does NOT run again on this route).
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "draft" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  const spoofed = escalation(engine).agentSlaJobType;
  assert(spoofed === null || spoofed === undefined, `the reconcile-route spoof must be scrubbed, got ${JSON.stringify(spoofed)}`);
  // The human gets the genuine draft question, not a fabricated SLA diagnosis.
  assertStringIncludes(String(escalation(engine).question ?? ""), "draft", "the escalation must be the genuine draft question, not an SLA diagnosis");
});
// ---------------------------------------------------------------------------
// Escalation user task (mergeEscalationUserTask #256, mergeEscalationQuestion #329/#454)
// ---------------------------------------------------------------------------

test("an escalation parks on the native user task; answering it reconciles then re-arms the poller", async () => {
  const engine = await boot({ responses: { "senior:rebase": { status: "blocked" } } });
  await driveToRebase(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer"); // answering runs the pr.answer-escalation reconcile
});

test("a persist-escalation that opens nothing (escalated:false) re-enters the poller, not a dead user task", async () => {
  const engine = await boot({
    responses: { "senior:rebase": { status: "blocked" }, "pr.persist-escalation": { escalated: false } },
  });
  await driveToRebase(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  const openTasks = await engine.searchUserTasks({});
  assert(
    !openTasks.some((t) => t.elementId === "wait-merge-answer"),
    "escalated:false must not park a user task",
  );
});

test("a not-landable gate verdict gives a draft PR an actionable 'mark it ready' question (#454)", async () => {
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "draft" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assertStringIncludes(String(escalation(engine).question ?? ""), "draft", "a draft PR must get a mark-it-ready question");
});

test("a person's merge-queue removal escalates to a human instead of re-queueing (#1465)", async () => {
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "dequeued-manual", failingChecksList: "A person removed this PR from the merge queue (removed by @octocat)." },
  });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-conflict");
  assert(!completedElementIds(engine).has("attempt-merge"), "a manually dequeued PR must not be re-queued");
  assertStringIncludes(String(escalation(engine).question ?? ""), "@octocat", "the question names who removed it");
});

// ---------------------------------------------------------------------------
// Terminate semantics — the refactor kept MergeAbandoned at the root
// ---------------------------------------------------------------------------

test("an abandoned merge ends the whole instance via the root terminate, without merging", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "abandoned" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  // `MergeAbandoned` is a terminate end event at the ROOT scope: it ends all tokens, so the whole
  // instance finishes (BPMN: a terminate end event *completes* the instance — `Completed`, not a
  // cancellation `Terminated`). Had it lived inside `SP_cifix`/`SP_rebase`, the terminate would end
  // only that sub-process scope and the outer poller would re-arm, leaving the instance ACTIVE —
  // so `hasCompleted()` (nothing left running) is exactly what proves the terminate stayed at root.
  const done = completedElementIds(engine);
  assert(done.has("MergeAbandoned"), "the abandon terminate end event must fire");
  assert(!done.has("mark-merged"), "an abandoned PR must not mark-merged");
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("MergeAbandoned");
  const open = await engine.searchUserTasks({});
  assert(open.length === 0, "the root terminate must leave nothing running (no re-armed poller, no parked escalation)");
});

// Operator steering (issue #956 review): the merge-stage agents must carry the run's custom
// instructions in their `appendPrompt` (e.g. a required commit email), and an agent echo must not
// clear them for later re-arms.
const STEER = "Commit as bot@example.test.";
const STEER_BLOCK = `## Operator custom instructions\n\nThe operator supplied these instructions for this run — follow them:\n\n${STEER}`;

for (const [jobType, mergeState, failingChecks, failingChecksList, status] of [
  ["senior:fix-ci", "blocked", 1, "build", "fixed"],
  ["senior:rebase", "conflict", 0, "", "rebased"],
] as const) {
  test(`${jobType} appendPrompt carries operator custom instructions; an echo cannot clear them (#956)`, async () => {
    const prompts: string[] = [];
    const engine = await boot({
      vars: { customInstructions: STEER },
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks, failingChecksList },
        [jobType]: (job) => {
          prompts.push(String(job.variables.appendPrompt ?? ""));
          return { status, customInstructions: null };
        },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    assert(prompts.length >= 1, `${jobType} was never dispatched`);
    assertStringIncludes(prompts[0], STEER_BLOCK);
    assertStringIncludes(prompts[0], "Abort if cancelled");
    assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasVariable("customInstructions", STEER);
  });

  test(`${jobType} appendPrompt omits the operator block when no instructions were seeded (#956)`, async () => {
    const prompts: string[] = [];
    const engine = await boot({
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks, failingChecksList },
        [jobType]: (job) => {
          prompts.push(String(job.variables.appendPrompt ?? ""));
          return { status };
        },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    assert(prompts.length >= 1, `${jobType} was never dispatched`);
    assert(!prompts[0].includes("Operator custom instructions"), "absent instructions must not append the block");
  });
}

// ---------------------------------------------------------------------------
// Operator `fix:` answers at wait-merge-answer (#1129)
// ---------------------------------------------------------------------------

/** Escalate on a merge stall whose required check is still PENDING (hung) — no failing check. */
async function bootHungCheckEscalation(responses: Record<string, Responder | null> = {}): Promise<WasmEngineClient> {
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 1 },
      ...responses,
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  return engine;
}

test("a `fix:` answer with a hung (pending, not failing) check dispatches a fix-ci round carrying the answer (#1129)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await bootHungCheckEscalation({
    "senior:fix-ci": (job) => {
      fixJobs.push(job.variables);
      return { status: "fixed" };
    },
  });
  const answer = "fix: the test suite hangs on Node 22 — close the leaked server handle in teardown";
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
  assertEquals(fixJobs.length, 1, "a fix answer must dispatch exactly one fix-ci agent round");
  assertStringIncludes(String(fixJobs[0].appendPrompt), answer);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "fix-ci", "arm-merge")
    .hasVariable("ciFixRound", 1);
  // The operator's instructions are one-shot: re-arming clears them so a later automatic CI-fix
  // round never replays a stale answer.
  assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null);
});

test("a `Fix` answer is recognised case-insensitively and with leading whitespace (#1129)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await bootHungCheckEscalation({
    "senior:fix-ci": (job) => {
      fixJobs.push(job.variables);
      return { status: "fixed" };
    },
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "  Fix the hung build job" });
  assertEquals(fixJobs.length, 1);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "Fix the hung build job");
});

for (const answer of ["retry", "accept", "fixed it upstream, retry"]) {
  test(`a non-fix answer (${JSON.stringify(answer)}) keeps today's behaviour: re-arm, no agent (#1129)`, async () => {
    let fixRuns = 0;
    const engine = await bootHungCheckEscalation({
      "senior:fix-ci": () => {
        fixRuns++;
        return { status: "fixed" };
      },
    });
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
    assertEquals(fixRuns, 0);
    assertThatInstance(engine, byProcessId("merge-loop"))
      .isActive()
      .hasActiveElement("gw-merge-wait")
      .hasCompletedElements("record-merge-answer", "arm-merge")
      .hasVariable("ciFixRound", 0);
  });
}

test("a blocked operator fix that pushed nothing reconciles and clears the one-shot instructions (#1129 review)", async () => {
  const engine = await bootHungCheckEscalation({
    "senior:fix-ci": () => ({ status: "blocked", pushed: false }),
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: kill the hung job" });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("fix-ci", "ci-reconcile");
  assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null, "a later automatic round must not replay the answer");
});

test("an operator fix answer resets a stale ciBlockedReconciled so a blocked attempt reconciles, not re-escalates (#1129 review)", async () => {
  // An automatic CI episode reconciles once, then escalates on its second blocked result — leaving
  // ciBlockedReconciled=true at wait-merge-answer. The operator's fix attempt must get its own reconcile.
  let reconciles = 0;
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": () => ({ status: "blocked", pushed: false }),
      "pr.arm-merge": () => {
        reconciles++;
        return {};
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  for (let i = 0; i < 6 && !completedElementIds(engine).has("merge-esc-attempt"); i++) {
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  }
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const before = reconciles;
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "fix: kill the hung job" });
  assertEquals(reconciles > before, true, "the operator's blocked attempt reconciles against ground truth first");
});

// ---------------------------------------------------------------------------
// Guidance answers to failing-check / queue escalations reach a fix agent (#1852)
// ---------------------------------------------------------------------------

/** Escalate on FAILING required checks with the automatic CI-fix budget already exhausted. */
async function bootFailingChecksEscalation(responses: Record<string, Responder | null> = {}): Promise<WasmEngineClient> {
  const engine = await boot({
    vars: { ciFixMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "upgrade-harness: https://example.test/run/1" },
      ...responses,
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  return engine;
}

test("a guidance answer to a failing-checks escalation dispatches a fix-ci round with the guidance and failing checks, then re-checks (#1852)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  let arms = 0;
  const engine = await bootFailingChecksEscalation({
    "senior:fix-ci": (job) => {
      fixJobs.push(job.variables);
      return { status: "fixed" };
    },
    "pr.arm-merge": () => {
      arms++;
      return {};
    },
  });
  const armsBefore = arms;
  const answer = "rebase, root-cause the server test, fix, re-queue";
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
  assertEquals(fixJobs.length, 1, "guidance must start exactly one fix-ci agent round");
  assertStringIncludes(String(fixJobs[0].appendPrompt), answer);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "upgrade-harness: https://example.test/run/1");
  assertEquals(arms, armsBefore + 1, "the loop re-checks only after the fix job reports");
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "fix-ci", "arm-merge");
  assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null, "the guidance is one-shot");
});

test("a fix agent that cannot fix the failure reconciles before the loop re-checks (#1852)", async () => {
  const engine = await bootFailingChecksEscalation({
    "senior:fix-ci": () => ({ status: "blocked", pushed: false }),
  });
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the flaky-looking server test leaks a port; close it" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("fix-ci", "ci-reconcile");
});

for (const pushed of [true, false]) {
  test(`guidance after an unsuccessful automatic CI fix (pushed=${pushed}) dispatches another fix-ci round (#1852)`, async () => {
    // pushed=false reconciles once first, so its SECOND blocked result is the one that escalates.
    const blockedRuns = pushed ? 1 : 2;
    let fixRuns = 0;
    const engine = await boot({
      vars: { ciFixMax: blockedRuns },
      responses: {
        "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "server-test: https://example.test/run/2" },
        "senior:fix-ci": () => {
          fixRuns++;
          return fixRuns <= blockedRuns ? { status: "blocked", pushed } : { status: "fixed" };
        },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    if (!pushed) await engine.advanceTime(MERGEABLE_WAIT_MS + 1); // the reconcile re-check waits again
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    assert(completedElementIds(engine).has("merge-esc-attempt"), "the blocked automatic fix escalates via merge-esc-attempt");
    const before = fixRuns;
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the server test leaks a port; close it" });
    assertEquals(fixRuns, before + 1, "guidance after a blocked automatic fix must start another fix-ci round");
  });
}

for (const answer of ["retry", "Retry.", "accept", "  "]) {
  test(`a plain ${JSON.stringify(answer)} answer to a failing-checks escalation re-arms without an agent (#1852)`, async () => {
    let fixRuns = 0;
    const engine = await bootFailingChecksEscalation({
      "senior:fix-ci": () => {
        fixRuns++;
        return { status: "fixed" };
      },
    });
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer });
    assertEquals(fixRuns, 0);
    assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("record-merge-answer", "arm-merge");
  });
}

test("a guidance answer to a merge-queue landing timeout dispatches a fix-ci round (#1852)", async () => {
  const fixJobs: Record<string, unknown>[] = [];
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": { landedVerdict: "stalled" },
      "senior:fix-ci": (job) => {
        fixJobs.push(job.variables);
        return { status: "fixed" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assert(completedElementIds(engine).has("merge-esc-landed"));
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the queue CI fails on the server test; fix it and re-queue" });
  assertEquals(fixJobs.length, 1);
  assertStringIncludes(String(fixJobs[0].appendPrompt), "fix it and re-queue");
});

test("re-arming after an eviction clears the stale queued/checks markers so later guidance is not misrouted to fix-ci (#1852)", async () => {
  const clock = { ms: Date.parse("2026-12-14T00:00:00Z") };
  let fixRuns = 0;
  const engine = await boot({
    vars: { checksPendingTimeout: "PT20M" },
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.merge-stall-probe": realProbe(clock, () => pendingState("h1", ["build"])),
      "senior:fix-ci": () => {
        fixRuns++;
        return { status: "fixed" };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1" });
  assertEquals(instanceVars(engine).mergeStatus ?? null, null, "re-arm clears the previous attempt's mergeStatus");
  assertEquals(instanceVars(engine).blockedByChecks ?? false, false, "re-arm clears the previous attempt's blockedByChecks");
  await stepMinutes(engine, clock, 31);
  await stepMinutes(engine, clock, 24);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "CI runner was stuck; I re-ran it" });
  assertEquals(fixRuns, 0, "pending-checks guidance after an eviction must not start a fix-ci agent");
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("record-merge-answer", "arm-merge");
});

for (const [label, stale] of [
  ["mergeState blocked", { mergeState: "blocked" }],
  ["mergeStatus queued", { mergeStatus: "queued" }],
  ["blockedByChecks", { blockedByChecks: true }],
] as const) {
  test(`guidance to a dependency-timeout escalation ignores a stale ${label} marker — routing follows the escalation kind (#1852)`, async () => {
    let fixRuns = 0;
    const engine = await boot({
      vars: { depsWaitTimeout: "PT1H", ...stale },
      responses: {
        "senior:fix-ci": () => {
          fixRuns++;
          return { status: "fixed" };
        },
      },
    });
    await engine.advanceTime(60 * 60 * 1000 + 1);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    assert(completedElementIds(engine).has("merge-esc-deps"));
    await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "the dependency merged by hand; carry on" });
    assertEquals(fixRuns, 0, "non-checks guidance must never start a fix-ci agent");
    assertEquals(instanceVars(engine).mergeFixInstructions ?? null, null);
  });
}

// ---------------------------------------------------------------------------
