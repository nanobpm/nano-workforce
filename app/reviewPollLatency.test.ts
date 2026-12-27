// Issue #1390 — shorter review-wait poll latency. The poller's review pass was sequential inside a
// ~10-minute full pass, so a PR that parked just after its slot was first visited 15–20 minutes later.
// The pass now visits oldest-park first, with bounded concurrency, on its own faster cadence (main.ts).
// (The timer-side backstop is the review-wait timeout reconcile, #791.)

import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { orderReviewWaits } from "./reviewStage.ts";
import { type GithubQuota, reviewPassAllowed } from "./githubTransient.ts";

test("#1390 poller: the review pass visits the oldest park (nearest its timeout) first", () => {
  const rows = [
    { pr_key: "c", waiting_since: null },
    { pr_key: "b", waiting_since: "2026-12-17T08:07:40.500Z" },
    { pr_key: "a", waiting_since: "2026-12-17T08:04:20Z" },
  ];
  assertEquals(
    orderReviewWaits(rows).map((r) => r.pr_key),
    ["a", "b", "c"],
  );
});


test("#1390 review loop schedule: independent of the full pass, gated only by shared quota", () => {
  const now = new Date("2026-12-17T10:00:00Z");
  const reset = new Date("2026-12-17T10:30:00Z");
  const pool = (remaining: number, passCost: number | null = null): GithubQuota => ({ resource: "core", remaining, limit: 5000, resetAt: reset, observedAt: now, consumed: true, passCost });
  assert(reviewPassAllowed(60_000, [], now), "no observation yet → allowed");
  assert(reviewPassAllowed(60_000, [pool(4000)], now), "ample quota → allowed");
  assert(!reviewPassAllowed(60_000, [pool(0)], now), "exhausted → skipped");
  assert(!reviewPassAllowed(60_000, [{ ...pool(100), reviewPassCost: 50 }], now), "cannot fund the cadence → skipped");
});

test("#1390 review loop budgets on the review-sweep cost, not the full-poll cost", () => {
  const now = new Date("2026-12-17T10:00:00Z");
  const reset = new Date("2026-12-17T10:30:00Z");
  // 300 left over 30 min: a 200-call full poll fits once (way slower than 60s), a 5-call review sweep fits 60×.
  const q: GithubQuota = { resource: "core", remaining: 300, limit: 5000, resetAt: reset, observedAt: now, consumed: true, passCost: 200, reviewPassCost: 5 };
  assert(reviewPassAllowed(60_000, [q], now), "budget funds a review sweep at cadence → allowed even though a full poll is not");
  assert(!reviewPassAllowed(60_000, [{ ...q, reviewPassCost: 50 }], now), "review sweep itself unfundable → skipped");
});

