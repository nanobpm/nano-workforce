// Issue #791: the review-wait timeout must reconcile GitHub review state BEFORE escalating.
//
// Red-first reproduction: a review that landed just before the `reviewWaitTimeout` timer fired — but
// before the poller's next pass correlated it — used to take the timeout arm straight to a human
// escalation. Now the timer arm runs `pr.review-timeout-reconcile`; a present review re-enters the
// round, an in-flight review re-arms the wait (bounded), and only a genuine no-review escalates.
import { after, test } from "node:test";
import { readFileSync } from "node:fs";
import { assert, assertEquals } from "#test-assert";
import { assertThatInstance, byProcessId, createWasmEngineClient, type WasmEngineClient } from "@nanobpm/urban-testkit";
import { REVIEW_WAIT_MAX_EXTENSIONS, reviewTimeoutExtension } from "./reviewWait.ts";
import { consumeReview, reconcileReviewTimeout, type ReviewTimeoutReads, selectFreshReview } from "./reviewStage.ts";
import { reviewCasOpen } from "../test/reviewCas.ts";
import { makeHandler } from "../workers/review-timeout-reconcile/worker.ts";

const MODEL = readFileSync("resources/processes/convergence-loop.bpmn", "utf8");
type Output = Record<string, unknown>;

const RESPONSES: Record<string, Output> = {
  "senior:pr-review": { status: "addressed", summary: "fixed things" },
  "senior:adversarial-review": { adversarialFindings: "", adversarialSummary: "" },
  "lock.acquire": { lockGranted: true },
  "lock.release": {},
  "pr.issue-claim": { claimOutcome: "ours", claimHolders: "", issueClaimedByUs: false, claimTakeover: false },
  "pr.capture-head": { roundEntryHead: "sha-entry" },
  "pr.liveness-check": { prGone: "" },
  "pr.persist-round": {},
  "pr.progress-check": { progressed: true, huskRetries: 0, huskRetry: false, ciRed: false, prGone: "" },
  "pr.converge-gate": { convergeBlocked: false, convergeBlockReason: "", convergeAckOnly: false, reviewStale: false },
  "senior:scope-classify": { scopeBlocked: false, scopeBlockReason: "" },
  "pr.scope-rulings": {},
  "pr.scope-rulings-check": {},
  "pr.finalize": {},
  "pr.persist-escalation": { escalated: true },
  "pr.answer-escalation": {},
};

const VARS: Record<string, unknown> = {
  prKey: "o/r#1", repo: "o/r", prNumber: 1, prUrl: "https://example.test/pr/1",
  round: 1, maxRounds: 20, reviewWaitTimeout: "PT30M", ackRetryRound: 0, ackRetryMax: 2,
  advPass: 0, advMax: 0, abandonBrief: null, status: null, question: null, summary: null, answer: null,
  scopePending: false, scopeAnswer: null, convergeBlocked: null, convergeBlockReason: null,
  convergeAckOnly: null, reviewStale: null, assessmentPending: null, roundEntryHead: null,
  huskRetries: 0, progressed: true, escalated: null, humanApproval: false,
};

const engines: WasmEngineClient[] = [];
after(async () => {
  await Promise.all(engines.map((e) => e.close()));
});

async function boot(reconcile: (n: number) => Output) {
  const engine = await createWasmEngineClient();
  engines.push(engine);
  await engine.deployResources([{ name: "convergence-loop.bpmn", content: MODEL, contentType: "text/xml" }]);
  const calls: Record<string, number> = {};
  const all: Record<string, Output> = { ...RESPONSES };
  for (const jobType of [...Object.keys(all), "pr.review-timeout-reconcile"]) {
    calls[jobType] = 0;
    await engine.registerWorker(jobType, () => {
      calls[jobType]++;
      if (jobType === "pr.review-timeout-reconcile") return reconcile(calls[jobType]);
      return all[jobType];
    });
  }
  await engine.createInstance({ processDefinitionId: "convergence-loop", awaitCompletion: false, variables: VARS });
  return { engine, calls };
}

