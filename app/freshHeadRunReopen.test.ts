// Issue #1257: a close+reopen fresh-head-run nudge must never leave a PR CLOSED. A failed reopen is
// retried with backoff; if it still fails the app keeps a reopen-pending marker, reopens on a later
// pass, and — when it cannot — escalates instead of abandoning the PR.
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { classifyLastCloser, findOwnCloseEventId, isAmbiguousCloseFailure, type PrState, reopenPullRequestWithRetry } from "./github.ts";
import { withCloser } from "../test/reopenCloserGh.ts";
import { execReopenMarkerSql } from "../test/reopenMarkerSql.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { isReopenCloseConfirmed, maybeEnsureFreshHeadRun, parseReopenClosedEventId, parseReopenClosedSince, parseReopenPending, reopenClosedMarker, reopenPendingMarker } from "./mergeStage.ts";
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
    gh: withCloser(async (args) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[1] === "reopen" && reopens++ === 0) throw new Error("HTTP 502");
      if (args[1] === "view") return JSON.stringify({ state: "CLOSED" });
      return "";
    }),
  });
  assertEquals(ok, true);
  assertEquals(calls, ["pr reopen", "pr view", "pr reopen"]);
  assertEquals(sleeps, [10]);
});

test("reopenPullRequestWithRetry: a failed reopen whose request landed counts as open", async () => {
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    sleep: async () => {},
    gh: withCloser(async (args) => {
      if (args[1] === "reopen") throw new Error("timeout");
      return JSON.stringify({ state: "OPEN" });
    }),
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
    gh: withCloser(async (args) => {
      if (args[1] === "reopen") throw new Error("rate limited");
      return JSON.stringify({ state: "CLOSED" });
    }),
  });
  assertEquals(ok, false);
  assertEquals(sleeps, [5, 10]);
});

test("maybeEnsureFreshHeadRun: a close whose reopen failed keeps the reopen-pending marker", async () => {
  const { data, row } = memData(prRow());
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, act, _c, _v, onClosing, _o, onClosed) => {
    assertEquals(act, "reopen");
    await onClosing?.();
    await onClosed?.(1000);
    return "closed";
  });
  assertEquals(ret, false);
  // "closed" is only reported after a confirmed close, so the marker is the confirmed-close one.
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1", 1000));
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
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1", 1000) });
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
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1", 1000) });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(
    data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed,
    async () => true, async () => false, async () => 0, async () => false,
  );
  assertEquals(ret, false);
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1", 1000));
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
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1", 1000) });
  const { data, row } = memData(seed);
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async () => true, async () => false, async () => 0, async () => true);
  assertEquals(row().fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a landed close upgrades the marker to the confirmed phase", async () => {
  const { data, row } = memData(prRow());
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), prRow(), async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    await onClosed?.(1000);
    return "closed";
  });
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1", 1000));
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
  // No close evidence reached the caller: the marker is confirmed but evidence-less, so recovery fails
  // closed (escalates) instead of reopening unbound — PR #1780 review.
  assertEquals(row().fresh_head_run_head, reopenClosedMarker("h1"));
  assertEquals(isReopenCloseConfirmed(row().fresh_head_run_head), true);
  assertEquals(parseReopenClosedSince(row().fresh_head_run_head), null);
});

test("maybeEnsureFreshHeadRun: a run replaced during an in-flight close never overwrites the replacement's marker — PR #1673 review", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    Object.assign(row(), { process_key: "new", fresh_head_run_head: reopenPendingMarker("h2") });
    await onClosed?.(1000);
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
      await onClosed?.(1000);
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
    await onClosed?.(1000);
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenClosedMarker("h1", 1000)]);
});

test("maybeEnsureFreshHeadRun: a zero-row confirmed-close write is not persisted; the markerless replacement gets the close evidence — PR #1673 review", async () => {
  const seed = prRow({ process_key: "old" });
  const { data, row } = memData(seed);
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    // A resubmission replaces the owner (and clears the marker) while `gh pr close` is awaited.
    Object.assign(row(), { process_key: "new", fresh_head_run_head: null });
    await onClosed?.(1000);
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenClosedMarker("h1", 1000)]);
});

