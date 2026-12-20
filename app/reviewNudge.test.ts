// Issue #1470: the poller's Copilot review request must never treat a failed, hung, or unregistered
// request as done — it keeps the nudge cooldown unspent so the next pass retries, instead of leaving
// the loop to wait out the review-wait timeout for a review that was never requested.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { type PullRequest } from "./prSubmit.ts";
import { maybeRerequestReview, type ReviewNudgeOps, reviewRequestRegistered } from "./reviewStage.ts";

function memData() {
  const updates: Record<string, unknown>[] = [];
  const tbl = { update: (_k: string, patch: Record<string, unknown>) => { updates.push(patch); return Promise.resolve(null); } };
  return { data: { table: () => tbl } as never, updates };
}

const pr = { pr_key: "o/r#1", repo: "o/r", number: 1, last_nudge_at: null } as unknown as PullRequest;

function ops(over: Partial<ReviewNudgeOps>, calls: { request: number }): ReviewNudgeOps {
  let pendingReads = 0;
  return {
    hasPending: async () => (pendingReads++ === 0 ? false : true),
    inFlight: async () => false,
    request: async () => { calls.request++; return "requested"; },
    ...over,
  };
}

test("#1470 nudge: a registered request spends the cooldown", async () => {
  const { data, updates } = memData();
  const calls = { request: 0 };
  await maybeRerequestReview(data, pr, "t", ops({}, calls));
  assertEquals(calls.request, 1);
  assertEquals(updates.length, 1);
});

test("#1470 nudge: a failing request leaves the cooldown unspent (retried next pass)", async () => {
  const { data, updates } = memData();
  const calls = { request: 0 };
  await maybeRerequestReview(data, pr, "t", ops({ request: async () => { calls.request++; throw new Error("dial tcp: i/o timeout"); } }, calls));
  assertEquals(calls.request, 1);
  assertEquals(updates.length, 0);
});

test("#1470 nudge: a hung request is bounded and leaves the cooldown unspent", async () => {
  const { data, updates } = memData();
  const calls = { request: 0 };
  await maybeRerequestReview(data, pr, "t", ops({ request: () => { calls.request++; return new Promise(() => {}); } }, calls), 20);
  assertEquals(calls.request, 1);
  assertEquals(updates.length, 0);
});

test("#1470 nudge: a request that reports success but never registers is retried, not trusted", async () => {
  const { data, updates } = memData();
  const calls = { request: 0 };
  await maybeRerequestReview(data, pr, "t", ops({ hasPending: async () => false }, calls));
  assertEquals(calls.request, 1);
  assertEquals(updates.length, 0, "cooldown unspent: the next pass re-requests");
});

test("#1470 nudge: a request Copilot already started counts as registered", async () => {
  const { data, updates } = memData();
  const calls = { request: 0 };
  await maybeRerequestReview(data, pr, "t", ops({ hasPending: async () => false, inFlight: async () => true }, calls));
  assertEquals(updates.length, 1);
});

test("r4993854552: reviewRequestRegistered — only a pending or in-flight review confirms registration", async () => {
  const mk = (p: boolean | null, f: boolean | null | "throw") => ({
    hasPending: async () => p,
    inFlight: async () => {
      if (f === "throw") throw new Error("x");
      return f;
    },
  });
  assertEquals(await reviewRequestRegistered(mk(true, false), "o/r", 1), true);
  assertEquals(await reviewRequestRegistered(mk(false, true), "o/r", 1), true);
  assertEquals(await reviewRequestRegistered(mk(false, false), "o/r", 1), false);
  assertEquals(await reviewRequestRegistered(mk(null, "throw"), "o/r", 1), false);
});
