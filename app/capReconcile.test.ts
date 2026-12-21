import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type CapEscalationSnapshot,
  type CapLiveState,
  type CapReconcileDeps,
  type CapTaskRow,
  isCapEscalationQuestion,
  reconcileCapEscalation,
  confirmCapPublish,
  reconcileCapTasks,
  repeatedSummaries,
} from "./capReconcile.ts";

const Q = "Not converged after 5 rounds. A human must decide how to proceed.";
const snap = (o: Partial<CapEscalationSnapshot> = {}): CapEscalationSnapshot => ({
  askedAt: "2026-12-20T07:00:00Z",
  baselineHead: null,
  roundSummaries: ["fixed lint", "fixed lint", "addressed nit"],
  maxRounds: 5,
  ...o,
});
// By default the latest review IS Copilot's, so its commit doubles as the Copilot head evidence;
// override `latestCopilotReviewCommit` to model a newer human review.
const live = (o: Partial<CapLiveState> = {}): CapLiveState => {
  const base = {
    taskOpen: true,
    headSha: "aaaaaaaaaaaaaaaa",
    latestReview: { id: 10, submittedAt: "2026-12-20T06:00:00Z", commitId: "aaaaaaaaaaaaaaaa" },
    currentHeadReviewed: false,
    reviewPending: false,
    ...o,
  };
  return { ...base, latestCopilotReviewCommit: "latestCopilotReviewCommit" in o ? (o.latestCopilotReviewCommit ?? null) : (base.latestReview?.commitId ?? null) };
};

