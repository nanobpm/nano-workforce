// Issue #1914: a Copilot review request that never started (asked while the PR had conflicts) or a
// review that started and died is withdrawn and re-requested by ONE shared helper used by both the
// convergence stage (maybeRerequestReview) and the merge stage (ensureHeadReviewRequested), capped per
// head. All timing runs on an injected fake clock.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { type CopilotReviewState, classifyCopilotReview, copilotReviewInFlight, type TimelineEvent } from "./github.ts";
import type { PullRequest } from "./prSubmit.ts";
import { isReviewWaitOpen, reviewWaitReason } from "./reviewWait.ts";
import {
  COPILOT_REVIEW_RECOVERIES_PER_HEAD,
  describeCopilotReviewState,
  maybeRerequestReview,
  REVIEW_RECOVERED_OUTCOME,
  REVIEW_RECOVERY_UNAVAILABLE_OUTCOME,
  type ReviewNudgeOps,
  recoverStuckCopilotReview,
} from "./reviewStage.ts";

const BOT = "copilot-pull-request-reviewer[bot]";
const at = (iso: string) => Date.parse(iso);

// https://github.com/nanobpm/nano-bpm/pull/4110: requested at 19:52Z while conflicted; never started.
const STUCK_PENDING: TimelineEvent[] = [
  { event: "reviewed", submitted_at: "2026-12-22T18:00:00Z", user: { login: BOT } },
  { event: "review_requested", created_at: "2026-12-22T19:52:00Z", requested_reviewer: { login: "Copilot" } },
];
// https://github.com/nanobpm/nano-workforce/pull/1907: started at 19:42Z, never reviewed.
const DIED: TimelineEvent[] = [
  { event: "review_requested", created_at: "2026-12-22T19:41:00Z", requested_reviewer: { login: "Copilot" } },
  { event: "copilot_work_started", created_at: "2026-12-22T19:42:00Z" },
];

test("#1914 classify: a request that never started is pending, then stuck after the start window", () => {
  assertEquals(classifyCopilotReview(STUCK_PENDING, at("2026-12-22T19:53:00Z")).kind, "pending");
  assertEquals(classifyCopilotReview(STUCK_PENDING, at("2026-12-22T20:10:00Z")).kind, "stuck-pending");
});

test("#1914 classify: a started review is running, then dead after the bounded limit (not in flight)", () => {
  assertEquals(classifyCopilotReview(DIED, at("2026-12-22T19:46:00Z")).kind, "running");
  assertEquals(copilotReviewInFlight(DIED, at("2026-12-22T19:46:00Z")), true);
  assertEquals(classifyCopilotReview(DIED, at("2026-12-22T20:05:00Z")).kind, "dead");
  assertEquals(copilotReviewInFlight(DIED, at("2026-12-22T20:05:00Z")), false);
});

test("#1914 classify: a finished or withdrawn request is idle", () => {
  const done = [...DIED, { event: "reviewed", submitted_at: "2026-12-22T19:46:00Z", user: { login: BOT } }];
  assertEquals(classifyCopilotReview(done, at("2026-12-22T21:00:00Z")).kind, "idle");
  const withdrawn = [...STUCK_PENDING, { event: "review_request_removed", created_at: "2026-12-22T20:00:00Z", requested_reviewer: { login: "Copilot" } }];
  assertEquals(classifyCopilotReview(withdrawn, at("2026-12-22T21:00:00Z")).kind, "idle");
});

function memData() {
  const merges: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const table = (name: string) => ({
    find: async (where: Record<string, unknown>) =>
      name === "merges" ? merges.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v)) : [],
    insert: async (row: Record<string, unknown>) => {
      merges.push({ ...row, id: merges.length + 1 });
      return merges.length;
    },
    update: async (_k: string, patch: Record<string, unknown>) => {
      updates.push(patch);
      return null;
    },
  });
  return { data: { table } as never, merges, updates };
}

