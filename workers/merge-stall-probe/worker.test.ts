// pr.merge-stall-probe — issue #951: the probe must re-read PR state before the merge loop can
// escalate. A PR that already MERGED (a human queued it while the loop waited) must surface `ready`
// so `gw-merge-stall` routes it to `attempt-merge` (whose already-merged short-circuit ends the loop
// as merged) instead of exhausting the stall budget into a "merge-blocked" escalation.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import type { PrState } from "../../app/github.ts";
import { _clearMergeProtocolCache, DEFAULT_MERGE_PROTOCOL, loadMergeProtocolChecked, type MergeProtocol } from "../../app/mergeProtocol.ts";
import { noopLog } from "../../test/log.ts";
import { accountStall, makeHandler } from "./worker.ts";

function state(over: Partial<PrState>): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "BLOCKED",
    failingChecks: 0,
    failingCheckNames: [],
    presentCheckNames: ["build", "Mergify Merge Queue"],
    pendingCheckNames: [],
    checkGateConclusions: { build: ["SUCCESS"], "Mergify Merge Queue": ["NEUTRAL"] },
    totalChecks: 2,
    isDraft: false,
    headRefOid: "abc",
    mergeQueueEntry: null,
    unresolvedThreads: 0,
    ...over,
  };
}

const MERGIFY: MergeProtocol = {
  ...DEFAULT_MERGE_PROTOCOL,
  land: { method: "mergify-queue", comment: "@mergifyio queue" },
  requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }],
};

async function run(st: PrState, protocol: MergeProtocol | null, isUpdatePending = false): Promise<Record<string, unknown>> {
  const handler = makeHandler({
    readState: () => Promise.resolve(st),
    readProtocol: () => Promise.resolve(protocol),
    isUpdatePending: () => isUpdatePending,
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog() };
  return (await handler(job, app)) as Record<string, unknown>;
}

async function runNullRead(isUpdatePending = false): Promise<Record<string, unknown>> {
  const handler = makeHandler({
    readState: () => Promise.reject(new Error("GitHub unreachable")),
    readProtocol: () => Promise.resolve(null),
    isUpdatePending: () => isUpdatePending,
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog() };
  return (await handler(job, app)) as Record<string, unknown>;
}

test("merge-stall-probe: a PR already MERGED surfaces `ready` (never an escalation) (#951)", async () => {
  const out = await run(state({ merged: true, state: "merged", mergeStateStatus: "UNKNOWN" }), MERGIFY);
  assertEquals(out.mergeState, "ready");
});

test("merge-stall-probe: a CLOSED PR surfaces `ready` so attempt-merge abandons it (#951)", async () => {
  const out = await run(state({ state: "closed", mergeStateStatus: "UNKNOWN" }), null);
  assertEquals(out.mergeState, "ready");
});

test("merge-stall-probe: green PR awaiting `@mergifyio queue` is `ready`, not a review stall (#951)", async () => {
  const out = await run(state({}), MERGIFY);
  assertEquals(out.mergeState, "ready");
});

test("merge-stall-probe: BLOCKED gh-merge PR with green checks still waits (#951)", async () => {
  const out = await run(state({}), { ...MERGIFY, land: { method: "gh-merge" } });
  assertEquals(out.mergeState, "waiting");
});

// Issue #951 review: while an accepted (async) update-branch still exposes the old head, the probe
// must NOT classify that head's stale check failures as `blocked` (which starts fix-ci / escalates).
// It defers to `waiting` (bounded re-poll) until the head moves or the remedy's window lapses.
test("merge-stall-probe: a blocked verdict on a pending-update old head defers to waiting (#951)", async () => {
  const blocked = state({ failingChecks: 1, failingCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] } });
  // Sanity: without a pending update this IS blocked (would route to fix-ci).
  assertEquals((await run(blocked, MERGIFY, false)).mergeState, "blocked");
  // With the update still pending on this head, the probe holds remediation.
  const held = await run(blocked, MERGIFY, true);
  assertEquals(held.mergeState, "waiting");
  // The hold is surfaced so gw-merge-stall re-polls past the stall cap (only for this hold).
  assertEquals(held.updatePending, true);
  assertEquals((await run(blocked, MERGIFY, false)).updatePending, false);
});

