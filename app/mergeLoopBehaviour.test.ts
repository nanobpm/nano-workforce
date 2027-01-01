// Behavioural coverage for the sub-process merge-loop (issue #466): happy paths, mergeable-wait backstop, waiting re-poll, review threads, retry arm, head-current review.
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
  DEFAULT_VARS,
  LANDED_WAIT_MS,
  MERGEABLE_REPOLL_MS,
  MERGEABLE_WAIT_MS,
  REVIEW_REQUEST_WAIT_MS,
  boot,
  completedElementIds,
  driveToAttempt,
  escalation,
  instanceVars,
  mergeAnswerTaskKey,
} from "../test/mergeLoopHarness.ts";

// Happy paths
// ---------------------------------------------------------------------------

test("a ready PR merges and the instance completes via mark-merged", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "merged" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("mark-merged");
});

test("a queued merge parks on the event gateway; the landed message marks it merged", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("eg-landed");
  await engine.publishMessage({ name: "merge-landed", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
});

test("a queued merge that never lands escalates when the landing timeout fires (#556)", async () => {
  // The Mergify wedge: `attempt-merge` classifies the merge `queued` on an ambiguous signal, but the
  // repo never actually enqueued the PR, so `merge-landed` can never be published. Without the timer
  // arm the token would park at `wait-landed` forever (ACTIVE, no incident). The timer bounds it.
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("eg-landed");
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-landed");
  assert(!completedElementIds(engine).has("mark-merged"), "a never-landed queued merge must not mark-merged");
  assertStringIncludes(String(escalation(engine).question ?? ""), "did not land within the merge-queue landing timeout", "the escalation must name the landing-timeout trigger");
});

test("a landing timeout firing on a PR that already MERGED completes merged with no escalation (#933)", async () => {
  // The queue landed the PR, but the timer won the `eg-landed` race before the poller published
  // `merge-landed`. The timeout arm must re-read ground truth and finalize — never escalate a landed PR.
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "queued" }, "pr.landed-probe": { landedVerdict: "landed" } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("landed-probe", "mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a landed PR must never be escalated");
});

test("a landing timeout on a PR evicted from the queue re-arms the merge poller (#933)", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "queued" }, "pr.landed-probe": { landedVerdict: "evicted" } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "an evicted PR re-arms rather than escalating");
});

