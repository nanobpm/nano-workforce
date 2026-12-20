// Issue #1257: a close+reopen fresh-head-run nudge must never leave a PR CLOSED. A failed reopen is
// retried with backoff; if it still fails the app keeps a reopen-pending marker, reopens on a later
// pass, and — when it cannot — escalates instead of abandoning the PR.
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { isAmbiguousCloseFailure, type PrState, reopenPullRequestWithRetry } from "./github.ts";
import { execReopenMarkerSql } from "../test/reopenMarkerSql.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { isReopenCloseConfirmed, maybeEnsureFreshHeadRun, parseReopenPending, reopenClosedMarker, reopenPendingMarker } from "./mergeStage.ts";
import type { PullRequest } from "./prSubmit.ts";

const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });

function memData(seed: PullRequest): { data: DataLayer; row: () => PullRequest } {
  const rows: PullRequest[] = [{ ...seed }];
  const table = {
    async update(id: string, patch: Partial<PullRequest>) {
      const r = rows.find((x) => x.pr_key === id);
      if (r) Object.assign(r, patch);
    },
  };
  // The owner-conditional marker write (PR #1673 review): emulates
  // `UPDATE "pull_requests" SET fresh_head_run_head = ?, updated_at = ? WHERE pr_key = ? AND process_key IS ?`.
  const open = () => ({
    async exec(sql: string, params: unknown[]) {
      const res = execReopenMarkerSql(rows, sql, params);
      if (!res) throw new Error(`unexpected sql ${sql}`);
      return res;
    },
  });
  // biome-ignore lint/plugin: minimal DataLayer test double
  const data = { table: () => table, open } as unknown as DataLayer;
  return { data, row: () => rows[0] };
}

function state(overrides: Partial<PrState> = {}): PrState {
  return {
    merged: false,
    state: "open",
    mergeStateStatus: "BLOCKED",
    failingChecks: 0,
    failingCheckNames: [],
    totalChecks: 0,
    presentCheckNames: [],
    pendingCheckNames: [],
    checkGateConclusions: {},
    isDraft: false,
    headRefOid: "h1",
    ...overrides,
  };
}

function prRow(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    pr_key: "o/r#1",
    repo: "o/r",
    number: 1,
    url: "https://github.com/o/r/pull/1",
    title: "t",
    status: "waiting_merge",
    current_round: 0,
    process_key: null,
    waiting_since: null,
    last_review_id: null,
    outcome: null,
    created_at: "t",
    updated_at: "t",
    converged_at: null,
    merged_at: null,
    active_worker: null,
    lease_until: null,
    last_nudge_at: null,
    fresh_head_run_head: null,
    abandon_token: null,
    incident_key: null,
    incident_message: null,
    root_request_key: null,
    ...overrides,
  };
}

test("reopenPullRequestWithRetry: a reopen that fails once then succeeds leaves the PR open", async () => {
  const calls: string[] = [];
  const sleeps: number[] = [];
  let reopens = 0;
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    baseDelayMs: 10,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    gh: async (args) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[1] === "reopen" && reopens++ === 0) throw new Error("HTTP 502");
      if (args[1] === "view") return JSON.stringify({ state: "CLOSED" });
      return "";
    },
  });
  assertEquals(ok, true);
  assertEquals(calls, ["pr reopen", "pr view", "pr reopen"]);
  assertEquals(sleeps, [10]);
});

test("reopenPullRequestWithRetry: a failed reopen whose request landed counts as open", async () => {
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    sleep: async () => {},
    gh: async (args) => {
      if (args[1] === "reopen") throw new Error("timeout");
      return JSON.stringify({ state: "OPEN" });
    },
  });
  assertEquals(ok, true);
});

test("reopenPullRequestWithRetry: a reopen that always fails reports false after bounded backoff", async () => {
  const sleeps: number[] = [];
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    attempts: 3,
    baseDelayMs: 5,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    gh: async (args) => {
      if (args[1] === "reopen") throw new Error("rate limited");
      return JSON.stringify({ state: "CLOSED" });
    },
  });
  assertEquals(ok, false);
  assertEquals(sleeps, [5, 10]);
});