test("merge-stall-probe: a non-blocked verdict is never downgraded by a pending update (#951)", async () => {
  // A ready PR stays ready even if (spuriously) an update is pending — the hold only masks `blocked`.
  const out = await run(state({}), MERGIFY, true);
  assertEquals(out.mergeState, "ready");
});

// PR #953 review: a probe that emits `updatePending: true` is followed (next re-poll) by a read that
// does NOT recompute the hold — a failed/null state read, or a terminal (merged/closed) liveness
// short-circuit. Those paths must explicitly clear the flag: an omitted field would leave the stale
// `true` standing, and `gw-merge-stall` would keep bypassing the stall cap on it even after the
// remedy's bounded hold expired — a GitHub outage would turn the bounded hold into an indefinite
// re-poll.
test("merge-stall-probe: a failed/null state read clears updatePending (no stale cap bypass) (#953)", async () => {
  const out = await runNullRead(true);
  assertEquals(out.mergeState, "waiting");
  assertEquals(out.updatePending, false);
});

test("merge-stall-probe: a terminal (merged/closed) read clears updatePending (#953)", async () => {
  const merged = await run(state({ merged: true, state: "merged", mergeStateStatus: "UNKNOWN" }), MERGIFY, true);
  assertEquals(merged.mergeState, "ready");
  assertEquals(merged.updatePending, false);
  const closed = await run(state({ state: "closed", mergeStateStatus: "UNKNOWN" }), null, true);
  assertEquals(closed.mergeState, "ready");
  assertEquals(closed.updatePending, false);
});

// ── Issue #1215: per-head stall accounting ──
const base = { rounds: 2, max: 3, prevHead: "h1", prevPendingSince: null, head: "h1", timeout: "PT90M", nowMs: Date.parse("2026-12-14T01:00:00Z") };

test("accountStall: a non-pending waiting probe charges one stall round", () => {
  const a = accountStall({ ...base, mergeState: "waiting", pendingNames: [] });
  assertEquals(a.stallRoundsNext, 3);
  assertEquals(a.pendingHold, false);
});

test("accountStall: pending checks inside the timeout hold without charging the stall budget", () => {
  const a = accountStall({ ...base, prevPendingSince: "2026-12-14T00:20:00Z", mergeState: "waiting", pendingNames: ["build"] });
  assertEquals(a.stallRoundsNext, 2);
  assertEquals(a.pendingHold, true);
  assertEquals(a.pendingTimedOut, false);
  assertEquals(a.checksPendingSince, "2026-12-14T00:20:00.000Z");
  assertEquals(a.pendingMinutes, 40);
});

test("accountStall: the first pending observation starts the clock now", () => {
  const a = accountStall({ ...base, mergeState: "waiting", pendingNames: ["build"] });
  assertEquals(a.checksPendingSince, "2026-12-14T01:00:00.000Z");
  assertEquals(a.pendingHold, true);
});

test("accountStall: pending past the timeout forces escalation and names the checks", () => {
  const a = accountStall({ ...base, rounds: 0, prevPendingSince: "2026-12-13T23:00:00Z", mergeState: "waiting", pendingNames: ["build", "e2e"] });
  assertEquals(a.pendingTimedOut, true);
  assertEquals(a.pendingHold, false);
  assertEquals(a.stallRoundsNext, 4); // > mergeStallMax
  assertEquals(a.pendingChecksList, "build, e2e");
  assertEquals(a.pendingMinutes, 120);
});

test("accountStall: a head change resets the stall rounds and the pending clock", () => {
  const a = accountStall({ ...base, rounds: 3, head: "h2", prevPendingSince: "2026-12-13T20:00:00Z", mergeState: "waiting", pendingNames: ["build"] });
  assertEquals(a.stallHead, "h2");
  assertEquals(a.stallRoundsNext, 0);
  assertEquals(a.checksPendingSince, "2026-12-14T01:00:00.000Z");
  assertEquals(a.pendingHold, true);
  const b = accountStall({ ...base, rounds: 3, head: "h2", mergeState: "waiting", pendingNames: [] });
  assertEquals(b.stallRoundsNext, 1);
});