const FOUND = { reviewFound: true, reviewExtend: false, reviewWaitExtensions: 0, reviewReconcileDetail: "review 9" };
const NONE = { reviewFound: false, reviewExtend: false, reviewWaitExtensions: 0, reviewReconcileDetail: "no fresh review" };
const EXTEND = { reviewFound: false, reviewExtend: true, reviewWaitExtensions: 1, reviewReconcileDetail: "in flight" };

test("#791: a review present at the timeout re-enters the round — no human escalation", async () => {
  const { engine, calls } = await boot(() => FOUND);
  assertEquals(calls["senior:pr-review"], 1, "first round ran and parked on the review wait");
  await engine.advanceTime(31 * 60_000);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assertEquals(calls["pr.review-timeout-reconcile"], 1, "the timer arm reconciles first");
  assertEquals(calls["pr.persist-escalation"], 0, "a present review must NOT page a human");
  assertEquals(calls["senior:pr-review"], 2, "the loop consumed the review in a new round");
});

test("#791: no review at the timeout still escalates (the liveness backstop is kept)", async () => {
  const { engine, calls } = await boot(() => NONE);
  await engine.advanceTime(31 * 60_000);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assertEquals(calls["pr.persist-escalation"], 1, "a genuinely stalled review escalates");
  assertEquals(calls["senior:pr-review"], 1);
});

test("#791: an in-flight review re-arms the wait instead of escalating", async () => {
  const { engine, calls } = await boot((n) => (n === 1 ? EXTEND : NONE));
  await engine.advanceTime(31 * 60_000);
  assertEquals(calls["pr.review-timeout-reconcile"], 1);
  assertEquals(calls["pr.persist-escalation"], 0, "an in-flight review is not pre-empted");
  await engine.advanceTime(31 * 60_000);
  assertThatInstance(engine, byProcessId("convergence-loop")).hasNoIncident();
  assertEquals(calls["pr.review-timeout-reconcile"], 2, "the re-armed timer reconciles again");
  assertEquals(calls["pr.persist-escalation"], 1);
});

// ── reconcile logic ─────────────────────────────────────────────────────────────────────────────
function memData(row: Record<string, unknown> | null) {
  const rows = row ? [row] : [];
  const tbl = {
    get: (k: string) => Promise.resolve(rows.find((r) => r.pr_key === k) ?? null),
    update: (k: string, patch: Record<string, unknown>) => {
      const r = rows.find((x) => x.pr_key === k);
      if (r) Object.assign(r, patch);
      return Promise.resolve(r);
    },
  };
  const data = { table: () => tbl, open: reviewCasOpen(rows as never), db: { get: () => undefined, all: () => [], run: () => undefined } };
  return { data: data as never, rows };
}

const waiting = () => ({ pr_key: "o/r#1", repo: "o/r", number: 1, status: "waiting_review", last_review_id: 5, waiting_since: "2026-09-13T21:23:40Z", process_key: null });

function reads(over: Partial<ReviewTimeoutReads> = {}): ReviewTimeoutReads {
  return {
    fetchReviews: async () => [],
    readHead: async () => "head",
    reviewPending: async () => false,
    ...over,
  };
}

test("#791 reconcile: a fresh head-current review landing seconds before the timer is found and consumed", async () => {
  const { data, rows } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [{ id: 9, state: "COMMENTED", submitted_at: "2026-09-13T21:43:00Z", commit_id: "head" }],
  }));
  assertEquals(v.reviewFound, true);
  assertEquals(rows[0].last_review_id, 9, "consumed exactly as the poller would");
  assertEquals(rows[0].status, "converging");
});