test("maybeEnsureFreshHeadRun: a close whose reopen failed keeps the reopen-pending marker", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, act, _c, _v, onClosing) => {
    assertEquals(act, "reopen");
    await onClosing?.();
    return "closed";
  });
  assertEquals(ret, false);
  // "closed" is only reported after a confirmed close, so the marker is the confirmed-close one.
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1"));
  assertEquals(parseReopenPending(row().fresh_head_run_head), "h1");
});

test("maybeEnsureFreshHeadRun: a successful close+reopen records the head, replacing the marker", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return true;
  });
  assertEquals(ret, true);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: an nwf-closed PR is reopened on the next pass, never re-nudged", async () => {
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1") });
  const { data, row } = memData(seed);
  const nudges: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(
    data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed,
    async (_r, _n, act) => {
      nudges.push(act);
      return true;
    },
    async () => false,
    async () => 0,
    async () => true,
  );
  assertEquals(ret, true);
  assertEquals(nudges, []);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: an nwf-closed PR that still won't reopen keeps its marker", async () => {
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1") });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(
    data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed,
    async () => true, async () => false, async () => 0, async () => false,
  );
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1"));
});

test("maybeEnsureFreshHeadRun: a CLOSED PR on the intent-only marker is never reopened (close never landed) — PR #1673 review", async () => {
  const seed = prRow({ fresh_head_run_head: reopenPendingMarker("h1") });
  const { data, row } = memData(seed);
  let reopened = 0;
  const ret = await maybeEnsureFreshHeadRun(
    data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed,
    async () => true, async () => false, async () => 0,
    async () => {
      reopened++;
      return true;
    },
  );
  assertEquals([ret, reopened], [false, 0]);
  // An intent marker surviving on a closed PR is an UNKNOWN close outcome: kept for the merge path's escalation.
  assertEquals(row().fresh_head_run_head, reopenPendingMarker("h1"));
});

test("maybeEnsureFreshHeadRun: an OPEN PR on the intent-only marker (close never landed) is re-nudged, not recorded", async () => {
  const seed = prRow({ fresh_head_run_head: reopenPendingMarker("h1") });
  const { data, row } = memData(seed);
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async () => true, async () => false, async () => 0, async () => true);
  assertEquals(row().fresh_head_run_head, null);
});

test("maybeEnsureFreshHeadRun: an OPEN PR on the confirmed-close marker records the head", async () => {
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1") });
  const { data, row } = memData(seed);
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async () => true, async () => false, async () => 0, async () => true);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a landed close upgrades the marker to the confirmed phase", async () => {
  const { data, row } = memData(prRow());
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    await onClosed?.();
    return "closed";
  });
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1"));
  assertEquals(isReopenCloseConfirmed(row().fresh_head_run_head), true);
});

test("maybeEnsureFreshHeadRun: a confirmed close whose marker write failed is re-persisted before reporting closed — PR #1673 review", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    // The close is confirmed but its marker write failed (ensureFreshHeadRun swallows it: onClosed never
    // completed), and every reopen attempt failed.
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1"));
  assertEquals(isReopenCloseConfirmed(row().fresh_head_run_head), true);
});

test("maybeEnsureFreshHeadRun: a run replaced during an in-flight close never overwrites the replacement's marker — PR #1673 review", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    Object.assign(row(), { process_key: "new", fresh_head_run_head: reopenPendingMarker("h2") });
    await onClosed?.();
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenPendingMarker("h2")]);
});

for (const theirs of ["toggle-pending:h2", "toggle-converted:h2", "reopen-closed:h2"]) {
  test(`maybeEnsureFreshHeadRun: a replacement's recovery marker ${theirs} survives a stale confirmed close — PR #1673 review`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      Object.assign(row(), { process_key: "new", fresh_head_run_head: theirs });
      await onClosed?.();
      return "closed";
    });
    assertEquals(row().fresh_head_run_head, theirs);
  });
}

test("maybeEnsureFreshHeadRun: a replacement holding an ordinary completed head gets the confirmed-close evidence — PR #1673 review", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    Object.assign(row(), { process_key: "new", fresh_head_run_head: "h2" });
    await onClosed?.();
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenClosedMarker("h1")]);
});

test("maybeEnsureFreshHeadRun: a zero-row confirmed-close write is not persisted; the markerless replacement gets the close evidence — PR #1673 review", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    // A resubmission replaces the owner (and clears the marker) while `gh pr close` is awaited.
    Object.assign(row(), { process_key: "new", fresh_head_run_head: null });
    await onClosed?.();
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenClosedMarker("h1")]);
});