test("a landing timeout on a PR Mergify still reports QUEUED keeps waiting instead of escalating (#1216)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": { landedVerdict: "queued", landedDetail: "Entered the queue" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("eg-landed");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a still-queued PR must not escalate");
  await engine.publishMessage({ name: "merge-landed", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
});

test("a landing timeout on a PR that LEFT the Mergify queue escalates quoting Mergify's reason (#1216)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": { landedVerdict: "waiting", landedDetail: "Mergify: Left the queue · `formal (tlc)` failed" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(String(escalation(engine).question ?? ""), "Left the queue · `formal (tlc)` failed");
});

test("the landing escalation suggests the PR was never enqueued only when nothing shows it in a queue (#2097)", async () => {
  for (const [landedQueueSeen, suggested] of [[true, false], [false, true], [undefined, true]] as const) {
    const engine = await boot({
      responses: {
        "pr.merge": { mergeStatus: "queued" },
        "pr.landed-probe": { landedVerdict: "waiting", landedDetail: "Mergify said X", ...(landedQueueSeen === undefined ? {} : { landedQueueSeen }) },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
    await engine.advanceTime(LANDED_WAIT_MS + 1);
    const question = String(escalation(engine).question ?? "");
    assertStringIncludes(question, "Mergify said X. ");
    assertStringIncludes(question, "Check its current merge-queue status first");
    assert(question.includes("may not have actually enqueued it") === suggested, `landedQueueSeen=${landedQueueSeen}: ${question}`);
  }
});

test("#1230: a slow merge queue (> 30 min, several landing timeouts) stays queued until it lands — no escalation, no orphan", async () => {
  // Mergify can take well over 30 min. Each timeout re-reads ground truth; while the PR is still
  // queued the wait is re-armed, and when it finally lands the loop completes via mark-merged.
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.landed-probe": [
        { landedVerdict: "queued", landedDetail: "Entered the queue" },
        { landedVerdict: "queued", landedDetail: "Entered the queue" },
        { landedVerdict: "landed", landedDetail: "landed" },
      ],
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  for (let i = 0; i < 2; i++) {
    await engine.advanceTime(LANDED_WAIT_MS + 1);
    assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("eg-landed");
    assert(!completedElementIds(engine).has("mark-merged"), "a still-queued PR must not be marked merged");
  }
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a slow-but-landing queue must never escalate");
});

test("#1230: a PR dequeued while its merge is being confirmed re-arms the merge poller — never marked merged", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("eg-landed");
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasNoIncident().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("mark-merged"), "a dequeued PR must not be marked merged");
  assert(!completedElementIds(engine).has("merge-esc-landed"), "a dequeued PR re-arms rather than escalating");
});

test("#1230: a landing timeout escalates exactly ONCE, naming the PR URL", async () => {
  let escalations = 0;
  const engine = await boot({
    responses: {
      "pr.merge": { mergeStatus: "queued" },
      "pr.persist-escalation": () => {
        escalations++;
        return { escalated: true };
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  // Time passing while the human has not answered must not re-escalate.
  await engine.advanceTime(4 * LANDED_WAIT_MS);
  assertEquals(escalations, 1, "the landing timeout must escalate exactly once");
  assertStringIncludes(String(escalation(engine).question ?? ""), DEFAULT_VARS.prUrl as string, "the escalation must carry the PR URL");
});

test("answering the landing-timeout escalation re-arms the merge poller (#556)", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.advanceTime(LANDED_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "queued it manually, retry" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
});

// ---------------------------------------------------------------------------
// Mergeable-wait bounded-wait backstop (#636) — a stalled poller must never
// wedge the instance at `waiting_merge` forever. The `gw-merge-wait` event-based
// gateway races the poller's `merge-ready` message against a `mergeableWaitTimeout`
// timer; on timeout `merge-stall-probe` re-derives mergeability and the existing
// `gw-mergeable` routes to the correct arm — or, once `mergeStallMax` is exhausted,
// to human escalation.
// ---------------------------------------------------------------------------

test("wait-mergeable races merge-ready against a timer (no bare catch) (#636)", async () => {
  // After the poller arms the merge, the token forks the event-based gateway: it parks at BOTH the
  // `merge-ready` catch and the timeout timer. Before the fix, `wait-mergeable` was a bare catch —
  // no timer sibling — so a dead poller wedged it forever.
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait");
});

test("a dead poller's PR is probed on timeout and advances to merge — never wedges (#636)", async () => {
  // No `merge-ready` is EVER published (the poller is dead). RED (before the fix): the instance sits
  // at `wait-mergeable` forever. GREEN: the timer fires, `merge-stall-probe` re-derives `ready`, and
  // the existing `ready` arm merges the PR.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("merge-stall-probe", "attempt-merge", "mark-merged");
});

test("a CONFLICTING PR whose poller never signalled reaches the rebase arm via the timeout path (#636)", async () => {
  // The incident that motivated #636: a `CONFLICTING`/`DIRTY` PR (base advanced under it) parked at
  // `waiting_merge` because the poller never signalled — the auto-rebase arm was never reached. The
  // timer path re-derives `conflict` and routes it to the bounded rebase agent.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-stall-probe", "rebase") // reached the rebase arm via the timeout path
    .hasVariable("rebaseRound", 1);
});

test("a rebase agent echoing engine-owned timeout state cannot clobber it (#887)", async () => {
  // Same guard class as fix-ci: the rebase agent must not reshape the seeded timers that later loop
  // passes re-arm, nor forge `ciBlockedReconciled`. Drive to the rebase arm via the timeout path with
  // the agent echoing a forged marker and tiny timeouts; the restore must pin the timers.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": {
        status: "rebased",
        ciBlockedReconciled: true,
        agentSlaTimeout: "PT1S",
        landedWaitTimeout: "PT1S",
        mergeableWaitTimeout: "PT1S",
        mergeableRepollInterval: "PT1S",
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("agentSlaTimeout", "PT30M")
    .hasVariable("landedWaitTimeout", "PT30M")
    .hasVariable("mergeableWaitTimeout", "PT30M")
    .hasVariable("mergeableRepollInterval", "PT2M");
  // The forged lifecycle marker was pinned out too (the rebase path never reconciles).
  assert(instanceVars(engine).ciBlockedReconciled !== true, "a rebase agent must not forge ciBlockedReconciled:true");
});

test("a rebase agent echoing round/abandonUrl cannot corrupt the converged round or the abandon token (#887)", async () => {
  // Same guard class as fix-ci: `round`/`abandonUrl` are seeded once and consumed by `pr.merge`
  // after a successful rebase re-arms the poller. The restore must pin both against an agent echo.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased", round: 99, abandonUrl: "http://evil.test/abandon?token=forged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("round", 2)
    .hasVariable("abandonUrl", "http://host/app/api/hooks/abandon?token=tok-seeded");
});

test("a rebase agent echoing abandonBrief cannot corrupt the seeded abort brief (#887 round 5)", async () => {
  // `abandonBrief` feeds the fix-ci/rebase `appendPrompt` input on the NEXT re-arm; a non-string
  // echo would make that later prompt mapping carry a non-string brief. The restore must pin it.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased", abandonBrief: 42 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("abandonBrief", "\n\n---\nAbort if cancelled: curl …");
});

test("a fix-ci agent echoing abandonBrief cannot corrupt the seeded abort brief (#887 round 5)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": { status: "fixed", abandonBrief: 42 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("merge-stall-probe", "fix-ci")
    .hasVariable("abandonBrief", "\n\n---\nAbort if cancelled: curl …");
});

test("a fix-ci agent echoing review-request state cannot clobber the seeded budget or timer (#941 round 4)", async () => {
  // Same guard class as the #887 echoes: `reviewRequestRound`/`reviewRequestMax` bound the
  // head-current review re-request loop (`reviewRequestRound < reviewRequestMax` gates a retry) and
  // `reviewRequestWait` arms its timer. An agent completion echoing `reviewRequestMax: 0` would send
  // the FIRST missing-review verdict straight to a human escalation, and a clobbered
  // `reviewRequestWait` would reshape the wait. No agent output may write any of the four.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": {
        status: "fixed",
        reviewRequestRound: 99,
        reviewRequestMax: 0,
        reviewRequestWait: "PT1S",
        reviewRequest: "unavailable",
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("merge-stall-probe", "fix-ci")
    .hasVariable("reviewRequestRound", 0)
    .hasVariable("reviewRequestMax", 3)
    .hasVariable("reviewRequestWait", "PT10M");
  assert(instanceVars(engine).reviewRequest !== "unavailable", "a fix-ci agent must not forge reviewRequest:unavailable");
});

test("a rebase agent echoing review-request state cannot clobber the seeded budget or timer (#941 round 4)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": {
        status: "rebased",
        reviewRequestRound: 99,
        reviewRequestMax: 0,
        reviewRequestWait: "PT1S",
        reviewRequest: "unavailable",
      },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("reviewRequestRound", 0)
    .hasVariable("reviewRequestMax", 3)
    .hasVariable("reviewRequestWait", "PT10M");
  assert(instanceVars(engine).reviewRequest !== "unavailable", "a rebase agent must not forge reviewRequest:unavailable");
});

test("a blocked PR probed on timeout reaches the CI-fix arm via the timeout path (#636)", async () => {
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "blocked", failingChecks: 1, failingChecksList: "build" },
      "senior:fix-ci": { status: "fixed" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-stall-probe", "fix-ci")
    .hasVariable("ciFixRound", 1);
});

test("the probe advances mergeStallRounds and re-arms within budget (#636)", async () => {
  // A re-derived `conflict` re-arms after the rebase; the stall counter advanced so a still-dead
  // poller cannot loop the probe forever — it is bounded by mergeStallMax.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeStallRounds", 1);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a within-budget stall must NOT escalate");
});

test("the stall-round cap escalates to a human instead of looping forever (#636)", async () => {
  // `mergeStallMax: 0` — escalate on the first stall. The probe runs once, `gw-merge-stall` finds the
  // budget exhausted, and routes to `merge-esc-conflict` → the native `wait-merge-answer` user task
  // rather than re-arming into another timeout round.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  assert(!completedElementIds(engine).has("mark-merged"), "an exhausted stall must not mark-merged");
});

test("an exhausted stall budget re-polls (not escalates) while a behind-base update is pending (#951)", async () => {
  // The probe reports `waiting` + `updatePending: true` (an accepted update-branch still exposes the
  // old head). The remedy's own bounded hold owns liveness, so `gw-merge-stall` must re-poll rather
  // than escalate even with `mergeStallMax` spent.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", updatePending: true, failingChecks: 0, failingChecksList: "" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-mergeable-repoll");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a pending update must not escalate");
});

test("an exhausted stall budget still escalates an ordinary waiting verdict (#951)", async () => {
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", updatePending: false, failingChecks: 0, failingChecksList: "" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
});

test("an exhausted stall budget whose probe re-reads a MERGED PR completes merged — never escalates (#951)", async () => {
  // The probe re-reads PR state and surfaces `ready` for an already-merged PR (a human queued it while
  // the loop waited). Even with the stall budget exhausted, `gw-merge-stall` must route a `ready`
  // re-derivation to `attempt-merge` (whose already-merged short-circuit returns `merged`) rather
  // than opening a "merge-blocked" escalation against a PR that has already landed.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("merge-stall-probe", "attempt-merge", "mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a merged PR must never escalate");
});

// ---------------------------------------------------------------------------
// Async-UNKNOWN "waiting" verdict → bounded re-poll, NOT a human (issue #774)
// ---------------------------------------------------------------------------
// GitHub returns `mergeable=UNKNOWN` transiently while it computes mergeability in the background,
// which `classifyMergeability` maps to `"waiting"`. Before the fix, a `"waiting"` verdict at
// `gw-mergeable` hit the DEFAULT arm and escalated straight to the `wait-merge-answer` human task —
// so a PR whose real state was still settling (e.g. to `"conflict"`, which would auto-fire
// `senior:rebase`) paged a human instead of self-healing. The fix routes `"waiting"` to a bounded
// re-poll (`wait-mergeable-repoll` timer → `merge-stall-probe` → the existing `gw-mergeable` arms),
// bounded by the shared `mergeStallMax` budget, and routes the true DEFAULT to auto-rebase.

test("a 'waiting' (async UNKNOWN) verdict re-polls instead of escalating to a human (#774)", async () => {
  // RED (before the fix): `waiting` → DEFAULT → `merge-esc-conflict` → `wait-merge-answer`. GREEN:
  // `waiting` parks on the re-poll timer; when it fires, `merge-stall-probe` re-derives `ready` and
  // the PR merges — no human ever touched.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      "pr.merge": { mergeStatus: "merged" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "waiting" } });
  // Parks on the bounded re-poll timer — NOT on a human task, NOT escalated.
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-mergeable-repoll");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a waiting verdict must NOT escalate to a human");
  const openTasks = await engine.searchUserTasks({});
  assert(!openTasks.some((t) => t.elementId === "wait-merge-answer"), "a waiting verdict must not park a user task");
  // The timer fires → the probe re-derives ground truth (`ready`) → the PR merges.
  await engine.advanceTime(MERGEABLE_REPOLL_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .hasCompleted()
    .hasNoIncident()
    .hasCompletedElements("wait-mergeable-repoll", "merge-stall-probe", "attempt-merge", "mark-merged");
});

test("a 'waiting' verdict that settles to conflict on re-poll reaches the rebase arm (#774)", async () => {
  // The incident (Magikcraft/nano-bpm#1166): the PR was really CONFLICTING, but GitHub reported
  // UNKNOWN transiently. The re-poll must let it settle to `conflict` → `senior:rebase`, the arm that
  // would have fixed it, rather than paging a human on the transient UNKNOWN.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "" },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "waiting" } });
  await engine.advanceTime(MERGEABLE_REPOLL_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("wait-mergeable-repoll", "merge-stall-probe", "rebase")
    .hasVariable("rebaseRound", 1);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "settling to conflict must rebase, not escalate");
});

test("the 'waiting' re-poll is bounded — exhausting mergeStallMax escalates to a human (#774)", async () => {
  // A permanently-UNKNOWN PR cannot re-poll forever: the re-poll shares the `mergeStallMax` budget.
  // `mergeStallMax: 0` — escalate on the first re-poll. The probe runs once, `gw-merge-stall` finds
  // the budget exhausted, and routes to the human `wait-merge-answer` (last resort, not first).
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      // The probe always emits the full tri-state (a failed read reports reviewThreads: -1) — the
      // escalation wording reads it, so the test payload must carry it.
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "waiting" } });
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "must re-poll before ever escalating");
  await engine.advanceTime(MERGEABLE_REPOLL_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("wait-mergeable-repoll", "merge-stall-probe", "merge-esc-conflict");
});

// ---------------------------------------------------------------------------
// #929 — a DIRTY PR whose required checks are ABSENT (GitHub skips pull_request
// workflows on a conflicting head) must route to the rebase arm, never to the
// misleading "all checks green … needs approval" escalation.
// ---------------------------------------------------------------------------

test("a DIRTY PR with absent required checks reaches SP_rebase via the stall probe (#929)", async () => {
  // The incident (nanobpm/nano-bpm#1444): REST reported mergeable=false/dirty and every
  // declared-required check was ABSENT (GitHub skips CI on a conflicting head), yet the loop
  // escalated "needs approval" twice and never dispatched the rebase. With the classifier fix,
  // the stall probe re-derives `conflict` and the token reaches the rebase agent.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  // The poller's pre-fix verdict was `waiting` (absent required checks outranked DIRTY), so the
  // instance is parked on the mergeable wait when the stall timer fires.
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("merge-stall-probe", "rebase") // the rebase agent ran — SP_rebase was reached
    .hasVariable("rebaseRound", 1);
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "a DIRTY PR must rebase, not escalate 'needs approval'");
  const openTasks = await engine.searchUserTasks({});
  assert(!openTasks.some((t) => t.elementId === "wait-merge-answer"), "no human escalation on the rebase path");
});

test("a stall escalation on a DIRTY PR never claims 'all checks green' — it names the conflict (#929)", async () => {
  // The pre-fix escalation built "all checks green (none failing, none pending)" from
  // `failingChecks = 0 and pendingChecks = 0` — but on a DIRTY head those zeros mean GitHub
  // SKIPPED the required checks, not that they passed. The approval wording must stay gated on a
  // PROBED-and-clear thread count; a DIRTY PR (whose `conflict` verdict is only reachable via the
  // rebase arm) that still lands here keeps the conservative wording instead of the false claim.
  const engine = await boot({
    vars: { mergeStallMax: 0, rebaseMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("all checks green"), "absent/unprobed checks must never read as 'all checks green'");
  assert(!q.includes("required review approval"), "a conflict must never read as a review-approval wait");
  assertStringIncludes(q, "merge conflict", "the conflict escalation must name the conflict");
  // PR #930 review: the verdict alone does not establish that the required checks are ABSENT —
  // a conflicting head can carry successful required checks, and a failed read reports the same
  // zeros — so the escalation may only note that GitHub MAY not have run them, never assert it.
  assert(!q.includes("absent, NOT green"), "the verdict alone never establishes that the required checks are absent");
  assertStringIncludes(q, "may not have run", "the escalation notes the check-skip caveat without asserting it");
});

test("an exhausted-budget merge-group skew escalation quotes the failingChecksList evidence (#1391 review)", async () => {
  const brief = "check-migrations — failed on the merge queue's merge_group commit. Merge or rebase the latest `main`.";
  const engine = await boot({ vars: { ciFixMax: 0 } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "blocked", failingChecks: 1, failingChecksList: brief } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "failing required checks");
  assertStringIncludes(q, brief, "the human must see the merge-group evidence and base-update instructions");
});

test("a conflict-verdict escalation with GREEN required checks still names only the conflict (#930 review)", async () => {
  // The mirror case the review called out: `conflict` with every required check successful. The
  // escalation must not claim the checks are absent or not-green — only the conflict is known.
  const engine = await boot({
    vars: { mergeStallMax: 0, rebaseMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "conflict", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "merge conflict", "the conflict escalation must name the conflict");
  assert(!q.includes("NOT green"), "green required checks must never be described as not-green");
  assert(!q.includes("all checks green"), "the escalation asserts the conflict, not the check state either way");
});

test("a stalled 'waiting' with clear threads and zero checks never asserts the required checks ran (#930 review)", async () => {
  // `waiting` + reviewThreads>0 + failing=0/pending=0 is ambiguous: the required checks may be
  // absent (never ran on a conflicting head) rather than green. The escalation must float both
  // candidates — a conflict whose checks never ran, or a review-approval requirement — and send
  // the human to the PR, never assert "no failing or pending checks" as if the rollup were green.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("all checks green"), "zero counts with clear threads must never claim green checks");
  assert(!q.includes("NO failing or pending checks"), "zero counts do not establish that the required checks ran");
  assert(!q.includes("required review approval is outstanding"), "an ambiguous read must never assert a verified review-approval blocker");
  assertStringIncludes(q, "not verified", "the approval blocker must be floated, not asserted");
  assertStringIncludes(q, "may never have run", "the escalation must allow that the required checks never ran");
});

test("a stalled 'waiting' with unresolved threads reports their count and asks to resolve them (#930 review)", async () => {
  // Absent required checks can yield `waiting` before the thread gate runs; the verified unresolved
  // threads must be surfaced, since resolving a conflict or approving does not clear them.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 2, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "2 unresolved review thread(s)", "the verified thread count must be reported");
  assertStringIncludes(q, "Resolve those conversations", "the operator must be asked to resolve the threads");
  assertStringIncludes(q, "may never have run", "the check state stays unverified");
  assert(!q.includes("all checks green"), "never claim green checks");
});

test("a stall escalation after a FAILED GitHub read says the state could not be read — never a confirmed conflict (#930 review)", async () => {
  // The stall probe's catch maps a failed read to `waiting`, reviewThreads -1, zero checks — the
  // exact payload the pre-fix wording read as a confirmed conflict. The escalation must report an
  // unreadable state and nothing more specific.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "could not be fully read", "a failed read must be named as such");
  assert(!q.includes("CONFLICTING"), "a failed read must never assert a confirmed conflict");
  assert(!q.includes("required review approval"), "a failed read must never assert a review-approval blocker");
});

test("a stall give-up with no remediation attempted never claims a remediation budget was exhausted (#930 review)", async () => {
  for (const mergeState of ["conflict", "blocked"]) {
    const engine = await boot({
      vars: { mergeStallMax: 0 },
      responses: {
        "pr.merge-stall-probe": { mergeState, failingChecks: mergeState === "blocked" ? 1 : 0, failingChecksList: mergeState === "blocked" ? "ci" : "", reviewThreads: 0, pendingChecks: 0 },
      },
    });
    await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
    await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
    const q = String(escalation(engine).question ?? "");
    if (q === "") continue; // routed to a remediation agent rather than the direct give-up
    assert(!/budget|exhausted/.test(q), `${mergeState}: the escalation must not claim an exhausted budget: ${q}`);
  }
});

test("answering 'retry' on a DIRTY PR's escalation re-arms the poller, which re-derives conflict and rebases (#929)", async () => {
  // The incident's second half: a human answered "retry" and the loop re-classified the same way
  // and escalated again — the rebase was never reached. Post-fix the retry re-arms the poller; the
  // next verdict for the still-DIRTY PR is `conflict`, which dispatches the rebase agent.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
      "senior:rebase": { status: "rebased" },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  // The human replies "retry" — the answer reconciles then re-arms the poller.
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "retry" });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // The re-armed poller now classifies the DIRTY PR as `conflict` (absent required checks no
  // longer outrank DIRTY) and the rebase agent is dispatched.
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "conflict" } });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasActiveElement("gw-merge-wait")
    .hasCompletedElements("record-merge-answer", "rebase")
    .hasVariable("rebaseRound", 1);
});

