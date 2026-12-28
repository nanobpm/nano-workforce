// pr.merge-stall-probe — issue #951: the probe must re-read PR state before the merge loop can
// escalate. A PR that already MERGED (a human queued it while the loop waited) must surface `ready`
// so `gw-merge-stall` routes it to `attempt-merge` (whose already-merged short-circuit ends the loop
// as merged) instead of exhausting the stall budget into a "merge-blocked" escalation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertEquals } from "#test-assert";
import type { PrState } from "../../app/github.ts";
import { _clearMergeProtocolCache, DEFAULT_MERGE_PROTOCOL, loadMergeProtocolChecked, type MergeProtocol } from "../../app/mergeProtocol.ts";
import { noopLog } from "../../test/log.ts";
import { accountStall, makeHandler, readStallProtocol } from "./worker.ts";

function state(over: Partial<PrState>): PrState {
  return {
    baseRefName: "main",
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
    recordConflict: () => {},
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog(), data: { table: () => ({ find: async () => [] }) } };
  return (await handler(job, app)) as Record<string, unknown>;
}

async function runNullRead(isUpdatePending = false): Promise<Record<string, unknown>> {
  const handler = makeHandler({
    readState: () => Promise.reject(new Error("GitHub unreachable")),
    readProtocol: () => Promise.resolve(null),
    isUpdatePending: () => isUpdatePending,
    recordConflict: () => {},
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = { log: noopLog(), data: { table: () => ({ find: async () => [] }) } };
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
    recordConflict: () => {},
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, stallHead: "abc", checksPendingSince: "2026-12-13T23:00:00Z" } };
  const out = (await handler(job, { log: noopLog(), data: { table: () => ({ find: async () => [] }) } } as any)) as Record<string, unknown>;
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

// PR #1396 review: a transient policy-read failure must not reset the pending-check budget. The
// GitHub-required-checks completion used to turn an unreadable (null) protocol into the default one,
// which hid the read failure from `accountStall` and restarted the pending clock.
test("an unreadable policy between pending probes keeps the original pending deadline", async () => {
  let fetched = false;
  const read = (load: () => Promise<MergeProtocol | null>) =>
    readStallProtocol("o/r", "", load, async () => {
      fetched = true;
      return [{ name: "rustfmt" }];
    });
  assertEquals(await read(async () => null), null);
  assertEquals(fetched, false);
  const ok = await read(async () => DEFAULT_MERGE_PROTOCOL);
  assertEquals(ok?.githubRequiredChecks, [{ name: "rustfmt" }]);

  const since = "2026-01-01T00:00:00.000Z";
  const base = { rounds: 0, max: 3, prevHead: "h", head: "h", mergeState: "waiting", pendingNames: ["ci"], timeout: "PT30M" };
  // first probe: pending, clock already started; then a failing policy read in between; then pending again.
  const mid = accountStall({ ...base, prevPendingSince: since, pendingNames: [], unreadable: (await read(async () => null)) === null, nowMs: Date.parse(since) + 10 * 60_000 });
  assertEquals(mid.checksPendingSince, since);
  const after = accountStall({ ...base, prevPendingSince: mid.checksPendingSince, nowMs: Date.parse(since) + 31 * 60_000 });
  assertEquals(after.pendingTimedOut, true);
});

test("merge-stall-probe: a PR whose parked repo-lock hold is not yet back waits — no merge work dispatched (#1316 review)", async () => {
  const blocked = state({ failingChecks: 1, failingCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] } });
  const probe = (held: boolean) =>
    makeHandler({
      readState: () => Promise.resolve(blocked),
      readProtocol: () => Promise.resolve(MERGIFY),
      isUpdatePending: () => false,
      now: () => 0,
      reacquireLock: async () => held,
    });
  // biome-ignore lint/suspicious/noExplicitAny: job/app doubles
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  // biome-ignore lint/suspicious/noExplicitAny: job/app doubles
  const app: any = { log: noopLog(), data: { table: () => ({ find: async () => [] }) }, engine: null };
  const waiting = (await probe(false)(job, app)) as Record<string, unknown>;
  assertEquals(waiting.mergeState, "waiting");
  assertEquals(waiting.updatePending, true, "re-polls past the stall cap while waiting on the lock");
  assertEquals(((await probe(true)(job, app)) as Record<string, unknown>).mergeState, "blocked");
});

