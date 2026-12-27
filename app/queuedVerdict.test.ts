// The merge-loop enqueues a "ready" PR (mergeStatus="queued") and parks at `wait-landed`. This
// decision drives what the poller does next from the PR's live GitHub state. The regression it
// guards: a PR that develops a merge CONFLICT after being enqueued (#727/instance 729) must be
// EVICTED back to the mergeable gate, not left waiting forever — while a PR still legitimately in
// the queue (reported BLOCKED/UNSTABLE by GitHub) must keep waiting, never be falsely evicted. It
// also guards #702: a PR EVICTED because required checks failed on the speculative `merge_group`
// commit is NOT `DIRTY`, so a ground-truth `mergeQueueEntry === false` must classify it `evicted`
// (the old `DIRTY`-only classifier left it waiting out the full `landedWaitTimeout`, then escalated
// to a human, instead of auto-re-driving `fix-ci`).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { PrState } from "./github.ts";
import { MAX_NO_ENTRY_EVICTIONS, NO_ENTRY_EVICTED_OUTCOME, noEntryEvictionsExhausted, QUEUED_WITHOUT_ENTRY_WINDOW_MS, queuedVerdict, queuedWithoutEntryOverdue, settleNoEntryRecovery, trackUnconfirmedEntry, unexplainedQueueAbsence } from "./mergeStage.ts";
import type { DataLayer } from "@nanobpm/urban";
import { withTrackingViews } from "../test/trackingViews.ts";

function st(over: Partial<PrState>): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "CLEAN",
    failingChecks: 0,
    failingCheckNames: [],
    presentCheckNames: [],
    totalChecks: 0,
    isDraft: false,
    headRefOid: null,
    mergeQueueEntry: null,
    ...over,
  };
}

test("a landed PR advances (merge-landed)", () => {
  assertEquals(queuedVerdict(st({ merged: true, mergeStateStatus: "CLEAN" })), "landed");
  // `merged` wins even if a stale mergeStateStatus lags.
  assertEquals(queuedVerdict(st({ merged: true, mergeStateStatus: "DIRTY" })), "landed");
});

test("a DIRTY (conflicting) PR is evicted — this is the #727 wedge", () => {
  assertEquals(queuedVerdict(st({ merged: false, mergeStateStatus: "DIRTY" })), "evicted");
});

test("a PR still legitimately in the queue keeps waiting (never falsely evicted)", () => {
  // Queuing PRs commonly report these; none is a conflict, and with an unprobed/indeterminate
  // membership (`mergeQueueEntry: null`) none may evict.
  for (const s of ["CLEAN", "BLOCKED", "UNSTABLE", "BEHIND", "HAS_HOOKS", "UNKNOWN", "DRAFT"]) {
    assertEquals(queuedVerdict(st({ merged: false, mergeStateStatus: s })), "waiting", s);
  }
});

// ── #702: a merge-queue eviction caused by a red `merge_group` build leaves the head NOT `DIRTY`
// (it reverts to BLOCKED/UNSTABLE/CLEAN). Inferring from `mergeStateStatus` alone kept such a PR
// "waiting" until the PT1H `landedWaitTimeout` escalated to a human, instead of auto-re-driving
// `fix-ci`. Ground-truth `mergeQueueEntry === false` now classifies it `evicted`.

test("#702: a queued PR dropped from the queue (mergeQueueEntry=false) evicts even when not DIRTY", () => {
  // The exact CI-on-merge_group eviction shapes: no conflict, but no longer enrolled.
  for (const s of ["BLOCKED", "UNSTABLE", "CLEAN", "BEHIND", "HAS_HOOKS", "UNKNOWN"]) {
    assertEquals(queuedVerdict(st({ merged: false, mergeStateStatus: s, mergeQueueEntry: false })), "evicted", s);
  }
});

test("#702 regression: a PR still ENROLLED (mergeQueueEntry=true) but BLOCKED keeps waiting", () => {
  // A pending queue check reports BLOCKED/UNSTABLE while genuinely still in the queue — must NOT
  // evict, or every legitimately-queuing PR would thrash `arm-merge`.
  for (const s of ["BLOCKED", "UNSTABLE", "CLEAN"]) {
    assertEquals(queuedVerdict(st({ merged: false, mergeStateStatus: s, mergeQueueEntry: true })), "waiting", s);
  }
});

test("#702: indeterminate membership (mergeQueueEntry=null, e.g. Mergify/token GraphQL error) keeps waiting", () => {
  // A repo with no native merge queue (or an unreadable probe) leaves the #556 `landedWaitTimeout`
  // backstop to handle a never-lands wedge — we must not falsely evict on a perpetually-null entry.
  for (const s of ["BLOCKED", "UNSTABLE", "CLEAN"]) {
    assertEquals(queuedVerdict(st({ merged: false, mergeStateStatus: s, mergeQueueEntry: null })), "waiting", s);
  }
  // …but a real conflict still evicts regardless of an unprobed membership (token-mode path).
  assertEquals(queuedVerdict(st({ merged: false, mergeStateStatus: "DIRTY", mergeQueueEntry: null })), "evicted");
});