test("an unclassified verdict routes to auto-rebase (DEFAULT), not to a human (#774)", async () => {
  // The DEFAULT arm is a last-resort self-heal, not a page: an unexpected/garbage `mergeState` routes
  // to the bounded rebase agent (which reconciles from ground truth), never straight to a human.
  const engine = await boot({ responses: { "senior:rebase": { status: "rebased" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "bogus" } });
  assertThatInstance(engine, byProcessId("merge-loop"))
    .isActive()
    .hasCompletedElements("rebase")
    .hasVariable("rebaseRound", 1);
  const openTasks = await engine.searchUserTasks({});
  assert(!openTasks.some((t) => t.elementId === "wait-merge-answer"), "the default arm must not page a human");
});

// ---------------------------------------------------------------------------
// BLOCKED by unresolved review threads (issue #921)
// ---------------------------------------------------------------------------
// A PR at MERGEABLE/BLOCKED with all checks green and ≥1 unresolved review thread (branch
// protection `required_conversation_resolution`) used to classify as "waiting": the poller never
// published, the mergeable-wait timer fired, the stall probe re-derived the same "waiting", and
// after the stall budget the escalation read "GitHub never settled this PR's mergeability" — when
// GitHub HAD settled. The `review-threads` verdict now routes to a dedicated escalation that names
// the real cause (and parks the shared `wait-merge-answer` task, whose answer re-arms the poller),
// never to the CI-fix or rebase agents.

test("a 'review-threads' verdict escalates naming the unresolved threads — never 'never settled', never an agent (#921)", async () => {
  const engine = await boot();
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "review-threads", reviewThreads: 2, failingChecks: 0, failingChecksList: "" },
  });
  // The threads arm parks the shared answer task with the thread-specific question…
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasCompletedElements("merge-esc-threads");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "2 unresolved review thread(s)", "the escalation must name the actual blocker and count");
  assert(!q.includes("never settled"), "a settled BLOCKED must never read as 'mergeability never settled'");
  // …and never misroutes to the remediation agents or the generic conflict escalation.
  assert(!completedElementIds(engine).has("fix-ci"), "green checks must not dispatch fix-ci");
  assert(!completedElementIds(engine).has("rebase"), "a threads block must not dispatch rebase");
  assert(!completedElementIds(engine).has("merge-esc-conflict"), "the threads arm has its own escalation");
});