for (const replaced of [null, "h2"]) {
  test(`maybeEnsureFreshHeadRun: a replacement that clears the marker AFTER a persisted confirmed close (${replaced}) still gets the close evidence — PR #1673 review`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      await onClosed?.();
      // During the reopen backoff a resubmission replaces the owner and clears the marker.
      Object.assign(row(), { process_key: "new", fresh_head_run_head: replaced });
      return "closed";
    });
    assertEquals(ret, false);
    assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenClosedMarker("h1")]);
  });
}

test("maybeEnsureFreshHeadRun: a run replaced BEFORE onClosing vetoes the close (no markerless close) — PR #1673 review", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  Object.assign(row(), { process_key: "new" });
  let closed = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    closed = true;
    return true;
  }).catch(() => false);
  assertEquals(closed, false);
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", null]);
});

// PR #1673 review: cleanup is conditional on the captured owner AND this operation's marker.
test("maybeEnsureFreshHeadRun: success cleanup never overwrites a resubmission's marker installed mid-flight", async () => {
  const seed = prRow({ process_key: "run-1" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    Object.assign(row(), { process_key: "run-2", fresh_head_run_head: reopenPendingMarker("h2") });
    return true;
  });
  assertEquals(ret, true);
  assertEquals(row().fresh_head_run_head, reopenPendingMarker("h2"));
});

test("maybeEnsureFreshHeadRun: an unconfirmed close outcome keeps the intent marker for reconciliation", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return "unconfirmed";
  });
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, reopenPendingMarker("h1"));
});

test("maybeEnsureFreshHeadRun: a disproven close (refused/no-op) releases this operation's intent marker", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return false;
  });
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, null);
});

test("isAmbiguousCloseFailure: definite refusals are never reconciled; timeouts/network/5xx are", () => {
  for (const msg of ["HTTP 403: Resource not accessible by integration", "GraphQL: Could not resolve to a PullRequest (HTTP 404)", "HTTP 401: Bad credentials"]) {
    assertEquals(isAmbiguousCloseFailure(msg, false), false, msg);
  }
  for (const msg of ["HTTP 502: Bad Gateway", "connection reset by peer", "i/o timeout"]) assertEquals(isAmbiguousCloseFailure(msg, false), true, msg);
  assertEquals(isAmbiguousCloseFailure("", true), true);
});

test("isAmbiguousCloseFailure: a primary/secondary rate-limit refusal is definite — the close never landed (PR #1673 review)", () => {
  for (const msg of ["HTTP 403: API rate limit exceeded for user", "HTTP 429: Too Many Requests", "You have exceeded a secondary rate limit"]) {
    assertEquals(isAmbiguousCloseFailure(msg, false), false, msg);
  }
});

// Issue #1711 race 1: a resubmission replaces the owner (clearing our intent marker) while `gh pr close` is
// in flight, and the close outcome is UNKNOWN. The unknown-close evidence must survive — never upgraded to
// a confirmed close, never overwriting the replacement's recovery marker (side slot when one is present).
for (const [replaced, primary, side] of [
  [null, reopenPendingMarker("h1"), null],
  ["h2", reopenPendingMarker("h1"), null],
  ["toggle-pending:h2@3", "toggle-pending:h2@3", reopenPendingMarker("h1")],
  [reopenClosedMarker("h2"), reopenClosedMarker("h2"), null],
] as const) {
  test(`maybeEnsureFreshHeadRun: an unknown close survives owner replacement (replacement holds ${replaced}) — issue #1711`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing) => {
      await onClosing?.();
      Object.assign(row(), { process_key: "new", fresh_head_run_head: replaced });
      return "unconfirmed";
    });
    assertEquals(ret, false);
    assertEquals([row().fresh_head_run_head, row().close_recovery_marker ?? null], [primary, side]);
  });
}