test("queuedWithoutEntryOverdue: a queued PR with no confirmed queue entry is bounded (#1474)", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");
  const old = new Date(now - QUEUED_WITHOUT_ENTRY_WINDOW_MS - 1).toISOString();
  const fresh = new Date(now - 60_000).toISOString();
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, old, "gh-merge", now), true);
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: false }, old, "gh-merge", now), true);
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, fresh, "gh-merge", now), false);
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: true }, old, "gh-merge", now), false);
  assertEquals(queuedWithoutEntryOverdue({ merged: true, mergeQueueEntry: null }, old, "gh-merge", now), false);
  // Mergify has no native queue entry to observe; an unknown protocol never evicts.
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, old, "mergify-queue", now), false);
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, old, null, now), false);
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, null, "gh-merge", now), false);
});

test("trackUnconfirmedEntry: the window runs from the first UNCONFIRMED observation, not the enqueue (#1474)", () => {
  const m = new Map<string, { since: string | null; firstAt: string }>();
  const since = "2026-12-18T10:00:00Z";
  const t0 = Date.parse("2026-12-18T10:25:00Z");
  // Confirmed for 25 min: nothing tracked.
  assertEquals(trackUnconfirmedEntry(m, "p", since, true, t0), null);
  // One transient null probe starts a fresh window — it is NOT overdue just because enqueue was long ago.
  const first = trackUnconfirmedEntry(m, "p", since, null, t0);
  assertEquals(first, new Date(t0).toISOString());
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, first, "gh-merge", t0 + 1000), false);
  // Persisting unconfirmed keeps the original start; past the window it is overdue.
  const later = t0 + QUEUED_WITHOUT_ENTRY_WINDOW_MS + 1;
  assertEquals(trackUnconfirmedEntry(m, "p", since, null, later), first);
  assertEquals(queuedWithoutEntryOverdue({ merged: false, mergeQueueEntry: null }, first, "gh-merge", later), true);
  // A confirmation clears it; a new generation restarts it.
  assertEquals(trackUnconfirmedEntry(m, "p", since, true, later), null);
  assertEquals(trackUnconfirmedEntry(m, "p", "2026-12-18T11:00:00Z", null, later), new Date(later).toISOString());
});

test("noEntryEvictionsExhausted: missing-entry re-arms are bounded since the last merge (#1474)", () => {
  const e = (id: number) => ({ id, outcome: NO_ENTRY_EVICTED_OUTCOME });
  assertEquals(noEntryEvictionsExhausted([e(1), e(2)]), false);
  assertEquals(noEntryEvictionsExhausted([e(1), e(2), e(3)]), true);
  assertEquals(MAX_NO_ENTRY_EVICTIONS, 3);
  assertEquals(noEntryEvictionsExhausted([e(1), e(2), e(3), { id: 4, outcome: "merged" }, e(5)]), false);
});

test("settleNoEntryRecovery: a failed/lost re-arm handoff never charges the recovery budget (#1474)", async () => {
  const rows: any[] = [];
  const data = { table: withTrackingViews(() => ({ async insert(r: any) { rows.push(r); return rows.length; } })) } as any as DataLayer;
  assertEquals(await settleNoEntryRecovery(data, "o/r#1", "x", false), false);
  assertEquals(rows.length, 0);
  assertEquals(await settleNoEntryRecovery(data, "o/r#1", "x", true), true);
  assertEquals(rows.map((r) => r.outcome), [NO_ENTRY_EVICTED_OUTCOME]);
});

test("unexplainedQueueAbsence: only a non-conflict confirmed absence with no merge-group failure (#1474 review)", () => {
  assertEquals(unexplainedQueueAbsence({ mergeQueueEntry: false, mergeStateStatus: "BLOCKED" }, null), true);
  assertEquals(unexplainedQueueAbsence({ mergeQueueEntry: false, mergeStateStatus: "DIRTY" }, null), false);
  assertEquals(unexplainedQueueAbsence({ mergeQueueEntry: false, mergeStateStatus: "BLOCKED" }, { decision: "skew" }), false);
  assertEquals(unexplainedQueueAbsence({ mergeQueueEntry: null, mergeStateStatus: "BLOCKED" }, null), false);
  // #1465 review: an unclassified automated removal is unexplained; known reasons are not.
  assertEquals(unexplainedQueueAbsence({ mergeQueueEntry: false, mergeStateStatus: "BLOCKED" }, { decision: null, removal: "other" }), true);
  assertEquals(unexplainedQueueAbsence({ mergeQueueEntry: false, mergeStateStatus: "BLOCKED" }, { decision: null, removal: "base_changed" }), false);
});