function fakeGithub(events: TimelineEvent[], opts: { conflicted?: boolean | null; withdrawFails?: "null" | "throw"; unavailable?: boolean; unregistered?: boolean; unreadable?: boolean } = {}) {
  const calls = { withdraw: 0, request: 0 };
  const stuck = {
    readState: async (_r: string, _n: number, nowMs: number): Promise<CopilotReviewState | null> =>
      opts.unreadable ? null : classifyCopilotReview(events, nowMs),
    conflicted: async () => (opts.conflicted === undefined ? false : opts.conflicted),
    registered: async () => !opts.unregistered,
    withdraw: async (): Promise<"removed" | null> => {
      calls.withdraw++;
      if (opts.withdrawFails === "throw") throw new Error("HTTP 500");
      if (opts.withdrawFails === "null") return null;
      events.push({ event: "review_request_removed", created_at: new Date().toISOString(), requested_reviewer: { login: BOT } });
      return "removed";
    },
    request: async () => {
      calls.request++;
      return opts.unavailable ? ("unavailable" as const) : ("requested" as const);
    },
    head: async () => "abc123",
  };
  const ops: ReviewNudgeOps = {
    hasPending: async () => true,
    inFlight: async () => false,
    request: stuck.request,
    stuck,
  };
  return { ops, stuck, calls };
}

const pr = { pr_key: "o/r#1", repo: "o/r", number: 1, last_nudge_at: null } as unknown as PullRequest;

test("#1914 convergence: a pending request that never started (PR #4110 timeline) is withdrawn and re-requested", async () => {
  const { data, merges, updates } = memData();
  const { ops, calls } = fakeGithub([...STUCK_PENDING]);
  await maybeRerequestReview(data, pr, "", ops, 1000, at("2026-12-22T20:10:00Z"));
  assertEquals(calls, { withdraw: 1, request: 1 });
  assertEquals(updates.length, 1);
  assertEquals(merges[0].outcome, REVIEW_RECOVERED_OUTCOME);
  assertEquals(String(merges[0].detail).includes("stuck-pending"), true);
});

test("#1914 convergence: a still-young pending request is left alone", async () => {
  const { data } = memData();
  const { ops, calls } = fakeGithub([...STUCK_PENDING]);
  await maybeRerequestReview(data, pr, "", ops, 1000, at("2026-12-22T19:53:00Z"));
  assertEquals(calls, { withdraw: 0, request: 0 });
});

test("#1914 merge-stage helper: a review that started and died (PR #1907 timeline) is withdrawn and re-requested", async () => {
  const { data, merges } = memData();
  const { stuck, calls } = fakeGithub([...DIED]);
  const r = await recoverStuckCopilotReview(data, "o/r#1907", "o/r", 1907, "abc123", stuck, at("2026-12-22T20:05:00Z"));
  assertEquals(r.action, "retried");
  assertEquals(calls, { withdraw: 1, request: 1 });
  assertEquals(String(merges[0].detail).includes("dead"), true);
});

test("#1914: a conflicted PR is never asked — the conflict must be resolved first", async () => {
  const { data, merges } = memData();
  const { ops, calls } = fakeGithub([...STUCK_PENDING], { conflicted: true });
  await maybeRerequestReview(data, pr, "", ops, 1000, at("2026-12-22T20:10:00Z"));
  assertEquals(calls, { withdraw: 0, request: 0 });
  assertEquals(merges.length, 0, "no attempt counted while conflicted");
});

test("#1914: recoveries are capped per head, then left to the escalation", async () => {
  const { data, merges } = memData();
  const { stuck, calls } = fakeGithub([...DIED]);
  const t = at("2026-12-22T20:05:00Z");
  // A dead review stays dead in this fake (the withdraw does not end a started review).
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD + 2; i++) await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, t);
  assertEquals(calls.request, COPILOT_REVIEW_RECOVERIES_PER_HEAD);
  assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, t)).action, "capped");
  // A new head gets a fresh budget.
  assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "def456", stuck, t)).action, "retried");
  assertEquals(merges.length, COPILOT_REVIEW_RECOVERIES_PER_HEAD + 1);
});