test("answering the review-threads escalation re-arms the merge poller (#921)", async () => {
  // The human resolves the threads on GitHub and replies; the answer re-arms `arm-merge` so the
  // next poll re-derives mergeability — once the threads are gone the verdict flips to `ready` and
  // the merge proceeds (the merge step is thereby gated on zero unresolved threads).
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "merged" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({
    name: "merge-ready",
    correlationKey: "pr-1",
    variables: { mergeState: "review-threads", reviewThreads: 1, failingChecks: 0 },
  });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  await engine.completeUserTask(await mergeAnswerTaskKey(engine), { answer: "resolved the threads" });
  // Re-armed at the poller wait — not merged yet (the poller must re-derive)…
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // …then the re-derived ready verdict lands the merge with no human in the loop.
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready", reviewThreads: 0 } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasNoIncident().hasCompletedElements("attempt-merge", "mark-merged");
});

test("a stalled probe that re-derives 'review-threads' routes to the threads arm, not the re-poll loop (#921)", async () => {
  // The poller-dead path: the mergeable-wait timer fires, the stall probe re-derives ground truth,
  // and a `review-threads` verdict takes the same dedicated arm a live poller message would.
  const engine = await boot({
    responses: {
      "pr.merge-stall-probe": { mergeState: "review-threads", failingChecks: 0, failingChecksList: "", reviewThreads: 3 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-threads");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "3 unresolved review thread(s)", "the probe path must carry the thread count into the question");
  assert(!completedElementIds(engine).has("wait-mergeable-repoll"), "a settled review-threads verdict must not re-poll");
});

test("a stall-budget exhaustion on a settled BLOCKED with zero threads names the review requirement, not 'never settled' (#921)", async () => {
  // GitHub settled: MERGEABLE/BLOCKED, checks green (none failing, none pending), every thread
  // resolved — the block is a required human review approval. The probe reports `waiting` (the
  // conservative verdict) with the probed counts, and the exhausted-budget escalation must name
  // THAT cause.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "required review approval", "a settled BLOCKED with clear threads must name the review requirement");
  assert(!q.includes("never settled"), "a settled BLOCKED must never read as 'mergeability never settled'");
});

test("a stall-budget exhaustion with checks still pending must NOT claim a verified review-approval blocker (PR #922 review)", async () => {
  // Zero failing checks + zero unresolved threads, but a check is still queued/running: the BLOCKED
  // cause is undetermined (the pending run may come back red), so the escalation must NOT assert
  // "all checks green … required review approval" — it keeps the conservative unsettled wording.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 1 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-stall-probe", "merge-esc-conflict");
  const q = String(escalation(engine).question ?? "");
  assert(!q.includes("required review approval"), "a pending check must never read as a verified review-approval block");
  assertStringIncludes(q, "never settled", "an undetermined BLOCKED keeps the conservative unsettled wording");
});

test("the 'never settled' question is reserved for a genuinely unreadable/unsettled mergeability (#921)", async () => {
  // mergeStallMax: 0 + a probe that still reads `waiting` with NOTHING probed (reviewThreads -1,
  // checks unenumerable) — GitHub genuinely never settled (or the state could not be read). Only
  // this case keeps the original message.
  const engine = await boot({
    vars: { mergeStallMax: 0 },
    responses: {
      "pr.merge-stall-probe": { mergeState: "waiting", failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0 },
    },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.advanceTime(MERGEABLE_WAIT_MS + 1);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(
    String(escalation(engine).question ?? ""),
    "could not be fully read",
    "a genuinely unsettled/unreadable mergeability names the unreadable state",
  );
});

test("an evicted queued merge re-arms the poller rather than completing", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1" });
  // back at the poller's wait, not merged
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("mark-merged"), "an evicted merge must not mark-merged");
});

test("an eviction reports the truthful mergeStatus (dequeued:<reason>), never a stale `queued` (#1465)", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "queued" } } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertEquals(instanceVars(engine).mergeStatus, "queued");
  await engine.publishMessage({ name: "merge-evicted", correlationKey: "pr-1", variables: { mergeStatus: "dequeued:failed_checks" } });
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  // The re-arm (arm-merge) clears the attempt's status (#1853), so the stale `queued` never survives.
  assertEquals(instanceVars(engine).mergeStatus === "queued", false);
});

// ---------------------------------------------------------------------------
// Transient-retry arm (mergeRetryArm, #334)
// ---------------------------------------------------------------------------

test("a transient retry re-arms the poller within budget and advances the retry counter only on retry", async () => {
  const engine = await boot({ responses: { "pr.merge": [{ mergeStatus: "retry" }, { mergeStatus: "merged" }] } });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  // 1st attempt: retry (base moved) → within budget → re-arm → 2nd attempt: merged
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  // the retry re-armed and re-polled; feed a second mergeable so the 2nd attempt runs
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "a within-budget retry must NOT escalate");
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted();
});