test("accountStall: an unreadable probe preserves the pending clock (no fresh budget)", () => {
  const a = accountStall({ ...base, head: null, prevPendingSince: "2026-12-13T23:00:00Z", mergeState: "waiting", pendingNames: [], unreadable: true });
  assertEquals(a.checksPendingSince, "2026-12-13T23:00:00Z");
  const b = accountStall({ ...base, prevPendingSince: "2026-12-13T23:00:00Z", mergeState: "ready", pendingNames: [] });
  assertEquals(b.checksPendingSince, null);
});

test("merge-stall-probe: an unreadable merge policy keeps the pending clock on an unchanged head (#1219)", async () => {
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 })),
    readProtocol: () => Promise.resolve(null),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, stallHead: "abc", checksPendingSince: "2026-12-13T23:00:00Z" } };
  const out = (await handler(job, { log: noopLog() } as any)) as Record<string, unknown>;
  assertEquals(out.checksPendingSince, "2026-12-13T23:00:00Z");
});

test("loadMergeProtocolChecked: a failed refresh returns the last good policy, never the empty default (#1219)", async () => {
  _clearMergeProtocolCache();
  const block = "```merge-protocol\n{\"requiredChecks\":[\"build\"]}\n```";
  const good = await loadMergeProtocolChecked("o/fail", "", (_r, p) => Promise.resolve(p === "AGENTS.md" ? block : null));
  assertEquals(good?.requiredChecks.map((c) => c.name), ["build"]);
  const never = await loadMergeProtocolChecked("o/other", "", () => Promise.reject(new Error("HTTP 502")));
  assertEquals(never, null);
  // Expire the cached o/fail entry, then fail its refresh: the last good policy must survive and
  // the failed refresh must not re-stamp the cache, so the next call retries the read.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 6 * 60_000;
    let calls = 0;
    const failing = () => {
      calls++;
      return Promise.reject(new Error("HTTP 502"));
    };
    const stale = await loadMergeProtocolChecked("o/fail", "", failing);
    assertEquals(stale?.requiredChecks.map((c) => c.name), ["build"]);
    assertEquals(calls, 1);
    const retried = await loadMergeProtocolChecked("o/fail", "", failing);
    assertEquals(retried?.requiredChecks.map((c) => c.name), ["build"]);
    assertEquals(calls, 2);
  } finally {
    Date.now = realNow;
  }
  const absent = await loadMergeProtocolChecked("o/absent", "", () => Promise.resolve(null));
  assertEquals(absent?.requiredChecks.length, 0);
  _clearMergeProtocolCache();
});

test("merge-stall-probe: a CLEAN head with a pending merge-group skew enters fix-ci, never `ready` (#1391 review)", async () => {
  const rec = (id: number, decision: string) => ({
    id,
    outcome: "merge-group-failed",
    detail: JSON.stringify({ head: "abc", checks: ["check-migrations"], attribution: "culprit", decision, excerpt: "" }),
  });
  const rows: Record<string, unknown>[] = [rec(1, "transient"), rec(2, "skew")];
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ mergeStateStatus: "CLEAN" })),
    readProtocol: () => Promise.resolve(DEFAULT_MERGE_PROTOCOL),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { jobKey: "11", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = {
    log: noopLog(),
    data: { table: () => ({ find: async () => rows, insert: async (r: Record<string, unknown>) => void rows.push({ id: rows.length + 1, ...r }) }) },
  };
  const out = (await handler(job, app)) as Record<string, unknown>;
  assertEquals(out.mergeState, "blocked");
  assertEquals(String(out.failingChecksList).includes("check-migrations"), true);
  // PR #1395 review: a RETRY of the same job (completion failed after the marker was written)
  // replays `blocked` instead of re-enqueueing, and writes no second marker.
  const retry = (await handler(job, app)) as Record<string, unknown>;
  assertEquals(retry.mergeState, "blocked");
  assertEquals(rows.length, 3);
  // Consumed: a later probe (a new job) on the same head is `ready` again (fresh budget after the fix round).
  const again = (await handler({ ...job, jobKey: "12" }, app)) as Record<string, unknown>;
  assertEquals(again.mergeState, "ready");
});