test("#1914: the escalation detail names the state", () => {
  assertEquals(describeCopilotReviewState(classifyCopilotReview(DIED, at("2026-12-22T20:05:00Z"))).includes("never posted a review"), true);
  assertEquals(describeCopilotReviewState(classifyCopilotReview(STUCK_PENDING, at("2026-12-22T20:10:00Z"))).includes("never started"), true);
});

test("#1914 classify: a withdrawal and re-request sharing one timestamp are ordered by timeline position", () => {
  const T = "2026-12-22T20:00:00Z";
  const removed = { event: "review_request_removed", created_at: T, requested_reviewer: { login: "Copilot" } };
  const requested = { event: "review_requested", created_at: T, requested_reviewer: { login: "Copilot" } };
  // withdraw then re-request (the recovery's order): the replacement is open
  assertEquals(classifyCopilotReview([...STUCK_PENDING, removed, requested], at("2026-12-22T20:01:00Z")).kind, "pending");
  assertEquals(classifyCopilotReview([...STUCK_PENDING, removed, requested], at("2026-12-22T20:10:00Z")).kind, "stuck-pending");
  // re-request then withdraw: the request is gone
  assertEquals(classifyCopilotReview([...STUCK_PENDING, requested, removed], at("2026-12-22T20:10:00Z")).kind, "idle");
});

for (const mode of ["null", "throw"] as const) {
  test(`#1914: a failed withdrawal (${mode}) stops recovery before any request or budget spend`, async () => {
    const { data, merges } = memData();
    const { stuck, calls } = fakeGithub([...DIED], { withdrawFails: mode });
    const r = await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, at("2026-12-22T20:05:00Z"));
    assertEquals(r.action, "failed");
    assertEquals(calls, { withdraw: 1, request: 0 });
    assertEquals(merges.length, 0);
  });
}

test("#1914: a successful recovery keeps the review wait open; an unavailable one does not but is capped", async () => {
  const { data, merges } = memData();
  const { stuck } = fakeGithub([...DIED]);
  await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, at("2026-12-22T20:05:00Z"));
  const rows = merges.map((m) => ({ id: Number(m.id), outcome: String(m.outcome), detail: String(m.detail) }));
  assertEquals(isReviewWaitOpen(rows), true);
  assertEquals(reviewWaitReason(rows), "waiting_review");

  const u = memData();
  const g = fakeGithub([...DIED], { unavailable: true });
  const t = at("2026-12-22T20:05:00Z");
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD; i++) await recoverStuckCopilotReview(u.data, "o/r#1", "o/r", 1, "abc123", g.stuck, t);
  assertEquals(u.merges[0].outcome, REVIEW_RECOVERY_UNAVAILABLE_OUTCOME);
  const urows = u.merges.map((m) => ({ id: Number(m.id), outcome: String(m.outcome) }));
  assertEquals(isReviewWaitOpen(urows), false);
  assertEquals((await recoverStuckCopilotReview(u.data, "o/r#1", "o/r", 1, "abc123", g.stuck, t)).action, "capped");
});

// PR #1915 review: a failed/unknown/unregistered recovery must never fall through to a plain POST, and
// must not spend the nudge cooldown.
for (const [name, events, opts] of [
  ["failed withdrawal", DIED, { withdrawFails: "null" }],
  ["unreadable timeline", DIED, { unreadable: true }],
  ["unreadable conflict check", DIED, { conflicted: null }],
  ["unregistered replacement", DIED, { unregistered: true }],
] as const) {
  test(`#1914 convergence: ${name} returns without a fallback POST or cooldown spend`, async () => {
    const { data, updates } = memData();
    const g = fakeGithub([...events], opts);
    g.ops.hasPending = async () => false;
    let plainPosts = 0;
    g.ops.request = async () => {
      plainPosts++;
      return "requested";
    };
    await maybeRerequestReview(data, pr, "", g.ops, 1000, at("2026-12-22T20:05:00Z"));
    assertEquals(plainPosts, 0);
    assertEquals(updates.length, 0);
  });
}

