// Issue #1257: a close+reopen fresh-head-run nudge must never leave a PR CLOSED. A failed reopen is
// retried with backoff; if it still fails the app keeps a close intent (issue #1782), reopens on a later
// pass, and — when it cannot — escalates instead of abandoning the PR.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { isAmbiguousCloseFailure, type PrState, reopenPullRequestWithRetry } from "./github.ts";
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
function seedIntent(d: { db: { prepare: (s: string) => { run: (...a: string[]) => unknown } } }, state: string, head: string, requestedAt = "2000-01-01T00:00:00.000Z") {
  d.db.prepare(`INSERT INTO pr_close_intents (pr_key, state, head, requested_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(KEY, state, head, requestedAt, requestedAt);
}
const run = (
  d: ReturnType<typeof db>,
  st: PrState,
  ensure: Ensure,
  reopen: (r: string, n: number) => Promise<boolean> = async () => true,
  readOpen: (r: string, n: number) => Promise<boolean> = async () => true,
) => maybeEnsureFreshHeadRun(d.data, "o/r", 1, KEY, REOPEN, "waiting", st, d.seed, ensure, async () => false, async () => 0, reopen, readOpen);

test("maybeEnsureFreshHeadRun: a close whose reopen failed leaves a closed-observed intent", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, act, _c, _v, onClosing) => {
    assertEquals(act, "reopen");
    await onClosing?.();
    return "closed";
  });
  assertEquals(ret, false);
  assertEquals([d.intent(KEY)?.state, d.intent(KEY)?.head], ["closed-observed", "h1"]);
});

test("maybeEnsureFreshHeadRun: a successful close+reopen settles the intent and records the head", async () => {
  const d = db();
  const ret = await run(d, state(), async (_r, _n, _a, _c, _v, onClosing, _o, onClosed) => {
    await onClosing?.();
    await onClosed?.();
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
    await onClosed?.();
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