for (const replaced of [null, "h2"]) {
  test(`maybeEnsureFreshHeadRun: a replacement that clears the marker AFTER a persisted confirmed close (${replaced}) still gets the close evidence — PR #1673 review`, async () => {
    const seed = prRow({ process_key: "old" });
    const { data, row } = memData(seed);
    const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state(), seed, async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      await onClosed?.(1000);
      // During the reopen backoff a resubmission replaces the owner and clears the marker.
      Object.assign(row(), { process_key: "new", fresh_head_run_head: replaced });
      return "closed";
    });
    assertEquals(ret, false);
    assertEquals([row().process_key, row().fresh_head_run_head], ["new", reopenClosedMarker("h1", 1000)]);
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

test("reopenPullRequestWithRetry (issue #1346): never reopens a PR a person closed", async () => {
  const calls: string[] = [];
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    sleep: async () => {},
    gh: withCloser(async (args) => {
      calls.push(args.slice(0, 2).join(" "));
      return "";
    }, "a-human"),
  });
  assertEquals(ok, false);
  assertEquals(calls, []);
});

test("reopenPullRequestWithRetry (issue #1346): an unreadable closer fails closed after bounded retries", async () => {
  const calls: string[] = [];
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    attempts: 2,
    sleep: async () => {},
    gh: async (args) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[0] === "api") throw new Error("HTTP 502");
      return "";
    },
  });
  assertEquals(ok, false);
  assertEquals(calls.includes("pr reopen"), false);
});

test("classifyLastCloser (issue #1346): reads the LAST closed event across slurped pages", () => {
  const ev = [[{ event: "closed", actor: { login: "nwf-operator" } }, { event: "reopened", actor: { login: "x" } }], [{ event: "closed", actor: { login: "Human" } }]];
  assertEquals(classifyLastCloser(ev, "nwf-operator"), { kind: "other", login: "Human", viewer: "nwf-operator" });
  assertEquals(classifyLastCloser([[{ event: "closed", actor: { login: "NWF-Operator" } }]], "nwf-operator"), { kind: "self" });
  assertEquals(classifyLastCloser([[{ event: "labeled" }]], "nwf-operator"), { kind: "unknown" });
  assertEquals(classifyLastCloser(null, "nwf-operator"), { kind: "unknown" });
});

test("classifyLastCloser (PR #1780 review): with nwf's close time, a same-account re-close after a reopen is refused", () => {
  const since = Date.parse("2026-01-01T00:00:00Z");
  const self = { login: "nwf-operator" };
  const ours = [[{ event: "closed", actor: self, created_at: "2026-01-01T00:00:01Z" }]];
  assertEquals(classifyLastCloser(ours, "nwf-operator", since), { kind: "self" });
  const cycled = [[{ event: "closed", actor: self, created_at: "2026-01-01T00:00:01Z" }, { event: "reopened", actor: self, created_at: "2026-01-01T00:05:00Z" }, { event: "closed", actor: self, created_at: "2026-01-01T00:06:00Z" }]];
  assertEquals(classifyLastCloser(cycled, "nwf-operator", since).kind, "other");
  const older = [[{ event: "closed", actor: self, created_at: "2025-12-31T23:00:00Z" }]];
  assertEquals(classifyLastCloser(older, "nwf-operator", since).kind, "other");
  assertEquals(classifyLastCloser([[{ event: "closed", actor: self }]], "nwf-operator", since), { kind: "unknown" });
});