test("merge-stall-probe: a repo-lock wait does not spend the stall budget; a head change still resets it (#1364 review)", async () => {
  const blocked = state({ failingChecks: 1, failingCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] } });
  const probe = makeHandler({
    readState: () => Promise.resolve(blocked),
    readProtocol: () => Promise.resolve(MERGIFY),
    isUpdatePending: () => false,
    now: () => 0,
    reacquireLock: async () => false,
  });
  // biome-ignore lint/suspicious/noExplicitAny: app double
  const app: any = { log: noopLog(), data: { table: () => ({ find: async () => [] }) }, engine: null };
  const vars = { prKey: "o/r#1", repo: "o/r", prNumber: 1, mergeStallRounds: 2, stallHead: blocked.headRefOid };
  // biome-ignore lint/suspicious/noExplicitAny: job double
  const same = (await probe({ variables: vars } as any, app)) as Record<string, unknown>;
  assertEquals(same.mergeState, "waiting");
  assertEquals(same.stallRoundsNext, 2, "a lock wait carries the round count unchanged");
  // biome-ignore lint/suspicious/noExplicitAny: job double
  const moved = (await probe({ variables: { ...vars, stallHead: "old-head" } } as any, app)) as Record<string, unknown>;
  assertEquals(moved.stallRoundsNext, 0, "a head change still resets the budget");
});

test("merge-stall-probe: a work verdict whose claim is refused (lane / lock) waits without spending the budget (#1364 review)", async () => {
  const blocked = state({ failingChecks: 1, failingCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] } });
  const seen: string[] = [];
  const probe = (ok: boolean) =>
    makeHandler({
      readState: () => Promise.resolve(blocked),
      readProtocol: () => Promise.resolve(MERGIFY),
      isUpdatePending: () => false,
      now: () => 0,
      reacquireLock: async () => true,
      commitWork: async (_d, _e, _k, verdict) => {
        seen.push(verdict);
        return ok;
      },
    });
  // biome-ignore lint/suspicious/noExplicitAny: app double
  const app: any = { log: noopLog(), data: { table: () => ({ find: async () => [] }) }, engine: null };
  // biome-ignore lint/suspicious/noExplicitAny: job double
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, mergeStallRounds: 1, stallHead: blocked.headRefOid } };
  const refused = (await probe(false)(job, app)) as Record<string, unknown>;
  assertEquals(refused.mergeState, "waiting");
  assertEquals(refused.stallRoundsNext, 1);
  assertEquals(((await probe(true)(job, app)) as Record<string, unknown>).mergeState, "blocked");
  assertEquals(seen, ["blocked", "blocked"]);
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
    recordConflict: () => {},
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

test("merge-stall-probe: an unmet queue condition escalates naming it, never fix-ci or `ready` (#2058)", async () => {
  const rows: Record<string, unknown>[] = [
    { id: 1, outcome: "merge-group-failed", detail: JSON.stringify({ head: "abc", checks: ["label=ready-to-land"], attribution: "unattributed", decision: "unmet-condition", excerpt: "" }) },
  ];
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ mergeStateStatus: "CLEAN" })),
    readProtocol: () => Promise.resolve(DEFAULT_MERGE_PROTOCOL),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { jobKey: "31", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = {
    log: noopLog(),
    data: { table: () => ({ find: async () => rows, insert: async (r: Record<string, unknown>) => void rows.push({ id: rows.length + 1, ...r }) }) },
  };
  const out = (await handler(job, app)) as Record<string, unknown>;
  assertEquals(out.mergeState, "dequeued-manual");
  assertEquals(String(out.failingChecksList).includes("`label=ready-to-land`"), true);
});

test("merge-stall-probe: a confirmed own failure routes to fix-ci even when the head reads `waiting` (issue #1465 review)", async () => {
  const rows: Record<string, unknown>[] = [
    { id: 1, outcome: "merge-group-failed", detail: JSON.stringify({ head: "abc", checks: ["build"], attribution: "culprit", decision: "own-failure", excerpt: "" }) },
  ];
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ failingChecks: -1 })),
    readProtocol: () => Promise.resolve(DEFAULT_MERGE_PROTOCOL),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { jobKey: "21", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = {
    log: noopLog(),
    data: { table: () => ({ find: async () => rows, insert: async (r: Record<string, unknown>) => void rows.push({ id: rows.length + 1, ...r }) }) },
  };
  const before = (await run(state({ failingChecks: -1 }), DEFAULT_MERGE_PROTOCOL)).mergeState;
  assertEquals(before, "waiting");
  const out = (await handler(job, app)) as Record<string, unknown>;
  assertEquals(out.mergeState, "blocked");
  assertEquals(rows.length, 2);
});