test("a retry that exhausts the budget escalates as a repeated race, not a generic refusal", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "retry" } },
    vars: { mergeRetryMax: 0 }, // first retry → mergeRetryRound 1 > 0 → exhausted
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("merge-esc-attempt");
  assertStringIncludes(String(escalation(engine).question ?? ""), "retry budget", "the retry escalation must read as a repeated race");
});

test("a worker-supplied block question (review backstop #923) reaches the human escalation verbatim", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", question: "Merge refused: no head-current Copilot review exists." } },
  });
  await engine.publishMessage({ name: "deps-cleared", correlationKey: "pr-1" });
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "no head-current Copilot review", "the backstop's recovery instructions must reach the human");
  assert(!q.includes("Investigate why GitHub refused"), "must not be overwritten by the generic refusal text");
});

// Issue #898: each blocked source's worker question reaches the escalation verbatim; the generic
// "investigate why GitHub refused" text appears only when the worker supplied no question.
const BASE_GUARD_Q =
  "This PR targets 'feat/x', which has already merged into 'main'. Merging now would land into a dead-end branch and never reach 'main'. Retarget it (gh pr edit 1 --repo acme/widgets --base main), then reply to retry.";
const REFUSAL_Q = "Automated merge was blocked: Required status check \"build\" is expected. Resolve it on GitHub, then reply to retry.";
for (const [source, out, expected] of [
  ["dead-end-base guard", { mergeBlockMethod: "base-guard", question: BASE_GUARD_Q }, BASE_GUARD_Q],
  ["GitHub refusal", { mergeBlockMethod: "github-refusal", question: REFUSAL_Q }, REFUSAL_Q],
] as const) {
  test(`a blocked merge from the ${source} escalates with the worker's question verbatim (#898)`, async () => {
    const engine = await boot({ responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", ...out } } });
    await driveToAttempt(engine);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    const q = String(escalation(engine).question ?? "");
    assertStringIncludes(q, expected);
    assert(!q.includes("Investigate why GitHub refused"), "the worker's question must not be overwritten");
    assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeBlockMethod", out.mergeBlockMethod);
  });
}

test("a blocked attempt that names no cause never inherits a prior attempt's mergeBlockMethod (#898)", async () => {
  // A previous attempt's cause is already in process scope; this attempt blocks without naming one.
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", question: "Merge held." } },
    vars: { mergeBlockMethod: "base-guard" },
  });
  await driveToAttempt(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertThatInstance(engine, byProcessId("merge-loop")).hasVariable("mergeBlockMethod", null);
});

for (const [label, question] of [["absent", undefined], ["blank", ""]] as const) {
  test(`the generic refusal text appears only when the worker's question is ${label} (#898)`, async () => {
    const engine = await boot({
      responses: { "pr.merge": { mergeStatus: "blocked", status: "blocked", ...(question === undefined ? {} : { question }) } },
    });
    await driveToAttempt(engine);
    await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
    assertStringIncludes(String(escalation(engine).question ?? ""), "Investigate why GitHub refused");
  });
}

// ---------------------------------------------------------------------------
// Head-current review after a loop-authored head move (issue #939)
// ---------------------------------------------------------------------------


test("#939: a missing head-current review requests one itself, waits, and merges on the re-check — no human", async () => {
  const engine = await boot({ responses: { "pr.merge": [{ mergeStatus: "review-pending" }, { mergeStatus: "merged" }] } });
  await driveToAttempt(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("wait-review-requested");
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompletedElements("request-review");
  assertEquals(instanceVars(engine).reviewRequestRound, 1);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  assertThatInstance(engine, byProcessId("merge-loop")).isActive().hasActiveElement("gw-merge-wait");
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("mark-merged");
  assert(!completedElementIds(engine).has("merge-esc-attempt"), "an automatable review gap must never escalate");
});

test("#939 defect-class guard: no automatable merge-gate refusal escalates to a human on its first occurrence", async () => {
  for (const mergeStatus of ["review-pending", "review-findings"]) {
    const engine = await boot({ responses: { "pr.merge": { mergeStatus } } });
    await driveToAttempt(engine);
    const done = completedElementIds(engine);
    assert(!done.has("merge-esc-attempt") && !done.has("merge-esc-conflict"), `${mergeStatus}: must not escalate`);
    const open = await engine.searchUserTasks({});
    assertEquals(open.length, 0, `${mergeStatus}: no human task on the first occurrence`);
  }
});

test("#939: a head-current review with findings re-enters convergence and ends the merge loop", async () => {
  const engine = await boot({ responses: { "pr.merge": { mergeStatus: "review-findings" } } });
  await driveToAttempt(engine);
  assertThatInstance(engine, byProcessId("merge-loop")).hasCompleted().hasCompletedElements("reconverge", "MergeReconverged");
  assert(!completedElementIds(engine).has("mark-merged"), "findings must not merge");
});

test("#939: a review that never arrives escalates after the bounded request budget, stating what was tried", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "review-pending" } },
    vars: { reviewRequestMax: 1 },
  });
  await driveToAttempt(engine);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "requested a Copilot review of the current HEAD 1 time(s)");
  assertStringIncludes(q, "PT10M");
});