test("classifyLastCloser (PR #1780 review): a reopen BEFORE nwf's close (inside the skew window) is not a cycle", () => {
  const since = Date.parse("2026-01-01T00:00:05Z");
  const self = { login: "nwf-operator" };
  const ev = [[{ event: "reopened", actor: self, created_at: "2026-01-01T00:00:07Z" }, { event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]];
  assertEquals(classifyLastCloser(ev, "nwf-operator", since), { kind: "self" });
  // ...but a reopen AFTER nwf's close (then a same-account re-close) inside the same window still is.
  const cycled = [[{ event: "closed", actor: self, created_at: "2026-01-01T00:00:06Z" }, { event: "reopened", actor: self, created_at: "2026-01-01T00:00:07Z" }, { event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]];
  assertEquals(classifyLastCloser(cycled, "nwf-operator", since).kind, "other");
});

test("reopenClosedMarker (PR #1780 review): the close evidence round-trips and never leaks into the head", () => {
  const m = reopenClosedMarker("abc123", 1700000000000);
  assertEquals(parseReopenPending(m), "abc123");
  assertEquals(parseReopenClosedSince(m), 1700000000000);
  assertEquals(parseReopenClosedSince(reopenClosedMarker("abc123")), null);
  assertEquals(parseReopenClosedSince(reopenPendingMarker("abc123")), null);
});

test("maybeEnsureFreshHeadRun (PR #1780 review): recovery reopen is bound to the persisted close evidence", async () => {
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1", 4242) });
  const { data } = memData(seed);
  const seen: number[] = [];
  await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed, async () => true, async () => false, async () => 0, async (_r, _n, since) => {
    seen.push(since);
    return false; // refused (a manual re-close): the marker stays, and the NEXT pass is bound again
  });
  assertEquals(seen, [4242]);
});

test("maybeEnsureFreshHeadRun (PR #1780 review): an evidence-less confirmed marker never reopens (fails closed)", async () => {
  const seed = prRow({ fresh_head_run_head: reopenClosedMarker("h1") });
  const { data, row } = memData(seed);
  let reopened = false;
  const ret = await maybeEnsureFreshHeadRun(data, "o/r", 1, "o/r#1", REOPEN, "waiting", state({ state: "closed" }), seed, async () => true, async () => false, async () => 0, async () => {
    reopened = true;
    return true;
  });
  assertEquals([ret, reopened, row().fresh_head_run_head], [false, false, reopenClosedMarker("h1")]);
});

test("reopenPullRequestWithRetry (PR #1780 review): an installation token (REST /user rejected) resolves the viewer via GraphQL", async () => {
  const calls: string[] = [];
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    sleep: async () => {},
    gh: async (args) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[0] === "api" && args[1] === "graphql") return JSON.stringify({ data: { rateLimit: { cost: 1 }, viewer: { login: "nwf-app" } } });
      if (args[0] === "api" && args[1] === "user") throw new Error("HTTP 403: Resource not accessible by integration");
      if (args[0] === "api") return JSON.stringify([[{ event: "closed", actor: { login: "nwf-app[bot]" } }]]);
      return "";
    },
  });
  assertEquals(ok, true);
  assertEquals(calls.includes("pr reopen"), true);
});