// PR #1307 review: the poller's bounded fresh-head-run nudges can exhaust AFTER the mergeable-wait
// timer withdrew the `merge-ready` subscription. The probe (the live token) must escalate
// `no-head-run` itself from the shared exhaustion predicate, and reset the budget once it does.
const REOPEN: MergeProtocol = { ...DEFAULT_MERGE_PROTOCOL, freshHeadRun: "reopen", requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }] };
async function runWithRow(row: Record<string, unknown> | null, parked = true): Promise<{ out: Record<string, unknown>; resets: string[] }> {
  const resets: string[] = [];
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 })),
    readProtocol: () => Promise.resolve(REOPEN),
    isUpdatePending: () => false,
    now: () => Date.parse("2026-01-01T01:00:00Z"),
    readPrRow: async () => row as never,
    resetFreshHeadRun: async (_d, k) => {
      resets.push(k);
      return parked;
    },
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog(), data: {} };
  return { out: (await handler(job, app)) as Record<string, unknown>, resets };
}

test("merge-stall-probe: exhausted fresh-head-run budget on this head escalates no-head-run and resets (PR #1307)", async () => {
  const { out, resets } = await runWithRow({ fresh_head_run_head: "abc", fresh_head_run_attempts: 99, fresh_head_run_at: "2026-01-01T00:00:00Z" });
  assertEquals(out.mergeState, "no-head-run");
  assertEquals(resets, ["o/r#1"]);
});

test("merge-stall-probe: a lost park (row already left waiting_merge, e.g. a concurrent poll) never routes no-head-run (PR #1307)", async () => {
  const { out, resets } = await runWithRow({ fresh_head_run_head: "abc", fresh_head_run_attempts: 99, fresh_head_run_at: "2026-01-01T00:00:00Z" }, false);
  assertEquals(out.mergeState, "waiting");
  assertEquals(resets, ["o/r#1"]);
});

test("merge-stall-probe: a budget for an OLD head (late head change) is not exhausted — keeps waiting (PR #1307)", async () => {
  const { out, resets } = await runWithRow({ fresh_head_run_head: "old", fresh_head_run_attempts: 99, fresh_head_run_at: "2026-01-01T00:00:00Z" });
  assertEquals(out.mergeState, "waiting");
  assertEquals(resets, []);
});

test("merge-stall-probe: an unreadable PR row never fabricates no-head-run (PR #1307)", async () => {
  const { out } = await runWithRow(null);
  assertEquals(out.mergeState, "waiting");
});

test("merge-stall-probe: a redelivery after a failed completion replays the parked no-head-run verdict (PR #1307)", async () => {
  // The row as the first delivery's park left it: `merging`, budget reset, verdict keyed by job.
  const row: Record<string, unknown> = { fresh_head_run_head: "abc", fresh_head_run_attempts: 99, fresh_head_run_at: "2026-01-01T00:00:00Z", status: "waiting_merge" };
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 })),
    readProtocol: () => Promise.resolve(REOPEN),
    isUpdatePending: () => false,
    now: () => Date.parse("2026-01-01T01:00:00Z"),
    readPrRow: async () => ({ ...row }) as never,
    resetFreshHeadRun: async (_d, _k, _prev, jobKey) => {
      if (row.status !== "waiting_merge") return false;
      Object.assign(row, { status: "merging", no_head_run_job_key: jobKey, fresh_head_run_head: null, fresh_head_run_attempts: 0, fresh_head_run_at: null });
      return true;
    },
  });
  const job: any = { jobKey: "41", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog(), data: {} };
  assertEquals(((await handler(job, app)) as Record<string, unknown>).mergeState, "no-head-run");
  // Job completion failed; the engine redelivers the SAME job against the parked row.
  assertEquals(((await handler(job, app)) as Record<string, unknown>).mergeState, "no-head-run");
  // A different job never replays another job's verdict.
  assertEquals(((await handler({ ...job, jobKey: "42" }, app)) as Record<string, unknown>).mergeState, "waiting");
});

