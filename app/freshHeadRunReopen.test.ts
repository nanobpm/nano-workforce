// Issue #1257: a close+reopen fresh-head-run nudge must never leave a PR CLOSED. A failed reopen is
// retried with backoff; if it still fails the app keeps a close intent (issue #1782), reopens on a later
// pass, and — when it cannot — escalates instead of abandoning the PR.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { classifyLastCloser, findOwnCloseEventId, isAmbiguousCloseFailure, type PrState, reopenPullRequestWithRetry } from "./github.ts";
import { withCloser } from "../test/reopenCloserGh.ts";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import { parseMergeProtocol } from "./mergeProtocol.ts";
import { maybeEnsureFreshHeadRun } from "./mergeStage.ts";
import type { PullRequest } from "./prSubmit.ts";

const REOPEN = parseMergeProtocol({ freshHeadRun: "reopen", land: { method: "gh-merge" } });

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

// Issue #1782: the close+reopen nudge is driven by the close-intent state machine (`pr_close_intents`),
// exercised here against real SQLite. The intent is keyed by PR, so a run replaced mid-flight can neither
// erase, duplicate nor strand it (the PR #1770 review findings).
type Ensure = Parameters<typeof maybeEnsureFreshHeadRun>[8];
const KEY = "o/r#1";
function db(seed: Partial<PullRequest> = {}) {
  const pr = prRow(seed);
  const d = closeIntentDb([{ pr_key: KEY, process_key: pr.process_key == null ? null : String(pr.process_key), status: pr.status, fresh_head_run_head: pr.fresh_head_run_head }]);
  return { ...d, seed: pr };
}
// A confirmed close is seeded WITH close evidence (PR #1780) unless `evidence` is null.
function seedIntent(
  d: { db: { prepare: (s: string) => { run: (...a: (string | number | null)[]) => unknown } } },
  state: string,
  head: string,
  requestedAt = "2000-01-01T00:00:00.000Z",
  evidence: { since: number; id?: number } | null = state === "closed-observed" ? { since: 1000 } : null,
) {
  d.db
    .prepare(`INSERT INTO pr_close_intents (pr_key, state, head, requested_at, updated_at, closed_since_ms, closed_event_id) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(KEY, state, head, requestedAt, requestedAt, evidence?.since ?? null, evidence?.id ?? null);
}
const run = (
  d: ReturnType<typeof db>,
  st: PrState,
  ensure: Ensure,
  reopen: Parameters<typeof maybeEnsureFreshHeadRun>[11] = async () => true,
  readOpen: (r: string, n: number) => Promise<boolean> = async () => true,
) => maybeEnsureFreshHeadRun(d.data, "o/r", 1, KEY, REOPEN, "waiting", st, d.seed, ensure, async () => false, async () => 0, reopen, readOpen);

test("maybeEnsureFreshHeadRun: a close whose reopen failed leaves a closed-observed intent", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, act, _c, _v, onClosing, _o, onClosed) => {
    assertEquals(act, "reopen");
    await onClosing?.();
    await onClosed?.(1000, 77);
    return "closed";
  });
  assertEquals(ret, false);
  // The close evidence (PR #1780) is recorded with the confirmed close.
  assertEquals([d.intent(KEY)?.state, d.intent(KEY)?.head, d.intent(KEY)?.closed_since_ms, d.intent(KEY)?.closed_event_id], ["closed-observed", "h1", 1000, 77]);
});

test("maybeEnsureFreshHeadRun: a successful close+reopen settles the intent and records the head", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    await onClosed?.(1000);
    return true;
  });
  assertEquals(ret, true);
  assertEquals(d.intent(KEY), undefined);
  assertEquals(d.pr(KEY)?.fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: an nwf-closed PR is reopened on the next pass, never re-nudged", async () => {
  const d = db();
  seedIntent(d, "closed-observed", "h1");
  const nudges: string[] = [];
  const ret = await run(d, state({ state: "closed" }), async (_r, _n, act) => {
    nudges.push(act);
    return true;
  });
  assertEquals([ret, nudges], [true, []]);
  assertEquals(d.intent(KEY), undefined);
  assertEquals(d.pr(KEY)?.fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: an nwf-closed PR that still won't reopen keeps its intent", async () => {
  const d = db();
  seedIntent(d, "closed-observed", "h1");
  const ret = await run(d, state({ state: "closed" }), async () => true, async () => false);
  assertEquals(ret, false);
  assertEquals(d.intent(KEY)?.state, "closed-observed");
});

test("maybeEnsureFreshHeadRun: a CLOSED PR with an unconfirmed request is never reopened and the intent is kept", async () => {
  const d = db();
  seedIntent(d, "close-requested", "h1");
  let reopened = 0;
  const ret = await run(d, state({ state: "closed" }), async () => true, async () => {
    reopened++;
    return true;
  });
  assertEquals([ret, reopened], [false, 0]);
  assertEquals(d.intent(KEY)?.state, "close-requested");
});

test("maybeEnsureFreshHeadRun: an OPEN PR with a STALE request (close never landed) drops it so the nudge retries", async () => {
  const d = db();
  seedIntent(d, "close-requested", "h1");
  await run(d, state(), async () => true);
  assertEquals(d.intent(KEY), undefined);
  assertEquals(d.pr(KEY)?.fresh_head_run_head, null);
});

test("maybeEnsureFreshHeadRun: an OPEN read during an IN-FLIGHT close keeps the only evidence of it (PR #1770 review)", async () => {
  const d = db();
  seedIntent(d, "close-requested", "h1", new Date().toISOString());
  let nudges = 0;
  await run(d, state(), async () => {
    nudges++;
    return true;
  });
  assertEquals(nudges, 0, "no second nudge while the close may be in flight");
  assertEquals(d.intent(KEY)?.state, "close-requested");
});

test("maybeEnsureFreshHeadRun: an OPEN PR with a confirmed close settles the intent and records the head", async () => {
  const d = db();
  seedIntent(d, "closed-observed", "h1");
  await run(d, state(), async () => true);
  assertEquals(d.intent(KEY), undefined);
  assertEquals(d.pr(KEY)?.fresh_head_run_head, "h1");
});

// PR #1791 review: the scan's OPEN read can predate a concurrent nudge's close; a fresh read that is no
// longer OPEN must keep the confirmed close (and its owed reopen).
test("maybeEnsureFreshHeadRun: a stale OPEN read never settles a confirmed close", async () => {
  const d = db();
  seedIntent(d, "closed-observed", "h1");
  await run(d, state(), async () => true, async () => true, async () => false);
  assertEquals(d.intent(KEY)?.state, "closed-observed");
  assertEquals(d.pr(KEY)?.fresh_head_run_head, null);
});

// PR #1791 review: a successful ready-or-reopen fallback supersedes its own toggle-pending marker, so the
// next OPEN pass does not clear it and nudge the same head again.
test("maybeEnsureFreshHeadRun: a successful reopen fallback replaces its own toggle-pending marker", async () => {
  const d = db();
  const protocol = parseMergeProtocol({ freshHeadRun: "ready-or-reopen", land: { method: "mergify-queue" }, requiredChecks: [{ name: "build", acceptedConclusions: ["success"] }] });
  const st = state({ isDraft: false, mergeStateStatus: "BLOCKED", totalChecks: 2, presentCheckNames: ["CodeQL", "Mergify Merge Queue"] });
  const actions: string[] = [];
  const ret = await maybeEnsureFreshHeadRun(d.data, "o/r", 1, KEY, protocol, "waiting", st, d.seed, async (_r, _n, act, _c, _v, onClosing, _x, onClosed) => {
    actions.push(act);
    if (act !== "reopen") return false;
    await onClosing?.();
    await onClosed?.(1000);
    return true;
  }, async () => false, async () => 2);
  assertEquals([ret, actions], [true, ["toggle", "reopen"]]);
  assertEquals(d.intent(KEY), undefined);
  assertEquals(d.pr(KEY)?.fresh_head_run_head, "h1");
});

test("maybeEnsureFreshHeadRun: a confirmed close whose intent write failed is re-recorded before reporting closed", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return "closed"; // onClosed never completed
  });
  assertEquals(ret, false);
  assertEquals(d.intent(KEY)?.state, "closed-observed");
});

for (const replacement of [null, "h2", "toggle-pending:h2@1", "toggle-converted:h2@1"]) {
  test(`maybeEnsureFreshHeadRun: an owner replaced during an in-flight close (${replacement}) keeps the close evidence and its own marker`, async () => {
    const d = db({ process_key: "old" });
    const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
      await onClosing?.();
      d.db.prepare(`UPDATE pull_requests SET process_key = 'new', fresh_head_run_head = ? WHERE pr_key = ?`).run(replacement, KEY);
      await onClosed?.();
      return "closed";
    });
    assertEquals(ret, false);
    assertEquals(d.intent(KEY)?.state, "closed-observed", "the PR-scoped intent survives the owner change");
    assertEquals([d.pr(KEY)?.process_key, d.pr(KEY)?.fresh_head_run_head], ["new", replacement]);
  });
}

test("maybeEnsureFreshHeadRun: a run replaced BEFORE onClosing vetoes the close", async () => {
  const d = db({ process_key: "old" });
  d.db.prepare(`UPDATE pull_requests SET process_key = 'new' WHERE pr_key = ?`).run(KEY);
  let closed = false;
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    closed = true;
    return true;
  }).catch(() => false);
  assertEquals([closed, ret], [false, false]);
  assertEquals(d.intent(KEY), undefined);
});

test("maybeEnsureFreshHeadRun: a terminal owner vetoes the close", async () => {
  const d = db({ process_key: "p", status: "abandoned" });
  let closed = false;
  await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    closed = true;
    return true;
  }).catch(() => false);
  assertEquals(closed, false);
  assertEquals(d.intent(KEY), undefined);
});

test("maybeEnsureFreshHeadRun: success settles only its own head; a newer nudge's intent is kept", async () => {
  const d = db({ process_key: "run-1" });
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    // Another nudge for h2 replaced the intent mid-flight (simulated directly).
    d.db.prepare(`UPDATE pr_close_intents SET head = 'h2' WHERE pr_key = ?`).run(KEY);
    return true;
  });
  assertEquals(ret, true);
  assertEquals(d.intent(KEY)?.head, "h2");
});

test("maybeEnsureFreshHeadRun: an unconfirmed close outcome keeps the close-requested intent", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return "unconfirmed";
  });
  assertEquals(ret, false);
  assertEquals(d.intent(KEY)?.state, "close-requested");
});

test("maybeEnsureFreshHeadRun: a disproven close (refused/no-op) drops the request", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return false;
  });
  assertEquals(ret, false);
  assertEquals(d.intent(KEY), undefined);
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

test("maybeEnsureFreshHeadRun (PR #1780 review): recovery reopen is bound to the recorded close evidence and guard", async () => {
  const d = db();
  seedIntent(d, "closed-observed", "h1", undefined, { since: 4242, id: 9 });
  const seen: unknown[] = [];
  await run(d, state({ state: "closed" }), async () => true, async (_r, _n, since, id, stillOwns) => {
    seen.push(since, id, await stillOwns?.());
    return false; // refused (a manual re-close): the intent stays, and the NEXT pass is bound again
  });
  assertEquals(seen, [4242, 9, true]);
  assertEquals(d.intent(KEY)?.state, "closed-observed");
});

test("maybeEnsureFreshHeadRun (PR #1780 review): an evidence-less confirmed close never reopens (fails closed)", async () => {
  const d = db();
  seedIntent(d, "closed-observed", "h1", undefined, null);
  let reopened = false;
  const ret = await run(d, state({ state: "closed" }), async () => true, async () => {
    reopened = true;
    return true;
  });
  assertEquals([ret, reopened, d.intent(KEY)?.state], [false, false, "closed-observed"]);
});

test("maybeEnsureFreshHeadRun (PR #1780 review): a confirmed close with no evidence reported is still recorded, evidence-less", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    await onClosing?.();
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([d.intent(KEY)?.state, d.intent(KEY)?.closed_since_ms], ["closed-observed", null]);
});

test("maybeEnsureFreshHeadRun (PR #1780 review): the nudge's reopen guard fails once the owner is cancelled", async () => {
  const d = db({ process_key: "run-1" });
  let guard: boolean | undefined;
  await run(d, state(), async (_r, _n, _a, _c, _v, onClosing, opts, onClosed) => {
    await onClosing?.();
    await onClosed?.(1000);
    guard = await opts?.stillOwns?.();
    d.db.prepare(`UPDATE pull_requests SET status = 'abandoned' WHERE pr_key = ?`).run(KEY);
    assertEquals(await opts?.stillOwns?.(), false);
    return "closed";
  });
  assertEquals(guard, true);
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

// PR #1791 review: a wave-gate terminal claim whose abandonment never finished (the PR reopened with the
// same live owner) must not veto the next nudge forever. With no intent, an OPEN pass reconciles the
// stale claim before nudging, so the close request goes through once the claim's lease has passed.
test("maybeEnsureFreshHeadRun: a stale terminal claim on a reopened PR with the same live owner is revoked, so the nudge proceeds", async () => {
  const d = db({ process_key: "p1" });
  d.db.prepare(`INSERT INTO pr_close_attempts (pr_key, request_id, requested_at) VALUES (?, ?, ?)`).run(KEY, `terminal:${KEY}#p1`, "2000-01-01T00:00:00.000Z");
  let closing: boolean | undefined;
  await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    closing = await onClosing?.().then(() => true, () => false);
    return "closed";
  });
  assertEquals(closing, true, "the stale claim no longer vetoes the close request");
});

test("maybeEnsureFreshHeadRun: a fresh terminal claim (inside its lease) still vetoes the nudge", async () => {
  const d = db({ process_key: "p1" });
  d.db.prepare(`INSERT INTO pr_close_attempts (pr_key, request_id, requested_at) VALUES (?, ?, ?)`).run(KEY, `terminal:${KEY}#p1`, new Date().toISOString());
  let closing: boolean | undefined;
  await run(d, state(), async (_r, _n, _a, _c, _v, onClosing) => {
    closing = await onClosing?.().then(() => true, () => false);
    return "closed";
  });
  assertEquals(closing, false);
});