test("classifyLastCloser (PR #1780 review): the persisted close-event id binds the reopen to nwf's exact close", () => {
  const since = Date.parse("2026-01-01T00:00:05Z");
  const self = { login: "nwf-operator" };
  // An earlier same-account close/reopen INSIDE the skew window, then nwf's own close (id 3): restorable.
  const earlierCycle = [[{ id: 1, event: "closed", actor: self, created_at: "2026-01-01T00:00:06Z" }, { id: 2, event: "reopened", actor: self, created_at: "2026-01-01T00:00:07Z" }, { id: 3, event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]];
  assertEquals(classifyLastCloser(earlierCycle, "nwf-operator", since, 3), { kind: "self" });
  // nwf's close (id 1) was reopened and re-closed by the same account: refused.
  assertEquals(classifyLastCloser(earlierCycle, "nwf-operator", since, 1).kind, "other");
  // A different actor's last close is refused regardless of the id.
  assertEquals(classifyLastCloser([[{ id: 3, event: "closed", actor: { login: "Human" }, created_at: "2026-01-01T00:00:10Z" }]], "nwf-operator", since, 3).kind, "other");
});

test("findOwnCloseEventId (PR #1780 review): only the viewer's sole in-window close is pinned", () => {
  const since = Date.parse("2026-01-01T00:00:05Z");
  const self = { login: "nwf-operator" };
  const ev = [[{ id: 1, event: "closed", actor: self, created_at: "2026-01-01T00:00:06Z" }, { id: 2, event: "reopened", actor: self, created_at: "2026-01-01T00:00:07Z" }], [{ id: 3, event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]];
  // A reopen/re-close cycle inside the window before the id is read: the manual re-close is never pinned.
  assertEquals(findOwnCloseEventId(ev, "nwf-operator", since), undefined);
  assertEquals(findOwnCloseEventId([[{ id: 3, event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]], "nwf-operator", since), 3);
  // An older (pre-window) cycle does not disqualify nwf's in-window close.
  assertEquals(findOwnCloseEventId([[{ id: 1, event: "closed", actor: self, created_at: "2026-01-01T00:00:01Z" }, { id: 2, event: "reopened", actor: self, created_at: "2026-01-01T00:00:02Z" }, { id: 3, event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]], "nwf-operator", since), 3);
  assertEquals(findOwnCloseEventId([[{ id: 3, event: "closed", actor: { login: "Human" }, created_at: "2026-01-01T00:00:10Z" }]], "nwf-operator", since), undefined);
  assertEquals(findOwnCloseEventId([[{ id: 3, event: "closed", actor: self, created_at: "2026-01-01T00:00:01Z" }]], "nwf-operator", since), undefined);
  assertEquals(findOwnCloseEventId([[{ event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]], "nwf-operator", since), undefined);
});

test("findOwnCloseEventId (PR #1780 review): a pre-close boundary excludes an earlier same-account cycle inside the skew window", () => {
  const since = Date.parse("2026-01-01T00:00:05Z");
  const self = { login: "nwf-operator" };
  const ev = [[{ id: 1, event: "closed", actor: self, created_at: "2026-01-01T00:00:06Z" }, { id: 2, event: "reopened", actor: self, created_at: "2026-01-01T00:00:07Z" }], [{ id: 3, event: "closed", actor: self, created_at: "2026-01-01T00:00:10Z" }]];
  // Two events existed before nwf's close: nwf's close (id 3) is pinned, and recovery reopens it.
  const id = findOwnCloseEventId(ev, "nwf-operator", since, 2);
  assertEquals(id, 3);
  assertEquals(classifyLastCloser(ev, "nwf-operator", since, id).kind, "self");
  // A reopen/re-close AFTER nwf's close is still never pinned.
  const cycled = [...ev, [{ id: 4, event: "reopened", actor: self, created_at: "2026-01-01T00:00:11Z" }, { id: 5, event: "closed", actor: self, created_at: "2026-01-01T00:00:12Z" }]];
  assertEquals(findOwnCloseEventId(cycled, "nwf-operator", since, 2), undefined);
  assertEquals(classifyLastCloser(cycled, "nwf-operator", since, 3).kind, "other");
});

test("reopenClosedMarker (PR #1780 review): the close-event id round-trips alongside the close time", () => {
  const m = reopenClosedMarker("abc123", 1700000000000, 42);
  assertEquals(parseReopenPending(m), "abc123");
  assertEquals(parseReopenClosedSince(m), 1700000000000);
  assertEquals(parseReopenClosedEventId(m), 42);
  assertEquals(parseReopenClosedEventId(reopenClosedMarker("abc123", 1700000000000)), null);
});

test("reopenPullRequestWithRetry: a run cancelled during the closer read never reopens — the guard re-runs after it (PR #1780 review)", async () => {
  const calls: string[] = [];
  let cancelled = false;
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    sleep: async () => {},
    stillOwns: async () => {
      calls.push("guard");
      return !cancelled;
    },
    gh: async (args) => {
      // The closer read is pending when the cancel lands.
      if (args[0] === "api") cancelled = true;
      return await withCloser(async (a) => {
        calls.push(a.slice(0, 2).join(" "));
        return "";
      })(args);
    },
  });
  assertEquals(ok, false);
  assertEquals(calls, ["guard"]);
});

test("reopenPullRequestWithRetry: a throwing ownership guard fails closed (PR #1780 review)", async () => {
  let reopened = false;
  const ok = await reopenPullRequestWithRetry("o/r", 1, {
    sleep: async () => {},
    stillOwns: async () => {
      throw new Error("db down");
    },
    gh: withCloser(async (args) => {
      if (args[1] === "reopen") reopened = true;
      return "";
    }),
  });
  assertEquals([ok, reopened], [false, false]);
});