test("merge-stall-probe: a redelivery while GitHub is unreadable still replays the parked no-head-run verdict (PR #1307)", async () => {
  const row = { status: "merging", no_head_run_job_key: "41" };
  const handler = makeHandler({
    readState: () => Promise.reject(new Error("github down")),
    readProtocol: () => Promise.resolve(REOPEN),
    isUpdatePending: () => false,
    now: () => Date.parse("2026-01-01T01:00:00Z"),
    readPrRow: async () => ({ ...row }) as never,
  });
  const job: any = { jobKey: "41", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog(), data: {} };
  assertEquals(((await handler(job, app)) as Record<string, unknown>).mergeState, "no-head-run");
  // Another job during the outage still falls back to `waiting`.
  assertEquals(((await handler({ ...job, jobKey: "42" }, app)) as Record<string, unknown>).mergeState, "waiting");
});

for (const terminal of ["merged", "closed"] as const) {
  test(`merge-stall-probe: a redelivery that reads a ${terminal} PR confirms the terminal state instead of replaying no-head-run (PR #1307)`, async () => {
    const handler = makeHandler({
      readState: () => Promise.resolve(state({ state: terminal, merged: terminal === "merged" })),
      readProtocol: () => Promise.resolve(REOPEN),
      isUpdatePending: () => false,
      now: () => Date.parse("2026-01-01T01:00:00Z"),
      readPrRow: async () => ({ status: "merging", no_head_run_job_key: "41" }) as never,
    });
    const job: any = { jobKey: "41", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
    const app: any = { log: noopLog(), data: {} };
    assertEquals(((await handler(job, app)) as Record<string, unknown>).mergeState, "ready");
  });
}

test("merge-stall-probe: a failed read of the verdict row propagates instead of completing without it (PR #1307)", async () => {
  const handler = makeHandler({
    readState: () => Promise.reject(new Error("github down")),
    readProtocol: () => Promise.resolve(REOPEN),
    isUpdatePending: () => false,
    now: () => Date.parse("2026-01-01T01:00:00Z"),
    readPrRow: async () => {
      throw new Error("db unavailable");
    },
  });
  const job: any = { jobKey: "41", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog(), data: {} };
  await assertRejects(() => handler(job, app), Error, "db unavailable");
});

// PR #1307 review: a probe that lands between `ready --undo` and ready restoration sees a transient
// draft. While the same-head nudge is unfinished it must hold, not emit a draft verdict.
async function runDraft(row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ isDraft: true, mergeStateStatus: "DRAFT", presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 })),
    readProtocol: () => Promise.resolve(REOPEN),
    isUpdatePending: () => false,
    now: () => Date.parse("2026-01-01T01:00:00Z"),
    readPrRow: async () => row as never,
    resetFreshHeadRun: async () => true,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  return (await handler(job, { log: noopLog(), data: {} } as any)) as Record<string, unknown>;
}

test("merge-stall-probe: a draft seen mid-nudge (unfinished same-head claim) holds as an update-pending wait (PR #1307)", async () => {
  const out = await runDraft({ fresh_head_run_head: "abc", fresh_head_run_attempts: 1, fresh_head_run_at: "2026-01-01T00:59:00Z" });
  assertEquals(out.mergeState, "waiting");
  assertEquals(out.updatePending, true);
});

test("merge-stall-probe: a draft after the nudge completed (or for another head) is still a draft verdict (PR #1307)", async () => {
  const done = await runDraft({ fresh_head_run_head: "abc", fresh_head_run_attempts: 1, fresh_head_run_at: "2026-01-01T00:59:00Z", fresh_head_run_done_at: "2026-01-01T00:59:30Z" });
  assertEquals(done.mergeState, "draft");
  const other = await runDraft({ fresh_head_run_head: "old", fresh_head_run_attempts: 1, fresh_head_run_at: "2026-01-01T00:59:00Z" });
  assertEquals(other.mergeState, "draft");
});