describe("head currency uses Copilot reviews only (r4995079155)", () => {
  it("a human review of the baseline does not make an un-Copilot-reviewed head look current", () => {
    // Copilot last reviewed A; the head is B (the cap's baseline); a human then reviewed B before the cap.
    const l = live({
      headSha: "bbbbbbbbbbbbbbbb",
      latestReview: { id: 12, submittedAt: "2026-12-20T06:30:00Z", commitId: "bbbbbbbbbbbbbbbb" },
      latestCopilotReviewCommit: "aaaaaaaaaaaaaaaa",
    });
    const d = reconcileCapEscalation(snap({ baselineHead: "bbbbbbbbbbbbbbbb" }), l, { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
    assert.equal(d.action === "superseded" && d.requestReview, true, "Copilot must be asked to review B");
  });
  it("with no Copilot review at all, a human review does not establish head currency", () => {
    const l = live({
      headSha: "bbbbbbbbbbbbbbbb",
      latestReview: { id: 12, submittedAt: "2026-12-20T06:30:00Z", commitId: "bbbbbbbbbbbbbbbb" },
      latestCopilotReviewCommit: null,
    });
    assert.equal(reconcileCapEscalation(snap(), l, { allowReviewRequest: true }).action, "unknown");
  });
});

describe("current-head review evidence (r4994377783)", () => {
  it("a later stale-head review does not mask an earlier current-head review", () => {
    const l = live({ headSha: "bbbbbbbbbbbbbbbb", currentHeadReviewed: true, latestReview: { id: 11, submittedAt: "2026-12-20T06:30:00Z", commitId: "aaaaaaaaaaaaaaaa" } });
    const d = reconcileCapEscalation(snap({ baselineHead: "bbbbbbbbbbbbbbbb" }), l, { allowReviewRequest: true });
    assert.equal(d.action, "exhausted");
  });
  it("without current-head evidence the stale latest review still signals a moved head", () => {
    const l = live({ headSha: "bbbbbbbbbbbbbbbb", latestReview: { id: 11, submittedAt: "2026-12-20T06:30:00Z", commitId: "aaaaaaaaaaaaaaaa" } });
    const d = reconcileCapEscalation(snap({ baselineHead: "bbbbbbbbbbbbbbbb" }), l, { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
  });
});

describe("baseline movement independent of review currency (r4994504691)", () => {
  it("a reset to a previously reviewed head is still movement from the task-owned baseline", () => {
    const l = live({ headSha: "bbbbbbbbbbbbbbbb", currentHeadReviewed: true, latestReview: { id: 11, submittedAt: "2026-12-20T06:30:00Z", commitId: "bbbbbbbbbbbbbbbb" } });
    const d = reconcileCapEscalation(snap({ baselineHead: "aaaaaaaaaaaaaaaa" }), l, { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
    assert.equal(d.action === "superseded" && d.requestReview, false, "current-head evidence suppresses a redundant review request");
  });
  it("baseline movement without current-head evidence requests a review", () => {
    const l = live({ headSha: "bbbbbbbbbbbbbbbb", latestReview: { id: 11, submittedAt: "2026-12-20T06:30:00Z", commitId: "bbbbbbbbbbbbbbbb" } });
    const d = reconcileCapEscalation(snap({ baselineHead: "aaaaaaaaaaaaaaaa" }), l, { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
    assert.equal(d.action === "superseded" && d.requestReview, true);
  });
});

describe("isCapEscalationQuestion", () => {
  it("matches only the max-round question", () => {
    assert.equal(isCapEscalationQuestion(Q), true);
    assert.equal(isCapEscalationQuestion("Which approach?"), false);
    assert.equal(isCapEscalationQuestion(null), false);
  });
});

describe("reconcileCapEscalation", () => {
  it("review arrival during escalation supersedes the prompt", () => {
    const d = reconcileCapEscalation(snap(), live({ latestReview: { id: 11, submittedAt: "2026-12-20T08:00:00Z", commitId: "aaaaaaaaaaaaaaaa" } }), { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
    assert.match(d.action === "superseded" ? d.reason : "", /review 11 arrived/);
    assert.equal(d.action === "superseded" && d.requestReview, false);
  });

  it("concurrent completion is idempotent (gone, no action)", () => {
    assert.equal(reconcileCapEscalation(snap(), live({ taskOpen: false }), { allowReviewRequest: true }).action, "gone");
  });

  it("an unchanged exhausted loop shows what changed, what repeated and the decision", () => {
    const d = reconcileCapEscalation(snap(), live(), { allowReviewRequest: true });
    assert.equal(d.action, "exhausted");
    if (d.action !== "exhausted") return;
    assert.match(d.context.whatChanged, /unchanged/);
    assert.deepEqual(d.context.whatRepeated, ["fixed lint (×2)"]);
    assert.match(d.context.decisionNeeded, /hard budget of 5 rounds/);
    assert.match(d.context.decisionNeeded, /will not restart/);
  });

  it("head change requests a missing review only when policy permits and none is pending", () => {
    const moved = live({ headSha: "bbbbbbbbbbbbbbbb" });
    const a = reconcileCapEscalation(snap(), moved, { allowReviewRequest: true });
    assert.equal(a.action === "superseded" && a.requestReview, true);
    const b = reconcileCapEscalation(snap(), { ...moved, reviewPending: true }, { allowReviewRequest: true });
    assert.equal(b.action === "superseded" && b.requestReview, false);
    const c = reconcileCapEscalation(snap(), moved, { allowReviewRequest: false });
    assert.equal(c.action === "superseded" && c.requestReview, false);
  });

  it("a new review on a stale head also requests the missing current-head review", () => {
    const l = live({ headSha: "bbbbbbbbbbbbbbbb", latestReview: { id: 11, submittedAt: "2026-12-20T08:00:00Z", commitId: "aaaaaaaaaaaaaaaa" } });
    const d = reconcileCapEscalation(snap(), l, { allowReviewRequest: true });
    assert.equal(d.action === "superseded" && d.requestReview, true);
    assert.match(d.action === "superseded" ? d.reason : "", /not the current head/);
    assert.doesNotMatch(d.action === "superseded" ? d.reason : "", /it targets/);
    assert.match(d.action === "superseded" ? d.reason : "", /review 11 arrived.*last (Copilot-reviewed commit|round head) /);
    const p = reconcileCapEscalation(snap(), { ...l, reviewPending: true }, { allowReviewRequest: true });
    assert.equal(p.action === "superseded" && p.requestReview, false);
  });

  it("an unsubmitted (pending) review is never an arrival", () => {
    const d = reconcileCapEscalation(snap(), live({ latestReview: { id: 11, submittedAt: null, commitId: "aaaaaaaaaaaaaaaa" } }), { allowReviewRequest: true });
    assert.equal(d.action, "exhausted");
  });

  it("a review submitted after the escalation supersedes even when its id is below the PR-wide cursor (r4993543977)", () => {
    // Another loop advanced the shared last_review_id past 11; the arrival is judged by submission time.
    const d = reconcileCapEscalation(snap(), live({ latestReview: { id: 9, submittedAt: "2026-12-20T08:00:00Z", commitId: "aaaaaaaaaaaaaaaa" } }), { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
  });

  it("a review submitted before the escalation is not an arrival", () => {
    assert.equal(reconcileCapEscalation(snap(), live(), { allowReviewRequest: true }).action, "exhausted");
  });

  it("with no reviewed commit, a head moved past the task-owned round head supersedes (r4993543929)", () => {
    const d = reconcileCapEscalation(snap({ baselineHead: "aaaaaaaaaaaaaaaa" }), live({ headSha: "bbbbbbbbbbbbbbbb", latestReview: null }), { allowReviewRequest: true });
    assert.equal(d.action, "superseded");
    assert.match(d.action === "superseded" ? d.reason : "", /last round head/);
    const e = reconcileCapEscalation(snap({ baselineHead: "aaaaaaaaaaaaaaaa" }), live({ latestReview: { id: 3, submittedAt: "2026-12-20T06:00:00Z", commitId: null } }), { allowReviewRequest: true });
    assert.equal(e.action, "exhausted");
  });

  it("defers when head currency cannot be established (no review commit, no baseline)", () => {
    for (const latestReview of [null, { id: 3, submittedAt: "2026-12-20T06:00:00Z", commitId: null }]) {
      assert.equal(reconcileCapEscalation(snap(), live({ headSha: "bbbbbbbbbbbbbbbb", latestReview }), { allowReviewRequest: true }).action, "unknown");
    }
  });

  it("defers when the escalation raise time is unreadable", () => {
    assert.equal(reconcileCapEscalation(snap({ askedAt: "nope" }), live(), { allowReviewRequest: true }).action, "unknown");
  });

  it("repeatedSummaries ignores blanks and normalises", () => {
    assert.deepEqual(repeatedSummaries([null, "", "A  b", "a b", "c"]), ["A  b (×2)"]);
  });
});

describe("reconcileCapTasks", () => {
  const row = (key: string, question: string): CapTaskRow => ({ user_task_key: key, subject_type: "pr", subject_key: "o/r#1", process_key: "p", question, element_id: "wait-answer" });
  const deps = (l: CapLiveState, calls: string[]): CapReconcileDeps => ({
    readSnapshot: async () => snap(),
    readLive: async () => l,
    isTaskOpen: async () => true,
    releaseClaim: async (r) => void calls.push(`release:${r.user_task_key}`),
    requestReview: async () => {
      calls.push("request");
      return "requested" as const;
    },
    recordSuperseded: async (_r, reason) => void calls.push(`superseded:${reason}`),
  });

  it("passes non-cap rows through and publishes a genuine exhaustion with context", async () => {
    const calls: string[] = [];
    const res = await reconcileCapTasks(deps(live(), calls), [row("1", "other?"), row("2", Q)], { allowReviewRequest: () => true });
    assert.deepEqual(res.publish.map((r) => r.user_task_key), ["1", "2"]);
    assert.ok(res.exhausted.get("2"));
    assert.deepEqual(calls, []);
  });

  it("drops a superseded cap task with a recorded reason and one deduplicated review request", async () => {
    const calls: string[] = [];
    const res = await reconcileCapTasks(deps(live({ headSha: "cccccccccccccccc" }), calls), [row("2", Q)], { allowReviewRequest: () => true });
    assert.deepEqual(res.publish, []);
    assert.equal(calls[0], "request");
    assert.match(calls[1], /^superseded:head moved.*a fresh review was requested/);
  });

  it("a transient review-request failure records nothing and stays retryable", async () => {
    for (const fail of [async () => null, async () => { throw new Error("x"); }]) {
      const calls: string[] = [];
      const d = { ...deps(live({ headSha: "cccccccccccccccc" }), calls), requestReview: fail };
      const res = await reconcileCapTasks(d, [row("2", Q)], { allowReviewRequest: () => true });
      assert.deepEqual(res.publish, []);
      assert.deepEqual(calls, []);
      assert.equal(res.outcomes[0].action, "unknown");
    }
  });

  it("an unavailable review is recorded truthfully", async () => {
    const calls: string[] = [];
    const d = { ...deps(live({ headSha: "cccccccccccccccc" }), calls), requestReview: async () => "unavailable" as const };
    await reconcileCapTasks(d, [row("2", Q)], { allowReviewRequest: () => true });
    assert.match(calls[0], /could not be requested/);
    assert.doesNotMatch(calls[0], /was requested/);
  });

  it("passes the owning task and instance to the snapshot reader", async () => {
    const seen: unknown[] = [];
    const d = { ...deps(live(), []), readSnapshot: async (...a: unknown[]) => (seen.push(a), snap()) };
    await reconcileCapTasks(d, [row("2", Q)], { allowReviewRequest: () => true });
    assert.deepEqual(seen, [["o/r#1", "2", "p"]]);
  });

  it("drops a concurrently completed task without recording or requesting anything", async () => {
    const calls: string[] = [];
    const res = await reconcileCapTasks(deps(live({ taskOpen: false }), calls), [row("2", Q)], { allowReviewRequest: () => true });
    assert.deepEqual(res.publish, []);
    assert.deepEqual(calls, []);
    assert.equal(res.outcomes[0].action, "gone");
  });

  it("leaves the task untouched when live state is unreadable", async () => {
    const calls: string[] = [];
    const d = { ...deps(live(), calls), readLive: async () => { throw new Error("boom"); } };
    const res = await reconcileCapTasks(d, [row("2", Q)], { allowReviewRequest: () => true });
    assert.deepEqual(res.publish, []);
    assert.equal(res.outcomes[0].action, "unknown");
    assert.deepEqual(calls, []);
  });
});

describe("confirmCapPublish (r4993543958)", () => {
  const row = (key: string, question: string): CapTaskRow => ({ user_task_key: key, subject_type: "pr", subject_key: "o/r#1", process_key: "p", question, element_id: "wait-answer" });
  const mk = (open: (k: string) => Promise<boolean>, calls: string[], releaseFails = false, liveState: () => CapLiveState = () => live()) => ({
    isTaskOpen: open,
    readSnapshot: async () => snap(),
    readLive: async () => liveState(),
    releaseClaim: async (r: CapTaskRow) => {
      calls.push(`release:${r.user_task_key}`);
      if (releaseFails) throw new Error("race");
    },
  });

  it("a cap task completed during collection is released, not published; others pass", async () => {
    const calls: string[] = [];
    const out = await confirmCapPublish(mk(async (k) => k !== "2", calls), [row("1", "other?"), row("2", Q), row("3", Q)], new Map());
    assert.deepEqual(out.map((r) => r.user_task_key), ["1", "3"]);
    assert.deepEqual(calls, ["release:2"]);
  });

  it("unknown openness releases (retry next tick); a lost release race is idempotent", async () => {
    const calls: string[] = [];
    const out = await confirmCapPublish(mk(async () => { throw new Error("x"); }, calls, true), [row("2", Q)], new Map());
    assert.deepEqual(out, []);
    assert.deepEqual(calls, ["release:2"]);
  });

  it("r4994117789: a review landing, the head moving, or a review going pending during collection is re-classified and withheld", async () => {
    const variants: Partial<CapLiveState>[] = [
      { latestReview: { id: 99, submittedAt: "2099-01-01T00:00:00Z", commitId: "aaaaaaaaaaaaaaaa" } },
      { headSha: "cccccccccccccccc" },
      { reviewPending: true },
    ];
    for (const v of variants) {
      const calls: string[] = [];
      const exhausted = new Map([["2", { whatChanged: "stale", whatRepeated: [], decisionNeeded: "stale" }]]);
      const out = await confirmCapPublish(mk(async () => true, calls, false, () => live(v)), [row("2", Q)], exhausted);
      assert.deepEqual(out, [], JSON.stringify(v));
      assert.deepEqual(calls, ["release:2"]);
      assert.equal(exhausted.has("2"), false);
    }
  });

  it("r4994926056: a task completed (or unreadable) during the final live read is released, not published", async () => {
    for (const second of [async () => false, async () => { throw new Error("x"); }]) {
      const calls: string[] = [];
      let n = 0;
      const exhausted = new Map([["2", { whatChanged: "stale", whatRepeated: [], decisionNeeded: "stale" }]]);
      const out = await confirmCapPublish(mk(async () => (n++ === 0 ? true : second()), calls), [row("2", Q)], exhausted);
      assert.deepEqual(out, []);
      assert.deepEqual(calls, ["release:2"]);
      assert.equal(exhausted.has("2"), false);
    }
  });

  it("r4995116236: a first task completing during a second task's reads is released before handoff", async () => {
    const calls: string[] = [];
    let done1 = false;
    const d = { ...mk(async (k) => !(k === "1" && done1), calls), readLive: async (_p: string, k: string) => { if (k === "3") done1 = true; return live(); } };
    const out = await confirmCapPublish(d, [row("1", Q), row("3", Q)], new Map());
    assert.deepEqual(out.map((r) => r.user_task_key), ["3"]);
    assert.deepEqual(calls, ["release:1"]);
  });

  it("a still-exhausted task is published with FRESH context", async () => {
    const exhausted = new Map([["2", { whatChanged: "stale", whatRepeated: [], decisionNeeded: "stale" }]]);
    const out = await confirmCapPublish(mk(async () => true, []), [row("2", Q)], exhausted);
    assert.deepEqual(out.map((r) => r.user_task_key), ["2"]);
    assert.notEqual(exhausted.get("2")?.whatChanged, "stale");
  });
});

describe("cap reconcile review round 6 (r4993854419 / r4993854462 / r4993854487)", () => {
  const row = (key: string): CapTaskRow => ({ user_task_key: key, subject_type: "pr", subject_key: "o/r#1", process_key: "p", question: Q, element_id: "wait-answer" });
  const moved = live({ headSha: "cccccccccccccccc" });
  const base = (calls: string[], open: () => Promise<boolean> = async () => true): CapReconcileDeps => ({
    readSnapshot: async () => snap(),
    readLive: async () => moved,
    isTaskOpen: open,
    releaseClaim: async () => {},
    requestReview: async () => (calls.push("request"), "requested" as const),
    recordSuperseded: async (r) => void calls.push(`superseded:${r.user_task_key}`),
  });

  it("a pending review on an unchanged head defers instead of publishing exhaustion", () => {
    for (const latestReview of [null, { id: 10, submittedAt: "2026-12-20T06:00:00Z", commitId: "aaaaaaaaaaaaaaaa" }]) {
      const d = reconcileCapEscalation(snap({ baselineHead: "aaaaaaaaaaaaaaaa" }), live({ reviewPending: true, latestReview }), { allowReviewRequest: true });
      assert.equal(d.action, "unknown");
    }
  });

  it("two cap tasks on one PR + head issue a single review request per pass", async () => {
    const calls: string[] = [];
    await reconcileCapTasks(base(calls), [row("1"), row("2")], { allowReviewRequest: () => true });
    assert.deepEqual(calls, ["request", "superseded:1", "superseded:2"]);
  });

  it("a task closed before the request is dropped without requesting or recording", async () => {
    const calls: string[] = [];
    const res = await reconcileCapTasks(base(calls, async () => false), [row("1")], { allowReviewRequest: () => true });
    assert.deepEqual(calls, []);
    assert.equal(res.outcomes[0].action, "gone");
  });

  it("a task closed during the request records no supersession", async () => {
    const calls: string[] = [];
    let n = 0;
    const res = await reconcileCapTasks(base(calls, async () => ++n === 1), [row("1")], { allowReviewRequest: () => true });
    assert.deepEqual(calls, ["request"]);
    assert.equal(res.outcomes[0].action, "gone");
  });

  it("unreadable openness defers without side effects", async () => {
    const calls: string[] = [];
    const res = await reconcileCapTasks(base(calls, async () => { throw new Error("x"); }), [row("1")], { allowReviewRequest: () => true });
    assert.deepEqual(calls, []);
    assert.equal(res.outcomes[0].action, "unknown");
  });
});

describe("second-precision submitted_at vs millisecond asked_at (r4995009883)", () => {
  it("a review submitted in the same second as the raise supersedes rather than publishing exhausted", () => {
    const d = reconcileCapEscalation(
      snap({ askedAt: "2026-12-20T07:00:00.100Z" }),
      live({ latestReview: { id: 11, submittedAt: "2026-12-20T07:00:00Z", commitId: "aaaaaaaaaaaaaaaa" } }),
      { allowReviewRequest: true },
    );
    assert.equal(d.action, "superseded");
  });
  it("a review from the previous second is still not an arrival", () => {
    const d = reconcileCapEscalation(
      snap({ askedAt: "2026-12-20T07:00:00.100Z" }),
      live({ latestReview: { id: 11, submittedAt: "2026-12-20T06:59:59Z", commitId: "aaaaaaaaaaaaaaaa" } }),
      { allowReviewRequest: true },
    );
    assert.equal(d.action, "exhausted");
  });
});