test("#1034: the review escalation names the unreviewed head and offers merge-without-review or wait", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "review-pending", reviewHead: "51c424cabc" } },
    vars: { reviewRequestMax: 1 },
  });
  await driveToAttempt(engine);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  const q = String(escalation(engine).question ?? "");
  assertStringIncludes(q, "(51c424cabc)");
  assertStringIncludes(q, "merge it by hand to land WITHOUT a review");
});

test("#939: a clean re-check resets the request budget so a later head move gets a fresh budget", async () => {
  const engine = await boot({
    responses: { "pr.merge": [{ mergeStatus: "review-pending" }, { mergeStatus: "retry" }, { mergeStatus: "merged" }] },
  });
  await driveToAttempt(engine);
  await engine.advanceTime(REVIEW_REQUEST_WAIT_MS + 1);
  await engine.publishMessage({ name: "merge-ready", correlationKey: "pr-1", variables: { mergeState: "ready" } });
  assertEquals(instanceVars(engine).reviewRequestRound, 0);
});

test("#939: Copilot not assignable escalates immediately, naming the cause", async () => {
  const engine = await boot({
    responses: { "pr.merge": { mergeStatus: "review-pending" }, "pr.request-review": { reviewRequest: "unavailable" } },
  });
  await driveToAttempt(engine);
  await assertThatUserTask(engine, { instance: byProcessId("merge-loop"), elementId: "wait-merge-answer" }).isCreated();
  assertStringIncludes(String(escalation(engine).question ?? ""), "not an assignable reviewer");
});

// ---------------------------------------------------------------------------
