// Issue #1782 (PR #1770 review): a run parked in review or on an incident is outside the merge-wait scans,
// so `retireTerminalReviewWait` must reconcile the PR's close intent itself: settle it on an OPEN read, and
// reopen (never retire as a human close) a PR nwf closed.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { closeIntentDb } from "../test/closeIntentDb.ts";
import type { PullRequest } from "./prSubmit.ts";
import { retireTerminalReviewWait } from "./reviewStage.ts";

const KEY = "o/r#9";

async function withPrState<T>(state: "open" | "closed", fn: () => Promise<T>): Promise<T> {
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/pulls/9")) return new Response(JSON.stringify({ merged: false, state, merged_at: null, mergeable_state: "clean", head: { sha: "h1" } }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function setup(intentState: string | null, requestedAt = "2000-01-01T00:00:00.000Z", status = "waiting_review") {
  const d = closeIntentDb([{ pr_key: KEY, process_key: "p1", status }]);
  // A confirmed close carries its close evidence (PR #1780).
  if (intentState) {
    d.db
      .prepare(`INSERT INTO pr_close_intents (pr_key, state, head, requested_at, updated_at, closed_since_ms) VALUES (?, ?, 'h1', ?, ?, ?)`)
      .run(KEY, intentState, requestedAt, requestedAt, intentState === "closed-observed" ? 1000 : null);
  }
  const cancelled: string[] = [];
  // biome-ignore lint/plugin: minimal EngineClient test double
  const engine = { cancelInstance: async (a: { processInstanceKey: string }) => void cancelled.push(a.processInstanceKey), searchProcessInstances: async () => [] } as never;
  // biome-ignore lint/plugin: partial PullRequest row
  const prRow = { pr_key: KEY, repo: "o/r", number: 9, status: "waiting_review", process_key: "p1" } as unknown as PullRequest;
  return { ...d, engine, prRow, cancelled };
}

test("retireTerminalReviewWait: a CLOSED PR with a confirmed close intent is reopened, not retired", async () => {
  const s = setup("closed-observed");
  let reopened = 0;
  const out = await withPrState("closed", () =>
    retireTerminalReviewWait(s.data, s.engine, s.prRow, "t", "review-wait", async () => {
      reopened++;
      return true;
    }),
  );
  assertEquals([out, reopened, s.cancelled], [null, 1, []], "handled but unfinished: no review is processed on a CLOSED read");
  assertEquals(s.intent(KEY), undefined);
  assertEquals(s.pr(KEY)?.fresh_head_run_head, "h1");
});

for (const [state, reopenOk] of [["closed-observed", false], ["close-requested", true]] as const) {
  test(`retireTerminalReviewWait: a CLOSED PR with a ${state} intent (reopen ${reopenOk}) is never retired as a human close`, async () => {
    const s = setup(state);
    let reopened = 0;
    const out = await withPrState("closed", () =>
      retireTerminalReviewWait(s.data, s.engine, s.prRow, "t", "incident", async () => {
        reopened++;
        return reopenOk;
      }),
    );
    assertEquals([out, s.cancelled], [null, []], "review processing stops while the PR is CLOSED");
    assertEquals(reopened, state === "closed-observed" ? 1 : 0, "an unconfirmed request never authorises a reopen");
    assertEquals(s.intent(KEY)?.state, state);
    assertEquals(s.pr(KEY)?.status, "waiting_review");
  });
}

test("retireTerminalReviewWait: an OPEN read settles a confirmed close intent (side evidence) and records the head", async () => {
  const s = setup("closed-observed");
  const out = await withPrState("open", () => retireTerminalReviewWait(s.data, s.engine, s.prRow, "t"));
  assertEquals(out, false);
  assertEquals(s.intent(KEY), undefined);
  assertEquals(s.pr(KEY)?.fresh_head_run_head, "h1");
});

test("retireTerminalReviewWait: an OPEN read keeps an in-flight close request", async () => {
  const s = setup("close-requested", new Date().toISOString());
  const out = await withPrState("open", () => retireTerminalReviewWait(s.data, s.engine, s.prRow, "t"));
  assertEquals(out, null, "an unsettled OPEN observation is not a confirmed OPEN: no review is processed");
  assertEquals(s.intent(KEY)?.state, "close-requested");
});
// PR #1791 review: a cancelled run (tracking view terminal) must never get its PR reopened.
test("retireTerminalReviewWait: a CLOSED PR whose owner is no longer live is not reopened", async () => {
  const s = setup("closed-observed", undefined, "abandoned");
  let reopened = 0;
  const out = await withPrState("closed", () =>
    retireTerminalReviewWait(s.data, s.engine, s.prRow, "t", "review-wait", async () => {
      reopened++;
      return true;
    }),
  );
  assertEquals([out, reopened], [null, 0]);
  assertEquals(s.intent(KEY)?.state, "closed-observed");
});

test("retireTerminalReviewWait: a stale OPEN read never settles a close confirmed concurrently", async () => {
  const s = setup("closed-observed");
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  const states = ["open", "closed"];
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/pulls/9")) return new Response(JSON.stringify({ merged: false, state: states.shift() ?? "closed", merged_at: null, mergeable_state: "clean", head: { sha: "h1" } }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  let out: boolean | null = false;
  try {
    out = await retireTerminalReviewWait(s.data, s.engine, s.prRow, "t");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assertEquals([out, s.intent(KEY)?.state], [null, "closed-observed"]);
});

// PR #1791 review: a CLOSED read whose re-confirmation no longer reads CLOSED is not an OPEN read either.
test("retireTerminalReviewWait: a no-intent CLOSED read not re-confirmed waits (null), never processes reviews", async () => {
  const s = setup(null);
  const prevFetch = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  const states = ["closed", "open"];
  globalThis.fetch = (async (url: string | URL | Request) => {
    if (String(url).endsWith("/pulls/9")) return new Response(JSON.stringify({ merged: false, state: states.shift() ?? "open", merged_at: null, mergeable_state: "clean", head: { sha: "h1" } }));
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  let out: boolean | null = false;
  try {
    out = await retireTerminalReviewWait(s.data, s.engine, s.prRow, "t");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assertEquals([out, s.cancelled], [null, []]);
});
// The no-intent control (a closed PR is retired) is covered by app/pollReviewsTerminal.test.ts.

// PR #1791 review: an OWNERLESS sample passes an explicit `null` ownership expectation, so an owner enrolled
// during the GitHub re-confirmation invalidates the stale retirement instead of being abandoned by it.
test("retireTerminalReviewWait: an owner enrolled during an ownerless sample's re-read is left live", async () => {
  const s = closeIntentDb([{ pr_key: KEY, process_key: null, status: "waiting_review" }]);
  // biome-ignore lint/plugin: minimal EngineClient test double
  const engine = { cancelInstance: async () => {}, searchProcessInstances: async () => [] } as never;
  // biome-ignore lint/plugin: partial PullRequest row
  const prRow = { pr_key: KEY, repo: "o/r", number: 9, status: "waiting_review", process_key: null } as unknown as PullRequest;
  let reads = 0;
  const out = await withPrState("closed", async () => {
    const prev = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/pulls/9") && ++reads === 2) s.db.prepare(`UPDATE pull_requests SET process_key = 'p-new' WHERE pr_key = ?`).run(KEY);
      return prev(url);
    }) as typeof fetch;
    try {
      return await retireTerminalReviewWait(s.data, engine, prRow, "t");
    } finally {
      globalThis.fetch = prev;
    }
  });
  assertEquals([out, s.pr(KEY)?.["status"], s.pr(KEY)?.["process_key"]], [null, "waiting_review", "p-new"]);
});