test("#791 reconcile: selects the newest head-current review regardless of list order or a newer stale review", async () => {
  const { data, rows } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [
      { id: 10, state: "COMMENTED", submitted_at: "x", commit_id: "old" },
      { id: 9, state: "COMMENTED", submitted_at: "x", commit_id: "head" },
      { id: 7, state: "COMMENTED", submitted_at: "x", commit_id: "head" },
      { id: 6, state: "COMMENTED", submitted_at: "x", commit_id: "old" },
    ],
  }));
  assertEquals(v.reviewFound, true);
  assertEquals(rows[0].last_review_id, 9, "the newest review on the current head, not the last listed or a newer stale one");
});

test("#791 reconcile: an already-consumed or stale review is not found; pending is reported", async () => {
  const { data, rows } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [{ id: 5, state: "COMMENTED", submitted_at: "x", commit_id: "head" }, { id: 6, state: "COMMENTED", submitted_at: "x", commit_id: "old" }],
    reviewPending: async () => true,
  }));
  assertEquals(v, { reviewFound: false, reviewPending: true, detail: "Copilot review in flight" });
  assertEquals(rows[0].last_review_id, 5, "nothing consumed");
});

test("#791 reconcile: a row the poller already flipped to converging counts as found", async () => {
  const { data } = memData({ ...waiting(), status: "converging" });
  assertEquals((await reconcileReviewTimeout(data, "o/r#1", reads())).reviewFound, true);
});

test("#791 reconcile: read failures fail toward escalation", async () => {
  const { data } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({ fetchReviews: async () => { throw new Error("502"); } }));
  assertEquals(v.reviewFound, false);
  assertEquals(v.reviewPending, false);
});

test("#791: selectFreshReview picks the newest unconsumed submitted review", () => {
  assertEquals(selectFreshReview([{ id: 7, submitted_at: "a" }, { id: 8, submitted_at: null }, { id: 6, submitted_at: "a" }], 5)?.id, 7);
});

test("#791: extensions are bounded", () => {
  assertEquals(reviewTimeoutExtension(true, 0), { reviewExtend: true, reviewWaitExtensions: 1 });
  assertEquals(reviewTimeoutExtension(true, REVIEW_WAIT_MAX_EXTENSIONS).reviewExtend, false);
  assertEquals(reviewTimeoutExtension(false, 0), { reviewExtend: false, reviewWaitExtensions: 0 });
});

test("#791 worker: maps the verdict to the gateway outputs", async () => {
  const { data } = memData(waiting());
  const handler = makeHandler({ reads: () => reads({ reviewPending: async () => true }) });
  const out = await handler({ variables: { prKey: "o/r#1", reviewWaitExtensions: 0 } } as never, { data, log: { info: () => {} } } as never);
  assert(out.reviewFound === false && out.reviewExtend === true && out.reviewWaitExtensions === 1, JSON.stringify(out));
});

test("#791 reconcile: a hung read is bounded by the deadline and fails toward escalation", async () => {
  const { data } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({ fetchReviews: () => new Promise(() => {}) }), { deadlineMs: 20 });
  assertEquals(v.reviewFound, false);
  assert(v.detail.includes("exceeded"), v.detail);
  const v2 = await reconcileReviewTimeout(data, "o/r#1", reads({ reviewPending: () => new Promise(() => {}) }), { deadlineMs: 20 });
  assertEquals(v2.reviewPending, false);
});

test("#791 reconcile: a straggler from a replaced run never consumes the current run's review", async () => {
  const { data, rows } = memData({ ...waiting(), process_key: "222" });
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [{ id: 9, state: "COMMENTED", submitted_at: "x", commit_id: "head" }],
  }), { processInstanceKey: 111 });
  assertEquals(v.reviewFound, false);
  assertEquals(rows[0].status, "waiting_review");
  assertEquals(rows[0].last_review_id, 5);
  // replaced DURING the reads: fenced before the durable write
  const m2 = memData({ ...waiting(), process_key: "111" });
  const v2 = await reconcileReviewTimeout(m2.data, "o/r#1", reads({
    fetchReviews: async () => [{ id: 9, state: "COMMENTED", submitted_at: "x", commit_id: "head" }],
    readHead: async () => { m2.rows[0].process_key = "222"; return "head"; },
  }), { processInstanceKey: 111 });
  assertEquals(v2.reviewFound, false);
  assertEquals(m2.rows[0].last_review_id, 5);
});