test("merge-stall-probe: an unreadable merges audit fails the job instead of returning `ready` (issue #1465 review)", async () => {
  const handler = makeHandler({
    readState: () => Promise.resolve(state({ mergeStateStatus: "CLEAN" })),
    readProtocol: () => Promise.resolve(DEFAULT_MERGE_PROTOCOL),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { jobKey: "31", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = {
    log: noopLog(),
    data: { table: () => ({ find: async () => { throw new Error("db unavailable"); }, insert: async () => undefined }) },
  };
  await assert.rejects(handler(job, app), /db unavailable/);
});

test("merge-stall-probe: a confirmed own failure on a `blocked` head consumes its decision (issue #1465 review)", async () => {
  const rows: Record<string, unknown>[] = [
    { id: 1, outcome: "merge-group-failed", detail: JSON.stringify({ head: "abc", checks: ["build"], attribution: "culprit", decision: "own-failure", excerpt: "" }) },
  ];
  const red = state({ mergeStateStatus: "BLOCKED", failingChecks: 1, failingCheckNames: ["build"] });
  assertEquals((await run(red, DEFAULT_MERGE_PROTOCOL)).mergeState, "blocked");
  const handler = makeHandler({
    readState: () => Promise.resolve(red),
    readProtocol: () => Promise.resolve(DEFAULT_MERGE_PROTOCOL),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { jobKey: "41", variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  const app: any = {
    log: noopLog(),
    data: { table: () => ({ find: async () => rows, insert: async (r: Record<string, unknown>) => void rows.push({ id: rows.length + 1, ...r }) }) },
  };
  const out = (await handler(job, app)) as Record<string, unknown>;
  assertEquals(out.mergeState, "blocked");
  assertEquals(rows.length, 2);
});

test("loadMergeProtocolChecked: a MALFORMED descriptor is unreadable (null), never the default-on policy (PR #1457)", async () => {
  _clearMergeProtocolCache();
  const good = "```merge-protocol\n{\"closerLookAssessor\": false}\n```";
  const ok = await loadMergeProtocolChecked("o/mal", "", (_r, p) => Promise.resolve(p === "AGENTS.md" ? good : null));
  assertEquals(ok?.closerLookAssessor, false);
  _clearMergeProtocolCache();
  for (const bad of ["{ not json", "[1,2]", "42"]) {
    const out = await loadMergeProtocolChecked("o/mal", "", (_r, p) => Promise.resolve(p === ".github/merge-protocol.json" ? bad : null));
    assertEquals(out, null, bad);
  }
  _clearMergeProtocolCache();
});

async function runWithMarker(st: PrState, marker: string | null): Promise<Record<string, unknown>> {
  const handler = makeHandler({
    readState: () => Promise.resolve(st),
    readProtocol: () => Promise.resolve(MERGIFY),
    isUpdatePending: () => false,
    now: () => 0,
  });
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1, mergeStallRounds: 0, mergeStallMax: 3 } };
  const app: any = {
    log: noopLog(),
    data: { table: () => ({ find: () => Promise.resolve(marker === null ? [] : [{ pr_key: "o/r#1", fresh_head_run_head: marker }]) }) },
  };
  return (await handler(job, app)) as Record<string, unknown>;
}

test("merge-stall-probe: a draft that is a pending app-owned toggle on this head defers as `waiting` (PR #1480 review)", async () => {
  for (const marker of ["toggle-converted:abc@2", "toggle-pending:abc@2"]) {
    const out = await runWithMarker(state({ isDraft: true, mergeStateStatus: "DRAFT" }), marker);
    assertEquals(out.mergeState, "waiting");
    // Still charged a stall round, so the deferral is bounded by mergeStallMax.
    assertEquals(out.stallRoundsNext, 1);
  }
});

test("merge-stall-probe: a draft with no toggle marker (or one for another head) still escalates as `draft`", async () => {
  for (const marker of [null, "abc", "toggle-converted:old@2"]) {
    const out = await runWithMarker(state({ isDraft: true, mergeStateStatus: "DRAFT" }), marker);
    assertEquals(out.mergeState, "draft");
  }
});

test("merge-stall-probe: a toggle deferral with a required check ABSENT still charges the stall budget, not the pending-CI clock (PR #1480 review)", async () => {
  const st = state({ isDraft: true, mergeStateStatus: "DRAFT", presentCheckNames: [], checkGateConclusions: {}, totalChecks: 0 });
  const out = await runWithMarker(st, "toggle-converted:abc@2");
  assertEquals(out.mergeState, "waiting");
  assertEquals(out.stallRoundsNext, 1);
  assertEquals(out.pendingHold, false);
  assertEquals(out.pendingChecksList, "");
});

test("a conflict the probe routes straight to rebase is recorded for the hot-spot tracker (PR #1506 review)", async () => {
  const calls: unknown[][] = [];
  const mk = (st: PrState, protocol: MergeProtocol | null = null) =>
    makeHandler({
      readState: () => Promise.resolve(st),
      readProtocol: () => Promise.resolve(protocol),
      isUpdatePending: () => false,
      recordConflict: (_d, repo, n, sha) => {
        calls.push([repo, n, sha]);
      },
      now: () => 0,
    });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles for the handler
  const job: any = { variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles for the handler
  const app: any = { log: noopLog(), data: { table: () => ({ find: async () => [] }) } };
  const out = (await mk(state({ mergeStateStatus: "DIRTY", headRefOid: "h1" }))(job, app)) as Record<string, unknown>;
  assertEquals(out.mergeState, "conflict");
  assertEquals(calls, [["o/r", 1, "h1"]]);
  await mk(state({ mergeStateStatus: "CLEAN" }))(job, app);
  assertEquals(calls.length, 1);
  // A DIRTY head that also has a failing check classifies as `blocked`, but it is still a genuine
  // conflict episode: recording keys on GitHub's DIRTY state, not on the remediation verdict.
  await mk(
    state({ mergeStateStatus: "DIRTY", headRefOid: "h2", failingChecks: 1, failingCheckNames: ["build"], checkGateConclusions: { build: ["FAILURE"] } }),
    MERGIFY,
  )(job, app);
  assertEquals(calls[1], ["o/r", 1, "h2"]);
});

test("a DIRTY head is recorded even when the repo-lock reacquire fails (PR #1506 review)", async () => {
  const calls: unknown[][] = [];
  const probe = makeHandler({
    readState: () => Promise.resolve(state({ mergeStateStatus: "DIRTY", headRefOid: "h9" })),
    readProtocol: () => Promise.resolve(null),
    isUpdatePending: () => false,
    recordConflict: (_d, repo, n, sha) => {
      calls.push([repo, n, sha]);
    },
    now: () => 0,
    reacquireLock: async () => false,
  });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles for the handler
  const out = (await probe({ variables: { prKey: "o/r#1", repo: "o/r", prNumber: 1 } } as any, { log: noopLog(), data: {}, engine: null } as any)) as Record<string, unknown>;
  assertEquals(out.mergeState, "waiting");
  assertEquals(calls, [["o/r", 1, "h9"]]);
});

test("merge-stall-probe: a draft kept until review converges defers to the poller (issue #2051)", async () => {
  const draft = state({ isDraft: true });
  assertEquals((await run(draft, MERGIFY)).mergeState, "draft");
  assertEquals((await run(draft, { ...MERGIFY, draftUntilConverged: true })).mergeState, "waiting");
});

test("merge-stall-probe: an unreadable policy holds `ready` and `draft` on the bounded stall budget (issue #2051)", async () => {
  const clean = state({ mergeStateStatus: "CLEAN" });
  for (const st of [clean, state({ isDraft: true })]) {
    const out = await run(st, null);
    assertEquals([out.mergeState, out.stallRoundsNext, out.pendingHold], ["waiting", 1, false]);
  }
  assertEquals((await run(clean, DEFAULT_MERGE_PROTOCOL)).mergeState, "ready");
});

test("merge-stall-probe: a cancelled non-required check never dispatches fix-ci nor is published as failing (#2064)", async () => {
  const cancelled = { checkGateConclusions: { build: ["SUCCESS"], upgrade: ["CANCELLED"] }, presentCheckNames: ["build", "upgrade"], failingChecks: 1, failingCheckNames: ["upgrade"] };
  const ghMerge: MergeProtocol = { ...MERGIFY, land: { method: "gh-merge" }, knownRequiredChecks: ["build"], knownRequiredChecksBranch: "main" };
  const out = await run(state(cancelled), ghMerge);
  assertEquals(out.mergeState, "waiting");
  assertEquals(out.failingChecks, 0);
  assertEquals(out.failingChecksList, "");
  // Beside a real required failure, only the real one is published.
  const red = await run(state({ ...cancelled, checkGateConclusions: { build: ["FAILURE"], upgrade: ["CANCELLED"] }, failingChecks: 2, failingCheckNames: ["build", "upgrade"] }), ghMerge);
  assertEquals(red.mergeState, "blocked");
  assertEquals(red.failingChecksList, "build");
});