test("#1914: an unregistered replacement counts toward the cap but never opens a review wait", async () => {
  const { data, merges } = memData();
  const { stuck } = fakeGithub([...DIED], { unregistered: true });
  const r = await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, at("2026-12-22T20:05:00Z"));
  assertEquals(r.action, "unregistered");
  assertEquals(merges[0].outcome, REVIEW_RECOVERY_UNAVAILABLE_OUTCOME);
  assertEquals(isReviewWaitOpen(merges.map((m) => ({ id: Number(m.id), outcome: String(m.outcome) }))), false);
});

// Issue #1919: combined lifecycle × per-head cap × conflict scenarios.
test("#1919: a conflicted PR that becomes clean after the head's cap is spent stays capped (no extra ask)", async () => {
  const { data, merges } = memData();
  const t = at("2026-12-22T20:05:00Z");
  const clean = fakeGithub([...DIED]);
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD; i++) {
    assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", clean.stuck, t)).action, "retried");
  }
  // The PR goes conflicted: nothing is asked and no budget is recorded.
  const conflicted = fakeGithub([...DIED], { conflicted: true });
  assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", conflicted.stuck, t)).action, "conflicted");
  assertEquals(conflicted.calls, { withdraw: 0, request: 0 });
  // The conflict resolves on the SAME head: the spent cap still holds.
  const resolved = fakeGithub([...DIED]);
  assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", resolved.stuck, t)).action, "capped");
  assertEquals(resolved.calls, { withdraw: 0, request: 0 });
  assertEquals(merges.length, COPILOT_REVIEW_RECOVERIES_PER_HEAD);
});

test("#1919: conflicted polls never spend the budget — a cleaned-up PR still gets its full per-head recoveries", async () => {
  const { data, merges } = memData();
  const t = at("2026-12-22T20:05:00Z");
  const conflicted = fakeGithub([...DIED], { conflicted: true });
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD + 2; i++) {
    assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", conflicted.stuck, t)).action, "conflicted");
  }
  assertEquals(merges.length, 0);
  const clean = fakeGithub([...DIED]);
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD; i++) {
    assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", clean.stuck, t)).action, "retried");
  }
  assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", clean.stuck, t)).action, "capped");
});

test("#1919: a dead review on a head that already hit the cap is left to the escalation, in both stages", async () => {
  const { data, merges, updates } = memData();
  const t = at("2026-12-22T20:05:00Z");
  const { stuck, ops, calls } = fakeGithub([...DIED]);
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD; i++) await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, t);
  const before = { ...calls };
  const r = await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, t);
  assertEquals(r.action, "capped");
  assertEquals(r.state?.kind, "dead");
  // The convergence stage on the same head also asks nothing more — with NO pending reviewer, so
  // only the capped-head safeguard (not the pending-reviewer skip) can suppress the fallback POST.
  ops.hasPending = async () => false;
  await maybeRerequestReview(data, pr, "", ops, 1000, t);
  assertEquals(calls.withdraw, before.withdraw);
  assertEquals(merges.length, COPILOT_REVIEW_RECOVERIES_PER_HEAD);
  assertEquals(calls.request, before.request, "no fallback POST on a capped head");
  // The capped pass spends the cooldown so the capped head is not re-probed every poll.
  assertEquals(updates.length, 1);
});

test("#1919: a capped head that finishes its review is idle, not capped", async () => {
  const { data } = memData();
  const t = at("2026-12-22T20:05:00Z");
  const events = [...DIED];
  const { stuck } = fakeGithub(events);
  for (let i = 0; i < COPILOT_REVIEW_RECOVERIES_PER_HEAD; i++) await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, t);
  events.push({ event: "reviewed", submitted_at: "2026-12-22T20:04:00Z", user: { login: BOT } });
  assertEquals((await recoverStuckCopilotReview(data, "o/r#1", "o/r", 1, "abc123", stuck, t)).action, "none");
});