test("#791 reconcile: a review the poller consumes during the reads is found, not escalated", async () => {
  const { data, rows } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [],
    reviewPending: async () => { rows[0].status = "converging"; return false; },
  }));
  assertEquals(v.reviewFound, true);
});

test("#791 worker: escalating without re-arming resets the extension budget", async () => {
  const { data } = memData(waiting());
  const handler = makeHandler({ reads: () => reads({ reviewPending: async () => true }) });
  const out = await handler({ variables: { prKey: "o/r#1", reviewWaitExtensions: REVIEW_WAIT_MAX_EXTENSIONS } } as never, { data, log: { info: () => {} } } as never);
  assert(out.reviewExtend === false && out.reviewWaitExtensions === 0, JSON.stringify(out));
});

test("#791 reconcile: a hung head read escalates instead of consuming the review on a null head", async () => {
  const { data, rows } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [{ id: 9, state: "COMMENTED", submitted_at: "x", commit_id: "head" }],
    readHead: () => new Promise(() => {}),
  }), { deadlineMs: 20 });
  assertEquals(v.reviewFound, false);
  assert(v.detail.includes("exceeded"), v.detail);
  assertEquals(rows[0].last_review_id, 5, "not consumed");
  assertEquals(rows[0].status, "waiting_review");
});

test("#791 reconcile: consumption is a compare-and-set on the sampled cursor — a racing consumer is never regressed", async () => {
  const { data, rows } = memData(waiting());
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => [{ id: 9, state: "COMMENTED", submitted_at: "x", commit_id: "head" }],
    // another consumer advanced the cursor (still parked) while we read the head
    readHead: async () => { rows[0].last_review_id = 10; return "head"; },
  }));
  assertEquals(v.reviewFound, false);
  assertEquals(rows[0].last_review_id, 10, "cursor never regresses");
});

test("#791: consumeReview wins once per sampled cursor (poller and reconcile share it)", async () => {
  const { data, rows } = memData(waiting());
  assertEquals(await consumeReview(data, "o/r#1", { lastReviewId: 5, processKey: null }, 9), true);
  assertEquals(rows[0].last_review_id, 9);
  rows[0].status = "waiting_review";
  // a stale pass that sampled cursor 5 and review 8 loses and cannot regress the cursor
  assertEquals(await consumeReview(data, "o/r#1", { lastReviewId: 5, processKey: null }, 8), false);
  assertEquals(rows[0].last_review_id, 9);
});

test("#791 reconcile: an unreadable head (null, blank, or thrown) escalates instead of consuming the review", async () => {
  const variants: Array<[string, ReviewTimeoutReads["readHead"]]> = [
    ["null", async () => null],
    ["blank", async () => "  "],
    ["thrown", async () => { throw new Error("head 502"); }],
  ];
  for (const [label, readHead] of variants) {
    const { data, rows } = memData(waiting());
    const v = await reconcileReviewTimeout(data, "o/r#1", reads({
      fetchReviews: async () => [{ id: 9, state: "COMMENTED", submitted_at: "x", commit_id: "old" }],
      readHead,
    }));
    assertEquals(v.reviewFound, false, label);
    assertEquals(v.reviewPending, false, label);
    assert(v.detail.startsWith("reconcile read failed"), `${label}: ${v.detail}`);
    assertEquals(rows[0].last_review_id, 5, `${label}: not consumed`);
    assertEquals(rows[0].status, "waiting_review", label);
  }
});

