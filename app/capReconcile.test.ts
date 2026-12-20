import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type CapEscalationSnapshot,
  type CapLiveState,
  type CapReconcileDeps,
  type CapTaskRow,
  isCapEscalationQuestion,
  reconcileCapEscalation,
  reconcileCapTasks,
  repeatedSummaries,
} from "./capReconcile.ts";

const Q = "Not converged after 5 rounds. A human must decide how to proceed.";
const snap = (o: Partial<CapEscalationSnapshot> = {}): CapEscalationSnapshot => ({
  askedAt: "2026-12-20T07:00:00Z",
  lastReviewId: 10,
  roundSummaries: ["fixed lint", "fixed lint", "addressed nit"],
  maxRounds: 5,
  ...o,
});
const live = (o: Partial<CapLiveState> = {}): CapLiveState => ({
  taskOpen: true,
  headSha: "aaaaaaaaaaaaaaaa",
  latestReview: { id: 10, submittedAt: "2026-12-20T06:00:00Z", commitId: "aaaaaaaaaaaaaaaa" },
  reviewPending: false,
  ...o,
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

  it("unreadable live state never fabricates a supersession", () => {
    assert.equal(reconcileCapEscalation(snap(), live({ headSha: null, latestReview: null }), { allowReviewRequest: true }).action, "exhausted");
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
    requestReview: async () => void calls.push("request"),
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
    assert.match(calls[1], /^superseded:head moved/);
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