// Issue #1711 race 2: the replacement holds a draft-toggle marker when our close is CONFIRMED and the reopen
// fails. Both recovery states survive: the toggle marker in the primary slot, the confirmed close in the side.
for (const theirs of ["toggle-pending:h2@3", "toggle-converted:h2@3"]) {
  test(`maybeEnsureFreshHeadRun: a confirmed close beside a replacement's ${theirs} keeps both recovery states — issue #1711`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      Object.assign(row(), { process_key: "new", fresh_head_run_head: theirs });
      await onClosed?.();
      return "closed";
    });
    assertEquals([row().fresh_head_run_head, row().close_recovery_marker], [theirs, reopenClosedMarker("h1")]);
  });
}

test("maybeEnsureFreshHeadRun: a closed PR with side-slot confirmed-close evidence is reopened, toggle marker kept — issue #1711", async () => {
  const seed = prRow({ fresh_head_run_head: "toggle-converted:h2@3", close_recovery_marker: reopenClosedMarker("h1") });
  const { data, row } = memData(seed);
  let reopened = 0;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed, async () => true, undefined, undefined, async () => {
    reopened++;
    return true;
  });
  assertEquals([ret, reopened], [true, 1]);
  assertEquals([row().fresh_head_run_head, row().close_recovery_marker], ["toggle-converted:h2@3", null]);
});

test("maybeEnsureFreshHeadRun: an OPEN PR settles stale side-slot close evidence — issue #1711", async () => {
  const seed = prRow({ fresh_head_run_head: "h1", close_recovery_marker: reopenPendingMarker("h0") });
  const { data, row } = memData(seed);
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async () => false);
  assertEquals(row().close_recovery_marker, null);
});

// PR #1770 review: ownership changes mid-close → `onClosed` writes zero owned rows. Replacement-safe
// confirmed evidence must be persisted BEFORE the reopen retries run, so a closed-PR consumer observing
// the row while reopening is still pending never sees only a toggle marker.
for (const theirs of [null, "toggle-pending:h2@3"]) {
  test(`maybeEnsureFreshHeadRun: onClosed persists confirmed evidence immediately after owner replacement (${theirs}) — issue #1711`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    let seen: unknown[] = [];
    await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      Object.assign(row(), { process_key: "new", fresh_head_run_head: theirs });
      await onClosed?.();
      seen = [row().fresh_head_run_head, row().close_recovery_marker ?? null]; // reopen still pending here
      return "closed";
    });
    assertEquals(seen, theirs === null ? [reopenClosedMarker("h1"), null] : [theirs, reopenClosedMarker("h1")]);
  });
}

// PR #1770 review: evidence preserved after an owner replacement (primary slot owner-agnostically, or the
// side slot) must be settled once the reopen SUCCEEDS — else it authorises reopening a later human close.
for (const theirs of [null, "toggle-pending:h2@3"]) {
  test(`maybeEnsureFreshHeadRun: a successful reopen after owner replacement settles preserved evidence (${theirs}) — issue #1711`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      Object.assign(row(), { process_key: "new", fresh_head_run_head: theirs });
      await onClosed?.();
      return true;
    });
    assertEquals(ret, true);
    assertEquals([row().process_key, row().fresh_head_run_head ?? null, row().close_recovery_marker ?? null], ["new", theirs, null]);
  });
}

// PR #1770 review: an owner reset TRANSFERRED our intent to the side slot (primary now empty); the confirmed
// close upgrades that side evidence in place — never duplicated into the primary slot.
test("maybeEnsureFreshHeadRun: onClosed after a side-slot transfer upgrades it, never duplicates into primary — issue #1711", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  let seen: unknown[] = [];
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    Object.assign(row(), { process_key: "new", fresh_head_run_head: null, close_recovery_marker: row().fresh_head_run_head });
    await onClosed?.();
    seen = [row().fresh_head_run_head ?? null, row().close_recovery_marker ?? null];
    return "closed";
  });
  assertEquals(seen, [null, reopenClosedMarker("h1")]);
});

// PR #1770 review: an owner reset moved our intent marker to the side slot, then the close was DISPROVEN
// (refusal / already-closed no-op): the transferred intent is released so a human close is not ours.
test("maybeEnsureFreshHeadRun: a disproven close after owner reset releases the transferred side intent — issue #1711", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    Object.assign(row(), { process_key: "new", fresh_head_run_head: null, close_recovery_marker: row().fresh_head_run_head });
    return false;
  });
  assertEquals(ret, false);
  assertEquals([row().fresh_head_run_head ?? null, row().close_recovery_marker ?? null], [null, null]);
});