// Issue #1470: a review-wait timeout with NO request on record (no pending reviewer, nothing running)
// must re-request the Copilot review and wait again, never escalate a wait for a review that was
// never requested.
test("#1470 reconcile: no request on record → re-requests the review and extends the wait", async () => {
  const { data } = memData(waiting());
  let asked = 0;
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    reviewPending: async () => false,
    requestReview: async () => { asked++; return "requested"; },
  }));
  assertEquals(asked, 1);
  assertEquals(v.reviewPending, true);
  assert(v.detail.includes("re-requested"), v.detail);
});

test("#1470 reconcile: an unknown pending state or an in-flight review never re-requests", async () => {
  for (const pending of [null, true]) {
    const { data } = memData(waiting());
    let asked = 0;
    await reconcileReviewTimeout(data, "o/r#1", reads({
      reviewPending: async () => pending,
      requestReview: async () => { asked++; return "requested"; },
    }));
    assertEquals(asked, 0, String(pending));
  }
});

test("#1470 reconcile: a failed or unavailable re-request still escalates", async () => {
  for (const req of [async () => { throw new Error("i/o timeout"); }, async () => "unavailable" as const, async () => null]) {
    const { data } = memData(waiting());
    const v = await reconcileReviewTimeout(data, "o/r#1", reads({ reviewPending: async () => false, requestReview: req }));
    assertEquals(v.reviewPending, false);
  }
});

test("#1470 reconcile: a row consumed, finished, or superseded during the reads is never re-requested", async () => {
  const mutations: Array<(row: Record<string, unknown>) => void> = [
    (r) => { r.status = "converging"; },
    (r) => { r.status = "merged"; },
    (r) => { r.process_key = "999"; },
  ];
  for (const mutate of mutations) {
    const { data, rows } = memData({ ...waiting(), process_key: "111" });
    let asked = 0;
    await reconcileReviewTimeout(data, "o/r#1", reads({
      reviewPending: async () => { mutate(rows[0]); return false; },
      requestReview: async () => { asked++; return "requested"; },
    }), { processInstanceKey: 111 });
    assertEquals(asked, 0);
  }
});

test("#1470 reconcile: no re-request when the extension budget is exhausted", async () => {
  const { data } = memData(waiting());
  let asked = 0;
  const v = await reconcileReviewTimeout(data, "o/r#1", reads({
    reviewPending: async () => false,
    requestReview: async () => { asked++; return "requested"; },
  }), { canExtend: false });
  assertEquals(asked, 0);
  assertEquals(v.reviewPending, false);
});

test("#1470 reconcile: the re-request transport gets only the remaining shared budget", async () => {
  const { data } = memData(waiting());
  let got = -1;
  // A mocked clock (no real sleep): the reads "take" 60 ms of a 200 ms budget deterministically.
  let t = 1_000;
  await reconcileReviewTimeout(data, "o/r#1", reads({
    fetchReviews: async () => { t += 60; return []; },
    reviewPending: async () => false,
    requestReview: async (_r, _n, timeoutMs) => { got = timeoutMs; return "requested"; },
  }), { deadlineMs: 200, nowMs: () => t });
  assertEquals(got, 140);
});

test("#1914 reconcile: a row consumed or superseded during the review-state read never yields a stale no-review verdict", async () => {
  const mutations: Array<(row: Record<string, unknown>) => void> = [
    (r) => { r.status = "converging"; },
    (r) => { r.process_key = "999"; },
  ];
  for (const mutate of mutations) {
    const { data, rows } = memData({ ...waiting(), process_key: "111" });
    const v = await reconcileReviewTimeout(data, "o/r#1", reads({
      reviewPending: async () => true,
      reviewState: async () => { mutate(rows[0]); return { kind: "running", sinceMs: 0 }; },
    }), { processInstanceKey: 111 });
    assertEquals(v.detail.includes("Copilot review running"), false, v.detail);
  }
});
