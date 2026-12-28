// Regression for the out-of-band merge wedge (Magikcraft/nano-bpm#723): when a PR is merged
// independently of the process (a maintainer clicks Merge, a mergify queue lands it), the poller
// routes the merge-loop instance back through `attempt-merge`. This worker must detect the
// already-merged state and complete the loop directly — NOT re-run the land protocol, which would post a
// spurious `@mergifyio queue` comment (mergify-queue repos) or a redundant merge call. Forces the
// token transport and stubs `globalThis.fetch` so the single-PR GET reports `merged: true`.
import { assessorAcceptComment } from "../../app/closerLookAssessor.ts";
import { reviewBodyHash } from "../../app/humanAssessment.ts";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { _clearMergeProtocolCache, DEFAULT_MERGE_PROTOCOL } from "../../app/mergeProtocol.ts";
import { reviewHeadToken } from "../../app/reviewWait.ts";
import { noopLog } from "../../test/log.ts";
import { withDependencyLock } from "../../app/overlapOrdering.ts";
import { githubCancelSignal } from "../../app/githubTransient.ts";
import handler, { MERGE_ESCALATION_PREFIX, describeQueueState, landTimeAwaitingRerun, makeHandler, readBackstopWithRetry, phaseCappedTimeoutMs, productionCarry } from "./worker.ts";

// Minimal emulation of the close-intent writes the merge worker issues (issue #1782): settling an intent
// (`DELETE … WHERE pr_key AND head AND state IN (…)`) and recording the nudged head.
function execCloseIntentSql(stores: Record<string, Record<string, unknown>[]>, sql: string, params: unknown[]): { changed: number } {
  if (sql.startsWith(`DELETE FROM "pr_close_intents"`)) {
    const [key, head, ...states] = params;
    const rows = (stores.pr_close_intents ??= []);
    const i = rows.findIndex((r) => r.pr_key === key && r.head === head && states.includes(r.state));
    if (i < 0) return { changed: 0 };
    rows.splice(i, 1);
    return { changed: 1 };
  }
  if (sql.startsWith(`UPDATE "pull_requests" SET "fresh_head_run_head"`)) {
    const [head, ts, key] = params;
    const r = stores.pull_requests.find((x) => x.pr_key === key && !/^toggle-/.test(String(x.fresh_head_run_head ?? "")));
    if (r) Object.assign(r, { fresh_head_run_head: head, updated_at: ts });
    return { changed: r ? 1 : 0 };
  }
  return { changed: 0 };
}

// A confirmed close carries its close evidence (PR #1780) unless `since` is null.
function seedIntent(stores: Record<string, Record<string, unknown>[]>, state: string, head = "h1", since: number | null = state === "closed-observed" ? 1000 : null) {
  (stores.pr_close_intents ??= []).push({ pr_key: "acme/widgets#13", state, head, requested_at: "t", updated_at: "t", closed_since_ms: since, closed_event_id: null });
}

function fakeApp() {
  const stores: Record<string, Record<string, unknown>[]> = {
    pull_requests: [],
    merges: [],
  };
  return {
    app: {
      data: {
        // Raw SQL surface: the closed-PR abandon releases the PR run's repo lock (issue #1316); no lock rows here.
        open: () => ({
          exec: async (sql: string, params: unknown[]) => execCloseIntentSql(stores, sql, params),
          // The matching-intent check `completeNudge` runs before recording (PR #1791 review).
          query: async (sql: string, params: unknown[]) => {
            if (!sql.startsWith(`SELECT 1 FROM "pr_close_intents"`)) return [];
            const [key, head, ...states] = params;
            return (stores.pr_close_intents ?? []).filter((r) => r.pr_key === key && r.head === head && states.includes(r.state)).map(() => ({ 1: 1 }));
          },
        }),
        table(name: string, key: string) {
          const store = (stores[name] ??= []);
          return {
            get: (k: any) => Promise.resolve(store.find((r) => r[key] === k)),
            find: (q: any) =>
              Promise.resolve(
                store.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v)),
              ),
            findOne: (q: any) =>
              Promise.resolve(
                store.find((r) => Object.entries(q).every(([f, v]) => r[f] === v)) ?? null,
              ),
            insert: (row: any) => {
              store.push(row.id === undefined ? { id: store.length + 1, ...row } : row);
              return Promise.resolve(store.length);
            },
            update: (k: any, patch: any) => {
              const row = store.find((r) => r[key] === k);
              if (row) Object.assign(row, patch);
              return Promise.resolve(row);
            },
          };
        },
      },
      log: noopLog(),
      engine: {},
    } as any,
    stores,
  };
}

function withMergedPr(run: (calls: string[]) => Promise<void>): Promise<void> {
  const oldTransport = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const oldToken = process.env["GITHUB_TOKEN"];
  const oldFetch = globalThis.fetch;
  const calls: string[] = [];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token";
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    // Single-PR GET → report the PR as already merged.
    if (/\/pulls\/\d+$/.test(url)) {
      return Promise.resolve(new Response(JSON.stringify({ merged: true, state: "closed", merged_at: "2026-12-14T00:00:00Z", mergeable_state: "clean" })));
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  }) as typeof fetch;
  return run(calls).finally(() => {
    if (oldTransport == null) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = oldTransport;
    if (oldToken == null) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = oldToken;
    globalThis.fetch = oldFetch;
  });
}

test("pr.merge short-circuits an already-merged PR without re-running the land protocol", async () => {
  await withMergedPr(async (calls) => {
    const { app, stores } = fakeApp();
    const out = (await handler(
      {
        variables: {
          prKey: "nanobpm/nano-bpm#723",
          repo: "nanobpm/nano-bpm",
          prNumber: 723,
        },
      } as any,
      app,
    )) as Record<string, unknown>;

    // Completes the loop directly.
    assertEquals(out, { mergeStatus: "merged" });

    // Records exactly one audit row, tagged as the idempotent already-merged path.
    assertEquals(stores.merges.length, 1);
    assertEquals(stores.merges[0].outcome, "merged");
    assertEquals(stores.merges[0].method, "already-merged");

    // Never posts an enqueue comment or issues a merge call (only the read GET happened).
    assertEquals(calls.some((u) => /comments|merge$/.test(u)), false);
  });
});

test("pr.merge does NOT write a merged audit when GitHub cannot canonically confirm the merge (#1221)", async () => {
  await withMergedPr(async () => {
    const { app, stores } = fakeApp();
    const h = makeHandler({
      readReview: async () => null,
      readHeadSha: async () => null,
      confirmMerged: async () => false,
    });
    await h({ variables: { prKey: "nanobpm/nano-bpm#723", repo: "nanobpm/nano-bpm", prNumber: 723 } } as any, app).catch(
      () => undefined,
    );
    assertEquals(stores.merges.filter((r) => r.outcome === "merged" && r.method === "already-merged").length, 0);
  });
});

test("repeated pr.merge attempts on an already-merged PR leave exactly one merged row (#1047)", async () => {
  await withMergedPr(async () => {
    const { app, stores } = fakeApp();
    const job = { variables: { prKey: "nanobpm/nano-bpm#723", repo: "nanobpm/nano-bpm", prNumber: 723 } } as any;
    for (let i = 0; i < 5; i++) {
      assertEquals(await handler(job, app), { mergeStatus: "merged" });
    }
    assertEquals(stores.merges.filter((r) => r.outcome === "merged").length, 1);
  });
});

// The land protocol has three terminal outcomes, dispatched by the worker's exhaustive `matchTags`
// (worker.ts §"Exhaustive dispatch"). The already-merged short-circuit above never reaches that
// dispatch, so the two land branches below — `queued` (repo lands via an on-demand merge queue) and
// `blocked` (GitHub refuses the merge) — pin the behaviour of that critical terminal switch so a
// regression in any arm is caught. Both drive the token transport and route GitHub calls through a
// stubbed `globalThis.fetch`.
// Each recorded call keeps the HTTP method alongside the URL so tests can assert not just *which*
// endpoint the worker hit but *how* (e.g. enqueue via POST, merge via PUT) — a URL-only matcher
// would stay green if the verb regressed.
type GithubCall = { url: string; method: string };

// A handler whose review backstop sees a VERIFIED head-current review, so land-protocol tests
// exercise the protocol dispatch (the backstop now fails CLOSED on an unreadable read, #927).
const reviewedHandler = makeHandler({
  readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
  readHeadSha: async () => "reviewedhead",
});

function withGithub(
  routes: (url: string, init: RequestInit | undefined) => Response | null,
  run: (calls: GithubCall[]) => Promise<void>,
): Promise<void> {
  const oldTransport = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const oldToken = process.env["GITHUB_TOKEN"];
  const oldFetch = globalThis.fetch;
  const calls: GithubCall[] = [];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "test-token";
  _clearMergeProtocolCache();
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase() });
    const res = routes(url, init);
    return Promise.resolve(res ?? new Response("not found", { status: 404 }));
  }) as typeof fetch;
  return run(calls).finally(() => {
    if (oldTransport == null) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = oldTransport;
    if (oldToken == null) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = oldToken;
    globalThis.fetch = oldFetch;
    _clearMergeProtocolCache();
  });
}

// Issue #1165: a mergify-queue enqueue is only `queued` once Mergify ACKNOWLEDGES the command.
function mergifyReply(body: string, at = new Date(Date.now() + 1000).toISOString()) {
  return { id: 99, body, login: "mergify[bot]", association: "NONE", createdAt: at };
}
function mergifyHandler(replies: () => any[]) {
  return makeHandler({
    readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
    readHeadSha: async () => "abcdef1234567",
    readComments: async () => replies(),
    enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
  });
}
const MERGIFY_PROTOCOL =
  "# repo\n\n```merge-protocol\n{ \"land\": { \"method\": \"mergify-queue\", \"comment\": \"@mergifyio queue\" } }\n```\n";
function mergifyRoutes(url: string): Response | null {
  if (/\/contents\/AGENTS\.md$/.test(url)) return new Response(MERGIFY_PROTOCOL);
  if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
  if (/\/issues\/\d+\/comments$/.test(url)) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
  return null;
}

test("pr.merge #1165: an enqueue Mergify never acknowledges escalates now with that reason (not after the landing timeout)", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const out = (await mergifyHandler(() => [])(
      { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any,
      app,
    )) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(/did not acknowledge the enqueue command/.test(String(out.question)), true);
    assertEquals(stores.merges.map((r) => r.outcome), ["enqueue-posted", "blocked"]);
    assertEquals(stores.pull_requests.find((r) => r.pr_key === "acme/widgets#7")?.status === "queued", false);
  });
});

test("pr.merge #1165: an enqueue Mergify cancels escalates with Mergify's reason", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app } = fakeApp();
    const out = (await mergifyHandler(() => [mergifyReply("### 🛑 Queue command cancelled")])(
      { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any,
      app,
    )) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(/Mergify rejected the enqueue command/.test(String(out.question)), true);
  });
});

test("pr.merge #1165: an enqueue already confirmed for this head is not re-posted", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const h = mergifyHandler(() => [mergifyReply("Queue requested")]);
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
    assertEquals(stores.merges.filter((r) => r.outcome === "queued").length, 2);
  });
});

test("pr.merge #1216: a retry never posts a second queue command while Mergify reports the PR in the queue", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    let comments: any[] = [];
    const h = mergifyHandler(() => comments);
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    // 1st attempt: Mergify answers nothing in the bound → unconfirmed escalation.
    assertEquals((await h(job, app)).mergeStatus, "blocked");
    // Its status comment (created earlier, by a previous command) now says the PR is in the queue.
    // Edited in place AFTER the prior enqueue (a status touched before it would be stale and ignored).
    comments = [{ ...mergifyReply("Entered the queue", "2020-01-01T00:00:00Z"), id: 0, updatedAt: new Date(Date.now() - 60_000).toISOString() }];
    for (const r of stores.merges) r.at = new Date(Date.now() - 3_600_000).toISOString(); // past the confirm bound
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: a LATER identical command never hides the saved attempt's confirmation (no duplicate post)", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const dup = { id: 150, body: "@mergifyio queue", login: "maintainer", association: "MEMBER", createdAt: new Date(Date.now() + 2000).toISOString() };
    const h = mergifyHandler(() => [mergifyReply("Queue requested"), dup]);
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    assertEquals(/comment-id=1\b/.test(String(stores.merges[0].detail)), true);
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: an `already enqueued` replay row never becomes the reply-window anchor (no re-post on a 3rd invocation)", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const replyAt = new Date(Date.now() + 1000).toISOString(); // FIXED reply timestamp
    const h = mergifyHandler(() => [mergifyReply("Queue requested", replyAt)]);
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    // Advance the clock: the replay row is now well after Mergify's (fixed) reply.
    for (const r of stores.merges) {
      if (String(r.detail).startsWith("already enqueued")) r.at = new Date(Date.now() + 3_600_000).toISOString();
    }
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: a push during the prior-enqueue comment lookup retries instead of enqueueing the new head", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    let head = "abcdef1234567";
    let second = false;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => head,
      readComments: async () => {
        if (second) {
          // second invocation's lookup: the prior enqueue was dequeued and a push lands mid-read
          head = "fffffff0000000";
          return [mergifyReply("### 🛑 has been dequeued", new Date(Date.now() + 2000).toISOString())];
        }
        return [mergifyReply("Queue requested")];
      },
      enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
    });
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    second = true;
    assertEquals(await h(job, app), { mergeStatus: "retry", mergeCooldown: false });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: a push landing while the write-ahead row is reserved retries and never posts for the new head", async () => {
  for (const moved of ["fffffff0000000", null] as const) {
    await withGithub(mergifyRoutes, async (calls) => {
      const { app, stores } = fakeApp();
      let head: string | null = "abcdef1234567";
      const table = app.data.table.bind(app.data);
      (app.data as any).table = (name: string, key: string) => {
        const t = table(name, key);
        if (name !== "merges") return t;
        return {
          ...t,
          insert: async (row: any) => {
            const id = await t.insert(row);
            if (row.outcome === "enqueue-posted") head = moved; // push (or unreadable head) mid-insert
            return id;
          },
        };
      };
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
        readHeadSha: async () => {
          if (head === null) throw new Error("unreadable");
          return head;
        },
        readComments: async () => [mergifyReply("Queue requested")],
        enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
      });
      const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
      assertEquals(await h(job, app), { mergeStatus: "retry", mergeCooldown: false });
      const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
      assertEquals(posts.length, 0);
      assertEquals(stores.merges.some((r) => r.outcome === "enqueue-posted"), false);
    });
  }
});

test("pr.merge routes a mergify-queue repo through the queued branch (enqueue comment, status=queued)", async () => {
  // AGENTS.md publishes a mergify-queue land protocol, so the worker enqueues via a comment rather
  // than issuing a direct merge; the queued arm of `matchTags` marks the PR `queued` and returns.
  const protocol =
    "# repo\n\n```merge-protocol\n{ \"land\": { \"method\": \"mergify-queue\", \"comment\": \"@mergifyio queue\" } }\n```\n";
  await withGithub(
    (url) => {
      if (/\/contents\/AGENTS\.md$/.test(url)) return new Response(protocol);
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      if (/\/issues\/\d+\/comments$/.test(url)) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      return null;
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const out = (await mergifyHandler(() => [mergifyReply("Queue requested — the merge queue status continues below")])(
        { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any,
        app,
      )) as Record<string, unknown>;

      // Queued arm: waits for `merge-landed`, so it reports `queued` (not `merged`/`blocked`).
      assertEquals(out, { mergeStatus: "queued" });

      // Enqueued via the protocol's comment (POST), never a direct merge PUT.
      assertEquals(
        calls.some((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST"),
        true,
      );
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);

      // Audit row records the queue-comment land, and the PR row is flipped to `queued`.
      assertEquals(stores.merges.map((r) => r.outcome), ["enqueue-posted", "queued"]);
      assertEquals(stores.merges[1].method, "queue-comment");
      assertEquals(stores.pull_requests.find((r) => r.pr_key === "acme/widgets#7")?.status, "queued");
    },
  );
});

test("pr.merge routes a refused merge through the blocked branch (escalation payload)", async () => {
  // Default (gh-merge) protocol; GitHub refuses the merge PUT, so `mergePr` reports `blocked` and the
  // blocked arm of `matchTags` shapes the human-facing escalation question from the failure detail.
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url))
        return new Response("Pull Request is not mergeable", { status: 405, statusText: "Method Not Allowed" });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "dirty" }));
      return null; // no AGENTS.md / merge-protocol.json → DEFAULT gh-merge protocol
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const out = (await reviewedHandler(
        { variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any,
        app,
      )) as Record<string, unknown>;

      // Blocked arm: surfaces both the loop-terminal `mergeStatus` and the escalation `status`.
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(out.status, "blocked");
      assertEquals(typeof out.question, "string");
      assertEquals((out.question as string).startsWith("Automated merge was blocked:"), true);
      assertEquals(out.mergeBlockMethod, "github-refusal", "issue #898: the refusal names its cause");

      // Attempted a real merge PUT (not an enqueue comment), and recorded a blocked audit row.
      assertEquals(
        calls.some((c) => /\/pulls\/\d+\/merge$/.test(c.url) && c.method === "PUT"),
        true,
      );
      assertEquals(calls.some((c) => /\/comments$/.test(c.url)), false);
      assertEquals(stores.merges.map((r) => r.outcome), ["enqueue-abandoned", "blocked"]);
    },
  );
});

test("pr.merge routes a transient base-moved race through the retry branch (no escalation payload)", async () => {
  // #334: GitHub aborts the merge PUT with the 405 "Base branch was modified. Review and try the
  // merge again." race. `mergePr` classifies it as `retry` (not `blocked`), and the retry arm of
  // `matchTags` returns ONLY the loop-terminal `mergeStatus` — no `status`/`question` escalation
  // payload — so the model re-attempts on the settled base instead of paging a human.
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url))
        return new Response("Base branch was modified. Review and try the merge again.", {
          status: 405,
          statusText: "Method Not Allowed",
        });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null; // no AGENTS.md / merge-protocol.json → DEFAULT gh-merge protocol
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const out = (await reviewedHandler(
        { variables: { prKey: "acme/widgets#11", repo: "acme/widgets", prNumber: 11 } } as any,
        app,
      )) as Record<string, unknown>;

      // Retry arm: transient — surfaces the loop-terminal `mergeStatus` only, NO escalation fields.
      assertEquals(out, { mergeStatus: "retry", mergeCooldown: false });
      assertEquals(out.status, undefined);
      assertEquals(out.question, undefined);

      // Attempted a real merge PUT and recorded the retry audit row (not a swallowed block).
      assertEquals(
        calls.some((c) => /\/pulls\/\d+\/merge$/.test(c.url) && c.method === "PUT"),
        true,
      );
      assertEquals(stores.merges.map((r) => r.outcome), ["enqueue-abandoned", "retry"]);
    },
  );
});

test("pr.merge (PR #1780 review): an evidence-less confirmed close is escalated, never reopened", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const { app, stores } = fakeApp();
      stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging" });
      seedIntent(stores, "closed-observed", "h1", null);
      let asked = 0;
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        reopen: async () => {
          asked++;
          return true;
        },
      });
      const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals([asked, out.mergeStatus], [0, "blocked"]);
    },
  );
});

for (const reopened of [true, false]) {
  test(`pr.merge: a PR nwf closed itself is ${reopened ? "reopened" : "escalated"}, never abandoned (issue #1257)`, async () => {
    await withGithub(
      (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
      async () => {
        const { app, stores } = fakeApp();
        stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging" }); seedIntent(stores, "closed-observed");
        let asked = 0;
        const h = makeHandler({
          readReview: async () => null,
          readHeadSha: async () => null,
          reopen: async (_r, _n, since) => {
            asked++;
            assertEquals(since, 1000); // PR #1780 review: bound to the persisted close evidence
            return reopened;
          },
        });
        const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
        assertEquals(asked, 1);
        assertEquals(stores.merges.filter((r) => r.outcome === "abandoned").length, 0);
        const row = stores.pull_requests.find((r) => r.pr_key === "acme/widgets#13");
        assert(row?.status !== "abandoned");
        if (reopened) {
          assertEquals(out, { mergeStatus: "retry", mergeCooldown: true });
          assertEquals(row?.fresh_head_run_head, "h1");
          assertEquals(stores.pr_close_intents, [], "the reopen settles the intent");
        } else {
          assertEquals(out.mergeStatus, "blocked");
          assert(String(out.question).includes("could not safely confirm or complete the reopen"));
          // PR #1780 review: never asserts the PR was not closed by a person — a later human close is possible.
          assert(!String(out.question).includes("NOT closed by a person"));
          assert(String(out.question).includes("cancel this run"));
          assertEquals(stores.pr_close_intents?.[0]?.state, "closed-observed");
        }
      },
    );
  });
}

test("pr.merge: an intent-only marker (close outcome unknown) on a closed PR escalates — never reopens, never abandons (PR #1673 review)", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const { app, stores } = fakeApp();
      stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging" }); seedIntent(stores, "close-requested");
      let asked = 0;
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        readPrState: async () => ({ merged: false, state: "closed" }) as any,
        reopen: async () => {
          asked++;
          return true;
        },
      });
      const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals([asked, out.mergeStatus], [0, "blocked"]);
      assertEquals(stores.merges.filter((r) => r.outcome === "abandoned").length, 0);
      assertEquals(stores.pr_close_intents?.[0]?.state, "close-requested");
    },
  );
});

test("pr.merge: a successful reopen never settles a newer nudge's intent installed mid-flight (issue #1782)", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const { app, stores } = fakeApp();
      stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging", process_key: "run-1" }); seedIntent(stores, "closed-observed");
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        readPrState: async () => ({ merged: false, state: "closed" }) as any,
        reopen: async () => {
          Object.assign(stores.pull_requests[0] as object, { process_key: "run-2" });
          Object.assign(stores.pr_close_intents[0] as object, { state: "close-requested", head: "h2" });
          return true;
        },
      });
      const out = await h({ processInstanceKey: "run-1", variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app);
      assertEquals([stores.pr_close_intents[0]?.state, stores.pr_close_intents[0]?.head], ["close-requested", "h2"]);
      // Superseded mid-reopen: the stale job exits instead of retrying into pr.arm-merge.
      assertEquals(out, { mergeStatus: "abandoned" });
    },
  );
});

for (const [label, extra, jobKey, tracking] of [
  ["a cancelled (abandoned) owner", { status: "abandoned" }, undefined, undefined],
  ["a cancellation derived only in the tracking view (base merging)", {}, undefined, "abandoned"],
] as const) {
  test(`pr.merge: ${label} never reopens a closed PR — PR #1673 review`, async () => {
    await withGithub(
      (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
      async () => {
        const { app, stores } = fakeApp();
        stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging", ...extra });
        seedIntent(stores, "closed-observed");
        if (tracking) (stores.pull_requests__tracking ??= []).push({ pr_key: "acme/widgets#13", derived_status: tracking });
        let asked = 0;
        const h = makeHandler({
          readReview: async () => null,
          readHeadSha: async () => null,
          readPrState: async () => ({ merged: false, state: "closed" }) as any,
          reopen: async () => {
            asked++;
            return true;
          },
        });
        const out = (await h({ processInstanceKey: jobKey, variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
        assertEquals(asked, 0);
        assertEquals(out, { mergeStatus: "abandoned" });
      },
    );
  });
}

test("pr.merge: owner + marker come from the SAME fresh tracking row as liveness — a replaced owner in the view never reopens (PR #1673 review)", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const { app, stores } = fakeApp();
      stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging", process_key: "run-1" }); seedIntent(stores, "closed-observed");
      (stores.pull_requests__tracking ??= []).push({ pr_key: "acme/widgets#13", derived_status: "merging", process_key: "run-2", fresh_head_run_head: "h2" });
      let asked = 0;
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        readPrState: async () => ({ merged: false, state: "closed" }) as any,
        reopen: async () => {
          asked++;
          return true;
        },
      });
      const out = (await h({ processInstanceKey: "run-1", variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals([asked, out.mergeStatus], [0, "abandoned"]);
      assertEquals(stores.merges.filter((r) => r.outcome === "abandoned").length, 0);
    },
  );
});

for (const intentState of ["closed-observed", "close-requested"]) {
  test(`pr.merge: an UNREADABLE re-check escalates instead of cycling silently (${intentState}) — PR #1673 review`, async () => {
    await withGithub(
      (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
      async () => {
        const { app, stores } = fakeApp();
        stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging" }); seedIntent(stores, intentState);
        const h = makeHandler({
          readReview: async () => null,
          readHeadSha: async () => null,
          readPrState: async () => {
            throw new Error("unreadable");
          },
          reopen: async () => false,
        });
        const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
        assertEquals(out.mergeStatus, "blocked");
      },
    );
  });
}

test("pr.merge: a stale merge job (replaced owner) neither reopens nor abandons the replacement run — PR #1673 review", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const { app, stores } = fakeApp();
      stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "converging", process_key: "new-run" }); seedIntent(stores, "closed-observed");
      let asked = 0;
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        reopen: async () => {
          asked++;
          return true;
        },
      });
      const out = (await h({ processInstanceKey: "old-run", variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals(asked, 0);
      assertEquals(out, { mergeStatus: "abandoned" });
      const row = stores.pull_requests.find((r) => r.pr_key === "acme/widgets#13");
      assertEquals([row?.status, stores.pr_close_intents?.[0]?.state], ["converging", "closed-observed"]);
      assertEquals(stores.merges.filter((r) => r.outcome === "abandoned").length, 0);
    },
  );
});

test("pr.merge: a failed reopen of an nwf-closed PR that merged meanwhile retries instead of escalating (issue #1257)", async () => {
  const { app, stores } = fakeApp();
  stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging" }); seedIntent(stores, "closed-observed");
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        reopen: async () => false,
        readPrState: async () => ({ merged: true, state: "merged" }) as any,
      });
      const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals(out, { mergeStatus: "retry", mergeCooldown: true });
    },
  );
});

test("pr.merge: a closed PR the poller reopened between reads is retried, not abandoned (issue #1257)", async () => {
  const { app, stores } = fakeApp();
  stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging", fresh_head_run_head: "h1" });
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const h = makeHandler({ readReview: async () => null, readHeadSha: async () => null, readPrState: async () => ({ merged: false, state: "open" }) as any });
      const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals(out, { mergeStatus: "retry", mergeCooldown: true });
      assertEquals(stores.merges.filter((r) => r.outcome === "abandoned").length, 0);
    },
  );
});

test("pr.merge: a close intent committed during the no-intent CLOSED re-read retries, never abandons (PR #1791 review)", async () => {
  const { app, stores } = fakeApp();
  stores.pull_requests.push({ pr_key: "acme/widgets#13", repo: "acme/widgets", number: 13, status: "merging" });
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const h = makeHandler({
        readReview: async () => null,
        readHeadSha: async () => null,
        // nwf's own close lands while the re-read is awaited: its CLOSED answer is not terminal.
        readPrState: async () => {
          seedIntent(stores, "close-requested");
          return { merged: false, state: "closed" } as any;
        },
      });
      const out = (await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app)) as Record<string, unknown>;
      assertEquals(out, { mergeStatus: "retry", mergeCooldown: true });
      assertEquals(stores.merges.filter((r) => r.outcome === "abandoned").length, 0);
    },
  );
});

test("pr.merge: a failed marker lookup propagates instead of abandoning (issue #1257)", async () => {
  const { app } = fakeApp();
  const real = app.data.table.bind(app.data);
  (app.data as any).table = (name: string, key: string) => {
    const t = real(name, key);
    return name === "pull_requests" ? { ...t, find: async () => { throw new Error("db down"); } } : t;
  };
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "clean" })) : null),
    async () => {
      const h = makeHandler({ readReview: async () => null, readHeadSha: async () => null });
      let threw = false;
      try {
        await h({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app);
      } catch {
        threw = true;
      }
      assert(threw);
    },
  );
});

test("pr.merge abandons a closed-not-merged PR without escalating (terminal abandon, #342)", async () => {
  // #342/#350: a PR CLOSED on GitHub without merging (e.g. superseded by a newer PR) can never
  // land. The worker must NOT fall through to the land protocol — that returns blocked/conflict and
  // escalates a merge no human can complete, orphaning the process on a dead PR. Instead it records
  // a terminal `abandoned` audit row and returns `mergeStatus:"abandoned"` (the model's
  // terminate/abandon end event), opening NO escalation. Symmetric with the already-merged
  // short-circuit; both are decided from the same single live-state read.
  await withGithub(
    (url) => {
      // Single-PR GET → PR is closed (state="closed") and NOT merged.
      if (/\/pulls\/\d+$/.test(url))
        return new Response(JSON.stringify({ merged: false, draft: false, state: "closed", mergeable_state: "dirty" }));
      return null; // no AGENTS.md / merge-protocol.json → DEFAULT gh-merge protocol
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const out = (await handler(
        { variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any,
        app,
      )) as Record<string, unknown>;

      // Abandon short-circuit: loop-terminal `mergeStatus` only, NO escalation payload.
      assertEquals(out, { mergeStatus: "abandoned" });
      assertEquals(out.status, undefined);
      assertEquals(out.question, undefined);

      // Records exactly one terminal audit row tagged as the closed-PR abandon path.
      assertEquals(stores.merges.length, 1);
      assertEquals(stores.merges[0].outcome, "abandoned");
      assertEquals(stores.merges[0].method, "pr-closed");

      // Flips the PR row to the terminal `abandoned` status. This path drives a terminate end event
      // that runs NO mark-merged/mark-abandoned worker, so the worker must set the terminal status
      // itself — otherwise the row stays in a non-terminal in-flight status (e.g. `merging`) and is
      // tracked/scanned forever even though the merge loop is done (#342 review).
      const prRow = stores.pull_requests.find((r) => r.pr_key === "acme/widgets#13");
      assertEquals(prRow?.status, "abandoned");

      // Never attempts a merge PUT or posts an enqueue comment on the dead PR (only the read GET).
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      assertEquals(calls.some((c) => /\/comments$/.test(c.url)), false);
    },
  );
});

// ── Merge-loop backstop (issue #923 §3) ──────────────────────────────────────
// Just before landing, the worker re-checks that a HEAD-CURRENT Copilot review exists. A head that
// moved between convergence and landing — or a review that never existed (the nano-bpm#1443
// fail-open: merged with ZERO reviews) — must block the landing, not slip through. These tests
// drive the backstop through `makeHandler`'s injected readers; the fetch stub only needs the
// single-PR GET (liveness) since the injected readers replace the review/head fetches.

function backstopRoutes(url: string): Response | null {
  if (/\/pulls\/\d+$/.test(url)) {
    return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
  }
  return null; // no AGENTS.md / merge-protocol.json → DEFAULT gh-merge protocol
}

test("pr.merge #923: refuses to land when NO Copilot review exists (the #1443 fail-open)", async () => {
  await withGithub(backstopRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const backstop = makeHandler({
      // Verified "no Copilot review on this PR" + a readable head → missing → BLOCK.
      readReview: async () => ({ body: "", commitId: null }),
      readHeadSha: async () => "headsha4444444444444444444444444444444444",
    });
    const out = (await backstop(
      { variables: { prKey: "acme/widgets#21", repo: "acme/widgets", prNumber: 21 } } as any,
      app,
    )) as Record<string, unknown>;

    // Issue #939: an automatable remedy → `review-pending` (the model requests + waits), NEVER a
    // human escalation payload on the first occurrence.
    assertEquals(out, { mergeStatus: "review-pending", reviewHead: "headsha4444444444444444444444444444444444" });

    // The refusal is audited, and NO land was attempted (no merge PUT, no enqueue comment).
    assertEquals(stores.merges.length, 1);
    assertEquals(stores.merges[0].outcome, "review-pending");
    assertEquals(stores.merges[0].method, "review-backstop");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
    assertEquals(calls.some((c) => /\/comments$/.test(c.url)), false);
  });
});

test("pr.merge #923: refuses to land when the head MOVED past the latest review (stale at land time)", async () => {
  await withGithub(backstopRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const backstop = makeHandler({
      // The review was submitted against the OLD head; the branch has since advanced.
      readReview: async () => ({ body: "lgtm", commitId: "oldsha1111111111111111111111111111111111" }),
      readHeadSha: async () => "newsha2222222222222222222222222222222222",
    });
    const out = (await backstop(
      { variables: { prKey: "acme/widgets#23", repo: "acme/widgets", prNumber: 23 } } as any,
      app,
    )) as Record<string, unknown>;

    assertEquals(out, { mergeStatus: "review-pending", reviewHead: "newsha2222222222222222222222222222222222" });
    assertEquals(stores.merges[0].method, "review-backstop");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
  });
});

test("pr.merge #923: a HEAD-CURRENT review lands normally (backstop control)", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }), { status: 200 });
      return backstopRoutes(url);
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const backstop = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "samesha33333333333333333333333333333333" }),
        readHeadSha: async () => "samesha33333333333333333333333333333333",
      });
      const out = (await backstop(
        { variables: { prKey: "acme/widgets#25", repo: "acme/widgets", prNumber: 25 } } as any,
        app,
      )) as Record<string, unknown>;

      // The backstop passes and the ordinary land protocol runs (direct merge).
      assertEquals(out, { mergeStatus: "merged" });
      assertEquals(
        calls.some((c) => /\/pulls\/\d+\/merge$/.test(c.url) && c.method === "PUT"),
        true,
      );
      assertEquals(stores.merges.some((m) => m.method === "review-backstop"), false);
    },
  );
});

for (const [label, readReview, readHeadSha] of [
  ["review read null", async () => null, async () => "h9"],
  ["review read throws", async () => { throw new Error("boom"); }, async () => "h9"],
  ["head read null", async () => ({ body: "lgtm", commitId: "h9" }), async () => null],
  ["head read throws", async () => ({ body: "lgtm", commitId: "h9" }), async () => { throw new Error("boom"); }],
  ["head read empty", async () => ({ body: "lgtm", commitId: "h9" }), async () => "  "],
] as const) {
  test(`pr.merge #927: an UNVERIFIABLE backstop read (${label}) fails CLOSED — no land, audited refusal`, async () => {
    await withGithub(
      (url) => {
        if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }), { status: 200 });
        return backstopRoutes(url);
      },
      async (calls) => {
        const { app, stores } = fakeApp();
        const backstop = makeHandler({ readReview, readHeadSha, backstopRetry: { sleep: async () => {} } } as any);
        const out = (await backstop(
          { variables: { prKey: "acme/widgets#27", repo: "acme/widgets", prNumber: 27 } } as any,
          app,
        )) as Record<string, unknown>;
        assertEquals(out.mergeStatus, "blocked");
        assertEquals(out.status, "blocked");
        assertEquals((out.question as string).includes("could not be read"), true);
        assertEquals(stores.merges.length, 1);
        assertEquals(stores.merges[0].outcome, "blocked");
        assertEquals(stores.merges[0].method, "review-backstop");
        assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
        assertEquals(calls.some((c) => /\/comments$/.test(c.url)), false);
      },
    );
  });
}

test("pr.merge #927: reproduces nano-bpm#1467 — review REQUESTED but not yet arrived on a mergify-queue repo → no `@mergifyio queue`", async () => {
  const protocol =
    "# repo\n\n```merge-protocol\n{ \"land\": { \"method\": \"mergify-queue\", \"comment\": \"@mergifyio queue\" } }\n```\n";
  for (const readReview of [async () => ({ body: "", commitId: null }), async () => null]) {
    await withGithub(
      (url) => {
        if (/\/contents\/AGENTS\.md$/.test(url)) return new Response(protocol);
        if (/\/issues\/\d+\/comments$/.test(url)) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
        return backstopRoutes(url);
      },
      async (calls) => {
        const { app, stores } = fakeApp();
        const backstop = makeHandler({ readReview, readHeadSha: async () => "e597b399", backstopRetry: { sleep: async () => {} } } as any);
        const out = (await backstop(
          { variables: { prKey: "acme/widgets#1467", repo: "acme/widgets", prNumber: 1467 } } as any,
          app,
        )) as Record<string, unknown>;
        assertEquals(["blocked", "review-pending"].includes(String(out.mergeStatus)), true);
        assertEquals(stores.merges[0].method, "review-backstop");
        assertEquals(calls.some((c) => /\/comments$/.test(c.url)), false);
        assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      },
    );
  }
});

test("pr.merge #923: a head-current review whose summary reports OPEN findings blocks landing", async () => {
  await withGithub(backstopRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const backstop = makeHandler({
      readReview: async () => ({ body: "### 🟡 Changes recommended\n<summary>2 open issues</summary>", commitId: "h1" }),
      readHeadSha: async () => "h1",
      readThreads: async () => [],
    });
    const out = (await backstop({ variables: { prKey: "acme/widgets#29", repo: "acme/widgets", prNumber: 29 } } as any, app)) as Record<string, unknown>;
    // Issue #939: findings on a head-current review re-enter convergence, never a human.
    assertEquals(out, { mergeStatus: "review-findings" });
    assertEquals(stores.merges[0].outcome, "review-findings");
    assertEquals(stores.merges[0].method, "review-backstop");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
  });
});

test("pr.merge #923: the direct merge pins the verified head SHA (no check-then-merge race)", async () => {
  let putBody = "";
  await withGithub(
    (url, init) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) {
        putBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ merged: true }), { status: 200 });
      }
      return backstopRoutes(url);
    },
    async () => {
      const { app } = fakeApp();
      const backstop = makeHandler({ readReview: async () => ({ body: "lgtm", commitId: "h2" }), readHeadSha: async () => "h2" });
      await backstop({ variables: { prKey: "acme/widgets#31", repo: "acme/widgets", prNumber: 31 } } as any, app);
      assertEquals(JSON.parse(putBody).sha, "h2");
    },
  );
});

test("pr.merge #923: a queue-comment repo whose head moved after the backstop retries instead of enqueueing", async () => {
  const protocol =
    "# repo\n\n```merge-protocol\n{ \"land\": { \"method\": \"mergify-queue\", \"comment\": \"@mergifyio queue\" } }\n```\n";
  await withGithub(
    (url) => {
      if (/\/contents\/AGENTS\.md$/.test(url)) return new Response(protocol);
      if (/\/issues\/\d+\/comments$/.test(url)) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
      return backstopRoutes(url);
    },
    async (calls) => {
      const { app } = fakeApp();
      const heads = ["h3", "h4"];
      const backstop = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "h3" }),
        readHeadSha: async () => heads.shift() ?? "h4",
      });
      const out = (await backstop({ variables: { prKey: "acme/widgets#33", repo: "acme/widgets", prNumber: 33 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "retry");
      assertEquals(calls.some((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST"), false);
    },
  );
});

for (const [label, finalRead] of [
  ["null", async () => null],
  ["throwing", async () => {
    throw new Error("502");
  }],
  ["blank", async () => "  "],
] as const) {
  test(`pr.merge #927: a queue-comment repo whose FINAL head re-read is ${label} retries instead of enqueueing`, async () => {
    const protocol =
      "# repo\n\n```merge-protocol\n{ \"land\": { \"method\": \"mergify-queue\", \"comment\": \"@mergifyio queue\" } }\n```\n";
    await withGithub(
      (url) => {
        if (/\/contents\/AGENTS\.md$/.test(url)) return new Response(protocol);
        if (/\/issues\/\d+\/comments$/.test(url)) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
        return backstopRoutes(url);
      },
      async (calls) => {
        const { app, stores } = fakeApp();
        let n = 0;
        const backstop = makeHandler({
          readReview: async () => ({ body: "lgtm", commitId: "h3" }),
          readHeadSha: async () => (n++ === 0 ? "h3" : finalRead()),
        } as any);
        const out = (await backstop({ variables: { prKey: "acme/widgets#34", repo: "acme/widgets", prNumber: 34 } } as any, app)) as Record<string, unknown>;
        assertEquals(out.mergeStatus, "retry");
        assertEquals(stores.merges.some((m) => m.outcome === "retry"), true, "retry audit row");
        assertEquals(calls.some((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST"), false);
        assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false, "no merge call");
      },
    );
  });
}

// ── Defect-class guard (issue #939) ──────────────────────────────────────────
// No merge-gate refusal whose remedy is fully automatable (missing head-current review, a review
// made stale by a loop push, findings on a head-current review) may produce a human escalation
// payload (`status`/`question`) on its first occurrence.
for (const [label, review, head] of [
  ["no review ever submitted", { body: "", commitId: null }, "h10"],
  ["review stale after a loop push", { body: "lgtm", commitId: "old" }, "h10"],
  ["head-current review with findings", { body: "### 🟡 Changes recommended\n<summary>1 open issue</summary>", commitId: "h10" }, "h10"],
] as const) {
  test(`pr.merge #939: an automatable refusal (${label}) never yields a human escalation payload`, async () => {
    await withGithub(backstopRoutes, async () => {
      const { app } = fakeApp();
      const backstop = makeHandler({ readReview: async () => review, readHeadSha: async () => head });
      const out = (await backstop({ variables: { prKey: "acme/widgets#40", repo: "acme/widgets", prNumber: 40 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.status, undefined);
      assertEquals(out.question, undefined);
      assertEquals(out.mergeStatus === "blocked", false);
    });
  });
}

const FROZEN_RESOLVED_BODY = [
  "### 🟡 Changes recommended",
  "<details open>",
  "<summary><strong>1 open issue</strong></summary>",
  "",
  "- [Fix A](https://github.com/acme/widgets/pull/30#discussion_r11) · New",
  "</details>",
].join("\n");

test("pr.merge #1018: a frozen summary whose linked threads are all resolved does not bounce to convergence", async () => {
  await withGithub(backstopRoutes, async () => {
    const { app, stores } = fakeApp();
    const backstop = makeHandler({
      readReview: async () => ({ body: FROZEN_RESOLVED_BODY, commitId: "h1" }),
      readHeadSha: async () => "h1",
      readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["x"], commentIds: ["11"] }],
    });
    const out = (await backstop({ variables: { prKey: "acme/widgets#30", repo: "acme/widgets", prNumber: 30 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus === "review-findings", false);
    assertEquals(stores.merges.some((m: any) => m.outcome === "review-findings"), false);
  });
});

test("pr.merge #1018: an unreadable thread set keeps the frozen findings blocking (fail closed)", async () => {
  await withGithub(backstopRoutes, async (calls) => {
    const { app } = fakeApp();
    const backstop = makeHandler({
      readReview: async () => ({ body: FROZEN_RESOLVED_BODY, commitId: "h1" }),
      readHeadSha: async () => "h1",
      readThreads: async () => {
        throw new Error("boom");
      },
    });
    const out = (await backstop({ variables: { prKey: "acme/widgets#30", repo: "acme/widgets", prNumber: 30 } } as any, app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "review-findings" });
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
  });
});

// ── Human assessment of "Needs a closer look" (issue #1037) ──────────────────
// nano-bpm#1850 spun arm → attempt → review-findings every ~5 min with no escalation: a head-current
// 🔵 verdict with zero threads is a HUMAN assessment request no agent push can clear.
const CLOSER_LOOK_BODY =
  "## Pull request overview\n\n### 🔵 Needs a closer look\n\nHuman assessment is needed for probe exhaustion.\n\n<details><summary>No open issues</summary>\n</details>";
const AHEAD = "68de21c0aaaabbbbccccddddeeeeffff00001111";
const landRoutes = (url: string) => {
  if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }), { status: 200 });
  return backstopRoutes(url);
};
const assessHandler = (comments: any[] = [], carry?: any) =>
  makeHandler({
    carry,
    readReview: async () => ({ body: CLOSER_LOOK_BODY, commitId: AHEAD }),
    readHeadSha: async () => AHEAD,
    readThreads: async () => [{ isResolved: true, path: "a.ts", bodies: ["x"], commentIds: ["1"] }],
    readComments: async () => comments,
  });
const vars = (extra: Record<string, unknown> = {}) =>
  ({ variables: { prKey: "acme/widgets#40", repo: "acme/widgets", prNumber: 40, ...extra } }) as any;

test("pr.merge #1037: a closer-look-only verdict escalates ONCE to a human (no reconverge, no land)", async () => {
  await withGithub(landRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const out = (await assessHandler()(vars(), app)) as Record<string, unknown>;
    // `blocked` + question → the model's merge-esc-attempt arm opens exactly one escalation and the
    // token parks on wait-merge-answer: no further pr.merge attempt until a human answers.
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("Human assessment is needed for probe exhaustion."), true);
    assertEquals(String(out.question).includes("nano-assessment: accept 68de21c"), true);
    assertEquals(stores.merges.map((m) => m.outcome), ["human-assessment"]);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
  });
});

// The exact winning completion of the parked `wait-merge-answer` (issue #1037 review): its ledger id
// rides the resumed token as `completedCompletionId`.
const PIK = "2251799813685300";
const ANSWERED_TASK_KEY = "2251799813700001";
async function answered(
  app: any,
  answer: string,
  opts: { actor?: string; autoApplied?: number; element?: string; pik?: string; at?: string; taskKey?: string } = {},
): Promise<number> {
  await app.data.table("task_completions", "id").insert({
    user_task_key: opts.taskKey ?? ANSWERED_TASK_KEY,
    element_id: opts.element ?? "wait-merge-answer",
    process_instance_key: opts.pik ?? PIK,
    actor_kind: opts.actor ?? "human",
    actor_id: "jwulf",
    auto_applied: opts.autoApplied ?? 0,
    reverted: 0,
    variables_json: JSON.stringify({ answer }),
    created_at: opts.at ?? new Date(Date.now() + 1000).toISOString(),
  });
  const rows = await app.data.table("task_completions", "id").find({});
  return rows.length;
}
const resumed = (completedCompletionId: number, answer: string) =>
  ({ processInstanceKey: PIK, variables: { prKey: "acme/widgets#40", repo: "acme/widgets", prNumber: 40, answer, completedCompletionId } }) as any;

test("pr.merge #1037: a human-attributed accept lands that head; an un-parked inherited accept does not", async () => {
  await withGithub(landRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    await assessHandler()(vars(), app);
    // record-answer → arm-merge stamps review-wait-ended before the re-attempt.
    await app.data.table("merges", "id").insert({ pr_key: "acme/widgets#40", outcome: "review-wait-ended" });
    const id = await answered(app, "accept");
    const out = (await assessHandler()(resumed(id, "accept"), app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "merged" });
    assertEquals(stores.merges.some((m) => m.outcome === "assessment-accepted"), true);
    assertEquals(calls.some((c) => /\/pulls\/\d+\/merge$/.test(c.url) && c.method === "PUT"), true);
  });
  await withGithub(landRoutes, async (calls) => {
    const { app } = fakeApp();
    // An `answer` left over from an unrelated escalation never accepts an un-parked head.
    const out = (await assessHandler()(vars({ answer: "accept" }), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
  });
});

// Every way an `answer: "accept"` can reach pr.merge WITHOUT a human answering this park must re-park
// (one blocked result, no land): no ledger row, an agent/steward answer, an auto-applied replay, a
// completion recorded BEFORE the park (a redelivered job inheriting a stale answer), another instance,
// another element, and a human row whose own answer is not an acceptance.
for (const [name, mk] of [
  ["no completion id (redelivered job, inherited answer)", async () => 0],
  ["agent-attributed answer", async (app: any) => answered(app, "accept", { actor: "agent" })],
  ["auto-applied adjudication replay", async (app: any) => answered(app, "accept", { autoApplied: 1 })],
  ["completion recorded before the park (stale)", async (app: any) => answered(app, "accept", { at: "2000-01-01T00:00:00.000Z" })],
  ["completion from another process instance", async (app: any) => answered(app, "accept", { pik: "999" })],
  ["completion of another user task", async (app: any) => answered(app, "accept", { element: "wait-answer" })],
  ["human completion whose answer is not accept", async (app: any) => answered(app, "accept only after fixing X")],
] as const) {
  test(`pr.merge #1037: ${name} does not accept the assessment`, async () => {
    await withGithub(landRoutes, async (calls) => {
      const { app, stores } = fakeApp();
      await assessHandler()(vars(), app);
      const id = await mk(app);
      const out = (await assessHandler()(resumed(id, "accept"), app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(stores.merges.some((m) => m.outcome === "assessment-accepted"), false);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
    });
  });
}

test("pr.merge #1037: a human fix answer re-enters convergence carrying the answer", async () => {
  await withGithub(landRoutes, async () => {
    const { app } = fakeApp();
    await assessHandler()(vars(), app);
    const id = await answered(app, "fix: bound the probe pool");
    const out = (await assessHandler()(resumed(id, "fix: bound the probe pool"), app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "review-findings", assessmentAnswer: "fix: bound the probe pool" });
  });
});

test("pr.merge #1037: a redelivered fix job replays the recorded verified decision instead of re-parking", async () => {
  await withGithub(landRoutes, async () => {
    const { app, stores } = fakeApp();
    await assessHandler()(vars(), app);
    const id = await answered(app, "fix: bound the probe pool");
    const first = (await assessHandler()(resumed(id, "fix: bound the probe pool"), app)) as Record<string, unknown>;
    const rows = stores.merges.length;
    const again = (await assessHandler()(resumed(id, "fix: bound the probe pool"), app)) as Record<string, unknown>;
    assertEquals(again, first);
    assertEquals(stores.merges.length, rows, "no new park/audit row on redelivery");
  });
});

test("pr.merge #1037: a redelivered fix job replays the decision even when a newer CLEAN review of the head landed", async () => {
  await withGithub(landRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    await assessHandler()(vars(), app);
    const id = await answered(app, "fix: bound the probe pool");
    const first = (await assessHandler()(resumed(id, "fix: bound the probe pool"), app)) as Record<string, unknown>;
    const rows = stores.merges.length;
    const clean = makeHandler({
      readReview: async () => ({ body: "## Pull request overview\n\nReviewed 2 files and generated no new comments.", commitId: AHEAD }),
      readHeadSha: async () => AHEAD,
      readThreads: async () => [],
      readComments: async () => [],
    });
    const again = (await clean(resumed(id, "fix: bound the probe pool"), app)) as Record<string, unknown>;
    assertEquals(again, first);
    assertEquals(stores.merges.length, rows);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false, "the human-rejected head must not land");
  });
});

test("pr.merge #1037: a trusted nano-assessment accept comment for this head satisfies the backstop", async () => {
  await withGithub(landRoutes, async () => {
    const { app } = fakeApp();
    const out = (await assessHandler([
      { id: 9, body: "nano-assessment: accept 68de21c", login: "jwulf", association: "MEMBER", createdAt: "" },
    ])(vars(), app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "merged" });
  });
});

test("pr.merge #1052: a carried merge-only head lands and posts the attributed marker once", async () => {
  await withGithub(landRoutes, async () => {
    const { app } = fakeApp();
    const posted: string[] = [];
    const d = new Map([["a.ts", "@@ -1 +1 @@\n+y"]]);
    const out = (await assessHandler([{ id: 9, body: "nano-assessment: accept 1f098ba", login: "alice", association: "MEMBER", createdAt: "" }], {
      reader: () => ({ prSideDiff: async () => d, mergeOnly: async () => true }),
      post: async (_r: string, _n: number, m: string) => void posted.push(m),
    })(vars(), app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "merged" });
    assertEquals(posted.length, 1);
    assertEquals(posted[0].includes("from 1f098ba by @alice"), true);
  });
});

test("pr.merge #1052: a conflict-resolved merge-only head escalates naming the files", async () => {
  await withGithub(landRoutes, async () => {
    const { app } = fakeApp();
    const diffs: Record<string, Map<string, string>> = { "1f098ba": new Map([["a.ts", "+y"]]), [AHEAD]: new Map([["a.ts", "+z"]]) };
    const out = (await assessHandler([{ id: 9, body: "nano-assessment: accept 1f098ba", login: "alice", association: "MEMBER", createdAt: "" }], {
      reader: () => ({ prSideDiff: async (s: string) => diffs[s] ?? null, mergeOnly: async () => true }),
      post: async () => {},
    })(vars(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("conflicts resolved in a.ts"), true);
  });
});

test("pr.merge #1037: a verified acceptance for this head survives a landing retry; a new head does not inherit it", async () => {
  await withGithub(landRoutes, async (calls) => {
    const { app } = fakeApp();
    await app.data.table("merges", "id").insert({
      pr_key: "acme/widgets#40",
      outcome: "assessment-accepted",
      detail: `a human accepted the "Needs a closer look" verdict ${reviewHeadToken(AHEAD)}`,
    });
    await app.data.table("merges", "id").insert({ pr_key: "acme/widgets#40", outcome: "retry", detail: "x" });
    const out = (await assessHandler()(vars(), app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "merged" });
    assertEquals(calls.some((c) => /\/pulls\/\d+\/merge$/.test(c.url) && c.method === "PUT"), true);
  });
  await withGithub(landRoutes, async () => {
    const { app } = fakeApp();
    await app.data.table("merges", "id").insert({
      pr_key: "acme/widgets#40",
      outcome: "assessment-accepted",
      detail: `a human accepted the "Needs a closer look" verdict ${reviewHeadToken("1111111aaaabbbbccccddddeeeeffff00001111")}`,
    });
    const out = (await assessHandler()(vars(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
  });
});

test("pr.merge #1358: a cached STEWARD acceptance is re-validated on retry — without a live grant it does not land (review r4958641250)", async () => {
  await withGithub(landRoutes, async (calls) => {
    const { app } = fakeApp();
    await app.data.table("merges", "id").insert({
      pr_key: "acme/widgets#40",
      outcome: "assessment-accepted",
      method: "steward-assessment",
      detail: `the escalation steward (agent) accepted the "Needs a closer look" verdict ${reviewHeadToken(AHEAD)}`,
    });
    await app.data.table("merges", "id").insert({ pr_key: "acme/widgets#40", outcome: "retry", detail: "x" });
    const out = (await assessHandler()(vars(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(calls.some((c) => /\/pulls\/\d+\/merge$/.test(c.url) && c.method === "PUT"), false);
  });
});

test("pr.merge #1994: an assessor acceptance cached after an unreadable audit read keeps its review binding", async () => {
  await withGithub(landRoutes, async () => {
    const { app, stores } = fakeApp();
    const prKey = "acme/widgets#40";
    app.data.source = () => ({ db: { all: () => [{ head_sha: AHEAD, review_hash: reviewBodyHash(CLOSER_LOOK_BODY) }] } });
    const body = assessorAcceptComment({ prKey, head: AHEAD, reason: "Bounded.", followUpUrl: "https://github.com/acme/widgets/issues/9" });
    const run = (reviewBody: string) =>
      makeHandler({
        readReview: async () => ({ body: reviewBody, commitId: AHEAD }),
        readHeadSha: async () => AHEAD,
        readThreads: async () => [],
        readComments: async () => [{ id: 9, body, login: "op", association: "MEMBER", createdAt: "" }],
      })(vars(), app) as Promise<Record<string, unknown>>;
    // The audit history is unreadable, so the acceptance comes from the assessor's PR comment.
    const table = app.data.table;
    app.data.table = (name: string, key: string) =>
      name === "merges" ? { ...table(name, key), find: () => Promise.reject(new Error("db busy")) } : table(name, key);
    await run(CLOSER_LOOK_BODY);
    app.data.table = table;
    const cached = stores.merges.filter((m) => m.outcome === "assessment-accepted");
    assertEquals(cached.map((m) => m.method), ["closer-look-assessor"]);
    // A landing retry honours it for the same review, never for a newer one on the same head.
    assertEquals((await run(CLOSER_LOOK_BODY.replace("probe exhaustion", "a different concern"))).mergeStatus, "blocked");
    assertEquals((await run(CLOSER_LOOK_BODY)).mergeStatus, "merged");
  });
});

test("pr.merge #1994: an assessor carry the gate already audited is not posted again by the backstop or a gate redelivery", async () => {
  await withGithub(landRoutes, async () => {
    const prKey = "acme/widgets#40";
    const prior = "1f098ba0000000000000000000000000000000aa";
    const comments = [
      { id: 9, body: assessorAcceptComment({ prKey, head: prior, reason: "Bounded.", followUpUrl: "https://github.com/acme/widgets/issues/9" }), login: "op", association: "MEMBER", createdAt: "" },
    ];
    const posted: string[] = [];
    const diff = new Map([["a.ts", "@@ -1 +1 @@\n+y"]]);
    const deps = {
      readReview: async () => ({ body: CLOSER_LOOK_BODY, commitId: AHEAD }),
      readHeadSha: async () => AHEAD,
      readThreads: async () => [],
      readComments: async () => comments,
      carry: {
        reader: () => ({ prSideDiff: async () => diff, mergeOnly: async () => true }),
        post: async (_r: string, _n: number, m: string) => {
          posted.push(m);
          comments.push({ id: 10, body: `${m}\n\n<!-- nano-agent -->`, login: "op", association: "MEMBER", createdAt: "" });
        },
      },
    };
    const { app } = fakeApp();
    app.data.source = () => ({ db: { all: () => [{ head_sha: prior, review_hash: reviewBodyHash(CLOSER_LOOK_BODY) }] } });
    const { makeHandler: makeGate } = await import("../converge-gate/worker.ts");
    const gate = makeGate(deps);
    assertEquals((await gate(vars(), app)).convergeBlocked, false);
    assertEquals((await gate(vars(), app)).convergeBlocked, false);
    assertEquals(((await makeHandler(deps)(vars(), app)) as Record<string, unknown>).mergeStatus, "merged");
    assertEquals(posted.length, 1);
  });
});

// ── Land-time dependency re-check (issue #1134 human review) ──────────────────────────────────────
// A dependency recorded AFTER `deps-cleared` (an overlap edge from a sibling's enrollment, an
// agent-discovered prerequisite) must still hold the PR back at land time, and the check must share
// the dependency lock with the merge decision so no edge slips in between.

test("pr.merge #1134: a recorded dependency that has not merged re-parks the PR (no land)", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/8$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, state: "open" }));
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null;
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      stores.pr_dependencies = [{ pr_key: "acme/widgets#9", depends_on_key: "acme/widgets#8", source: null }];
      const out = (await reviewedHandler(
        { variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any,
        app,
      )) as Record<string, unknown>;
      assertEquals(out, { mergeStatus: "deps-pending" });
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      assertEquals(stores.merges.length, 0);
      assertEquals(stores.pull_requests.find((r) => r.pr_key === "acme/widgets#9")?.status, "waiting_deps");
    },
  );
});

test("pr.merge #1134: merge race — an edge written while the land is in flight waits for the decision", async () => {
  const events: string[] = [];
  let writer: Promise<void> | null = null;
  const { app, stores } = fakeApp();
  await withGithub(
    (url, init) => {
      if (/\/pulls\/9\/merge$/.test(url) && init?.method === "PUT") {
        // A concurrent edge writer (the same lock every dependency writer takes) arrives mid-land.
        writer = withDependencyLock("acme/widgets#9", async () => {
          events.push(`edge-written after ${stores.merges.length} merge row(s)`);
        });
        events.push("merge-put");
        return new Response(JSON.stringify({ merged: true, sha: "abc" }));
      }
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null;
    },
    async () => {
      const out = (await reviewedHandler(
        { variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any,
        app,
      )) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "merged");
      await writer;
      // The edge lands only AFTER the merge decision was recorded — never between check and land.
      assertEquals(events, ["merge-put", "edge-written after 2 merge row(s)"]); // reservation + merged row
    },
  );
});

test("pr.merge #1165: a prior same-head enqueue whose replies cannot be read retries without re-posting", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    let fail = false;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => {
        if (fail) throw new Error("transport down");
        return [mergifyReply("Queue requested")];
      },
      enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
    });
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    fail = true;
    assertEquals(await h(job, app), { mergeStatus: "retry", mergeCooldown: false });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: an enqueue acknowledged only after the confirm bound is reconciled, not re-posted", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    let replies: any[] = [];
    const h = mergifyHandler(() => replies);
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals((await h(job, app)).mergeStatus, "blocked");
    assertEquals(stores.merges.some((r) => r.outcome === "enqueue-posted"), true);
    replies = [mergifyReply("Queue requested")]; // the late acknowledgement
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: an unreadable merge audit history retries without posting an enqueue (fail closed)", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    const table = app.data.table.bind(app.data);
    app.data.table = (name: string, key: string) => {
      const t = table(name, key);
      return name === "merges" ? { ...t, find: () => Promise.reject(new Error("db down")) } : t;
    };
    const out = (await mergifyHandler(() => [mergifyReply("Queue requested")])(
      { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any,
      app,
    )) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 0);
  });
});

test("pr.merge #1165: the enqueue attempt is persisted BEFORE the command is posted (no duplicate on a crash after posting)", async () => {
  const { app, stores } = fakeApp();
  let rowsAtPost: unknown[] | null = null;
  await withGithub(
    (url) => {
      if (/\/issues\/\d+\/comments$/.test(url) && rowsAtPost === null) {
        rowsAtPost = stores.merges.map((r) => r.outcome);
      }
      return mergifyRoutes(url);
    },
    async () => {
      await mergifyHandler(() => [])(
        { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any,
        app,
      );
    },
  );
  assertEquals(rowsAtPost, ["enqueue-posted"]);
  assertEquals(/comment-id=1\b/.test(String(stores.merges[0]?.detail)), true);
});

test("pr.merge #1165: a failed queue-command POST corrects the write-ahead row (never audits a post that did not happen)", async () => {
  const routes = (url: string): Response | null =>
    /\/issues\/\d+\/comments$/.test(url) ? new Response("boom", { status: 500 }) : mergifyRoutes(url);
  await withGithub(routes, async () => {
    const { app, stores } = fakeApp();
    const out = (await mergifyHandler(() => [])(
      { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any,
      app,
    )) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(stores.merges.some((r) => r.outcome === "enqueue-posted"), false);
    assertEquals(stores.merges.some((r) => /^posted /.test(String(r.detail))), false);
    assertEquals(stores.merges.map((r) => r.outcome), ["enqueue-failed", "blocked"]);
  });
});

test("pr.merge #1165: crash redelivery while the prior command's ack is still pending awaits it instead of re-posting", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    // First delivery posts the command, then "dies" before Mergify answers (modelled as no reply).
    await mergifyHandler(() => [])(job, app);
    // Redelivery within the confirm bound: Mergify's ack lands on the 2nd poll.
    let reads = 0;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => (++reads >= 2 ? [mergifyReply("Queue requested")] : []),
      enqueueConfirm: { timeoutMs: 60_000, pollMs: 5 },
    });
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: a redelivery whose prior-reply lookup overruns the window retries without re-posting", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    await mergifyHandler(() => [])(job, app);
    // Only 30ms of the window remains on a FIXED injected clock (no wall-clock skew can push the
    // budget past the window); the lookup hangs forever.
    const postedAt = Date.parse(String(stores.merges.find((r) => r.outcome === "enqueue-posted")?.at));
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: () => new Promise(() => {}),
      enqueueConfirm: { timeoutMs: 60_000, pollMs: 5, now: () => postedAt + 59_970 },
    });
    const out = (await h(job, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 1);
  });
});

test("pr.merge #1165: a replayed await is bounded by what is LEFT of the prior command's confirm window", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    await mergifyHandler(() => [])(job, app);
    // Controlled clock shared by the replay decision and the confirm poll: the prior post is 59s
    // old, so 1s of a 60s window remains; time advances only through the injected sleep.
    const postedAt = Date.parse(String(stores.merges.find((r) => r.outcome === "enqueue-posted")?.at));
    let fake = postedAt + 59_000;
    let slept = 0;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => [],
      enqueueConfirm: {
        timeoutMs: 60_000,
        pollMs: 250,
        now: () => fake,
        sleep: async (ms) => {
          slept += ms;
          fake += ms;
        },
      },
    });
    const out = (await h(job, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    // Replayed (no re-post) and waited only the 1s remainder, never a fresh 60s window.
    assertEquals(slept, 1_000);
  });
});

test("pr.merge #1220: a PR a maintainer already queued (no local audit row) gets no queue command", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    const past = new Date(Date.now() - 60_000).toISOString();
    const h = mergifyHandler(() => [mergifyReply("Entered the queue", past)]);
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    assertEquals(await h(job, app), { mergeStatus: "queued" });
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 0);
  });
});

test("pr.merge #1220: a first attempt whose comment lookup is unreadable retries without posting", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => {
        throw new Error("boom");
      },
      enqueueConfirm: { timeoutMs: 50, pollMs: 5 },
    });
    const out = (await h(job, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 0);
  });
});

// Issue #1239: the enqueue post retries transient failures, reports the reason, and never reposts.
function retryHandler(replies: () => any[]) {
  return makeHandler({
    readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
    readHeadSha: async () => "abcdef1234567",
    readComments: async () => replies(),
    enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
    enqueueRetry: { sleep: async () => {} },
  });
}
const job7 = () => ({ variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } }) as any;
const isPost = (c: GithubCall) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST";

test("pr.merge #1239: a transient post failure is retried and enqueues with exactly one comment", async () => {
  let failed = false;
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST" && !failed) {
      failed = true;
      return new Response("upstream", { status: 502, statusText: "Bad Gateway" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app, stores } = fakeApp();
    let replies: any[] = [];
    const h = retryHandler(() => replies);
    // Mergify acknowledges once the (second) post has landed.
    replies = [mergifyReply("Queue requested")];
    assertEquals(await h(job7(), app), { mergeStatus: "queued" });
    assertEquals(calls.filter(isPost).length, 2);
    assertEquals(stores.merges.some((r) => r.outcome === "enqueue-failed"), false);
  });
});

test("pr.merge #1743: draft re-reads exhausted during an enqueue retry block as a read failure, not retry", async () => {
  let posted = 0;
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      posted++;
      return new Response("upstream", { status: 502, statusText: "Bad Gateway" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app } = fakeApp();
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => [],
      readDraftHold: async () => false,
      readIsDraft: async () => {
        if (posted > 0) throw new Error("HTTP 502 draft read");
        return false;
      },
      draftReadRetry: { sleep: async () => {}, maxAttempts: 2 },
      enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
      enqueueRetry: { sleep: async () => {} },
    });
    const out = (await h(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked", JSON.stringify(out));
    const q = String(out.question);
    assertEquals(q.includes("read failure"), true, q);
    assertEquals(q.includes("HTTP 502 draft read"), true, q);
    assertEquals(q.includes("operator hold:"), false, q);
    assertEquals(out.mergeBlockMethod, "read-failure", "PR #1744 review: not a Mergify/operator block");
    assertEquals(calls.filter(isPost).length, 1);
  });
});

test("pr.merge #1743: a draft re-read stalled past the enqueue post-phase deadline still blocks as a read failure", async () => {
  let posted = 0;
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      posted++;
      return new Response("upstream", { status: 502, statusText: "Bad Gateway" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app } = fakeApp();
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => [],
      readDraftHold: async () => false,
      // After the first post, the draft read never settles: the enclosing deadline must win.
      readIsDraft: async () => (posted > 0 ? new Promise<boolean>(() => {}) : false),
      draftReadRetry: { sleep: async () => {}, maxAttempts: 1, totalBudgetMs: 60_000 },
      holdReadBudgetMs: 60_000,
      enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
      enqueueRetry: { sleep: async () => {} },
    });
    const out = (await h(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked", JSON.stringify(out));
    const q = String(out.question);
    assertEquals(q.includes("read failure"), true, q);
    assertEquals(q.includes("operator hold:"), false, q);
    assertEquals(out.mergeBlockMethod, "read-failure");
    assertEquals(calls.filter(isPost).length, 1);
  });
});

test("pr.merge #1239: a permanent post failure blocks with the reason in the detail and escalation", async () => {
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      return new Response(JSON.stringify({ message: "Unable to create comment because issue is locked." }), { status: 422, statusText: "Unprocessable Entity" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app, stores } = fakeApp();
    const out = (await retryHandler(() => [])(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(/422.*locked/.test(String(out.question)), true);
    assertEquals(calls.filter(isPost).length, 1);
    const failedRow = stores.merges.find((r) => r.outcome === "enqueue-failed");
    assertEquals(/422.*locked/.test(String(failedRow?.detail)), true);
  });
});

test("pr.merge #1239: a timed-out post whose comment landed is not reposted", async () => {
  let comments: any[] = [];
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      // The comment lands, but the response never makes it back.
      comments = [
        { id: 55, body: "@mergifyio queue", login: "op", association: "MEMBER", createdAt: new Date().toISOString() },
        mergifyReply("Queue requested"),
      ];
      throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app } = fakeApp();
    assertEquals(await retryHandler(() => comments)(job7(), app), { mergeStatus: "queued" });
    assertEquals(calls.filter(isPost).length, 1);
  });
});

test("pr.merge #1240: a persisted GitHub retry deadline blocks a later invocation from posting early", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    stores.merges.push({
      id: 1,
      pr_key: "acme/widgets#7",
      outcome: "enqueue-abandoned",
      method: "queue-comment",
      detail: `not retried yet: secondary limit retry-at=${new Date(Date.now() + 120_000).toISOString()} ${reviewHeadToken("abcdef1234567")}`,
      at: new Date().toISOString(),
    });
    const out = (await retryHandler(() => [])(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    // A cooldown-only pass is flagged so the model does not charge it to the merge-retry budget.
    assertEquals(out.mergeCooldown, true);
    assertEquals(calls.filter(isPost).length, 0);
  });
});

test("pr.merge #1240: an elapsed retry deadline lets the enqueue post again", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    stores.merges.push({
      id: 1,
      pr_key: "acme/widgets#7",
      outcome: "enqueue-abandoned",
      method: "queue-comment",
      detail: `not retried yet: secondary limit retry-at=${new Date(Date.now() - 1_000).toISOString()} ${reviewHeadToken("abcdef1234567")}`,
      at: new Date().toISOString(),
    });
    await retryHandler(() => [mergifyReply("Queue requested")])(job7(), app);
    assertEquals(calls.filter(isPost).length, 1);
  });
});

test("pr.merge #1240: the attempt mapping never charges a cooldown-only retry to the merge budget", () => {
  const bpmn = readFileSync(new URL("../../resources/processes/merge-loop.bpmn", import.meta.url), "utf8");
  assertEquals(/mergeStatus = &#34;retry&#34; and mergeCooldown != true then mergeRetryRound \+ 1/.test(bpmn), true);
});

test("pr.merge #1240: a post attempt that GitHub rate-limits is charged to the merge budget (no free cooldown)", async () => {
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "retry-after": "3600" },
      });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app } = fakeApp();
    const out = (await retryHandler(() => [])(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    // An attempt was made: a repeatedly rate-limited post must still exhaust the bounded retry
    // budget and escalate, so only the no-attempt pendingRetryAt gate is a free cooldown.
    assertEquals(out.mergeCooldown, false);
    assertEquals(calls.filter(isPost).length >= 1, true);
  });
});

// Issue #1140: the land-time operator-hold choke point. camunda-schema-bundler#67 was merged after
// its operator (a) re-ran converge with autoMerge=false and (b) converted the PR to draft.
function holdHandler(draftHold: boolean | null) {
  return makeHandler({
    readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
    readHeadSha: async () => "reviewedhead",
    readDraftHold: async () => draftHold,
  });
}
function holdRoutes(draft: boolean) {
  return (url: string): Response | null => {
    if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }));
    if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, state: "open", draft, mergeable_state: "clean" }));
    return null;
  };
}

test("pr.merge #1140: refuses to land when merge intent was withdrawn (merge_requested = 0)", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 0 });
    const out = (await holdHandler(false)({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("autoMerge=false"), true);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
    assertEquals(stores.merges.at(-1)?.method, "operator-hold");
  });
});

test("pr.merge #1140: never lands a draft a person converted to draft (human hold)", async () => {
  for (const hold of [true, null]) {
    await withGithub(holdRoutes(true), async (calls) => {
      const { app } = fakeApp();
      const out = (await holdHandler(hold)({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(String(out.question).includes("gh pr ready"), true);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url) || /graphql/.test(c.url)), false);
    });
  }
});

test("pr.merge #1140: a non-held, merge-requested PR still lands", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    const out = (await holdHandler(false)({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "merged");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), true);
  });
});

// PR #1314 review: an unreadable intent row must fail the job (closed), never read as "no hold".
test("pr.merge #1140: an unreadable merge-intent row fails the job instead of landing", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app } = fakeApp();
    const orig = app.data.table.bind(app.data);
    (app.data as any).table = (name: string, key: string) => {
      const t = orig(name, key);
      return name === "pull_requests" ? { ...t, get: async () => { throw new Error("db down"); } } : t;
    };
    let threw = false;
    try {
      await holdHandler(false)({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), false);
  });
});

// PR #1314 review: an operator hold that lands AFTER the entry snapshot is honoured right before the merge.
test("pr.merge #1140: a hold placed after the entry check is re-checked before the merge side effect", async () => {
  for (const late of ["withdraw", "redraft"] as const) {
    await withGithub(holdRoutes(false), async (calls) => {
      const { app, stores } = fakeApp();
      stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
      const handler = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
        readHeadSha: async () => "reviewedhead",
        readDraftHold: async () => late === "redraft",
        readIsDraft: async () => {
          if (late === "withdraw") stores.pull_requests[0].merge_requested = 0;
          return late === "redraft";
        },
      });
      const out = (await handler({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked", late);
      assertEquals(String(out.question).includes("operator hold"), true, late);
      assertEquals(out.mergeBlockMethod, "operator-hold", `issue #898: a late hold is not a GitHub refusal (${late})`);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), false, late);
    });
  }
});

// PR #1314 review: a STALLED late draft read (the worker holds the dependency lock) is bounded —
// a timeout is unknown, so the hold is retained and nothing lands; the job never hangs.
test("pr.merge #1140: a stalled late draft read times out as a hold and never merges", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    const handler = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
      readHeadSha: async () => "reviewedhead",
      readDraftHold: async () => false,
      readIsDraft: () => new Promise<boolean | null>(() => {}),
      holdReadBudgetMs: 10,
      draftReadRetry: { sleep: async () => {}, baseDelayMs: 0, maxDelayMs: 0, totalBudgetMs: 100 },
    });
    const out = (await handler({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), false);
  });
});

// Issue #1743: an unreadable draft state is transient — retry before escalating, and never call it a hold.
test("pr.merge #1743: a transient draft re-read failure followed by success lands without escalation", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    let reads = 0;
    const handler = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
      readHeadSha: async () => "reviewedhead",
      readDraftHold: async () => false,
      readIsDraft: async () => {
        reads++;
        if (reads === 1) throw new Error("socket hang up");
        return false;
      },
      draftReadRetry: { sleep: async () => {} },
    });
    const out = (await handler({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus === "blocked", false, JSON.stringify(out));
    assertEquals(reads >= 2, true);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), true);
  });
});

test("pr.merge #1743: a persistent draft re-read failure escalates once as a read failure with the cause", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    let reads = 0;
    const handler = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
      readHeadSha: async () => "reviewedhead",
      readDraftHold: async () => false,
      readIsDraft: async () => {
        reads++;
        throw new Error("HTTP 502 bad gateway");
      },
      draftReadRetry: { sleep: async () => {}, maxAttempts: 3 },
    });
    const out = (await handler({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(reads, 3);
    assertEquals(out.mergeBlockMethod, "read-failure", "PR #1744 review");
    const q = String(out.question);
    assertEquals(q.includes("read failure"), true, q);
    assertEquals(q.includes("HTTP 502 bad gateway"), true, q);
    assertEquals(q.includes("operator hold:"), false, q);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), false);
  });
});

test("pr.merge #1743: a real draft hold still escalates immediately without retrying", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    let reads = 0;
    const handler = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
      readHeadSha: async () => "reviewedhead",
      readDraftHold: async () => true,
      readIsDraft: async () => {
        reads++;
        return true;
      },
      draftReadRetry: { sleep: async () => {} },
    });
    const out = (await handler({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(reads, 1);
    assertEquals(String(out.question).includes("operator hold"), true);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), false);
  });
});

// PR #1314 review: the late remote draft re-read must run BEFORE the final head read — a push landing
// DURING that re-read (after the write-ahead row) must be caught, never get a queue command.
test("pr.merge #1140: a push during the late draft re-read before posting retries and never posts", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const { app } = fakeApp();
    let head = "abcdef1234567";
    let reserved = false;
    const table = app.data.table.bind(app.data);
    (app.data as any).table = (name: string, key: string) => {
      const t = table(name, key);
      if (name !== "merges") return t;
      return {
        ...t,
        insert: async (row: any) => {
          if (row.outcome === "enqueue-posted") reserved = true;
          return t.insert(row);
        },
      };
    };
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => head,
      readIsDraft: async () => {
        if (reserved) head = "fffffff0000000"; // push lands mid late-draft-read
        return false;
      },
      readComments: async () => [mergifyReply("Queue requested")],
      enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
    });
    const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
    const out = (await h(job, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
    assertEquals(posts.length, 0, "no queue command for the unreviewed head");
  });
});

test("pr.merge reserves an outstanding ledger entry BEFORE the native merge call (PR #1314 review)", async () => {
  // A crash / failed audit insert after `mergePr` armed auto-merge must still leave an outstanding
  // entry the held-PR withdrawal pass can cancel: the reservation exists while the PUT is in flight.
  const { outstandingQueueEntry } = await import("../../app/mergeAudit.ts");
  const { app, stores } = fakeApp();
  let outstandingDuringPut: unknown = "unset";
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) {
        outstandingDuringPut = outstandingQueueEntry(stores.merges);
        return new Response("Pull Request is not mergeable", { status: 405, statusText: "Method Not Allowed" });
      }
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "dirty" }));
      return null;
    },
    async () => {
      await reviewedHandler({ variables: { prKey: "acme/widgets#12", repo: "acme/widgets", prNumber: 12 } } as any, app);
    },
  );
  assertEquals(outstandingDuringPut !== null && outstandingDuringPut !== "unset", true);
  // A definitive refusal releases the reservation, so nothing stays outstanding.
  assertEquals(outstandingQueueEntry(stores.merges), null);
});

test("pr.merge releases the native reservation on merged even when a merged row already exists (PR #1314 review)", async () => {
  // recordMergedOnce is a no-op when a `merged` row already exists, so it cannot be relied on to
  // clear the newer write-ahead reservation — the worker must release it explicitly.
  const { outstandingQueueEntry } = await import("../../app/mergeAudit.ts");
  const { app, stores } = fakeApp();
  await app.data.table("merges", "id").insert({ pr_key: "acme/widgets#13", outcome: "merged", method: "squash", detail: "earlier", at: "t0" });
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true, sha: "abc" }));
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null;
    },
    async () => {
      await reviewedHandler({ variables: { prKey: "acme/widgets#13", repo: "acme/widgets", prNumber: 13 } } as any, app);
    },
  );
  assertEquals(outstandingQueueEntry(stores.merges), null);
});

test("pr.merge re-checks merge intent AFTER the reservation write, before the native call (PR #1314 review)", async () => {
  const { outstandingQueueEntry } = await import("../../app/mergeAudit.ts");
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    const table = app.data.table.bind(app.data);
    (app.data as any).table = (name: string, key: string) => {
      const t = table(name, key);
      if (name !== "merges") return t;
      return {
        ...t,
        insert: async (row: any) => {
          // The operator withdraws intent while the write-ahead reservation insert is pending.
          if (row.outcome === "enqueue-posted") stores.pull_requests[0].merge_requested = 0;
          return t.insert(row);
        },
      };
    };
    const out = (await holdHandler(false)({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("autoMerge=false"), true);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false, "no native merge after a late withdrawal");
    assertEquals(outstandingQueueEntry(stores.merges), null, "the unused reservation is released");
  });
});

test("pr.merge keeps the native reservation outstanding on an UNCERTAIN block (5xx) (PR #1314 review)", async () => {
  const { outstandingQueueEntry } = await import("../../app/mergeAudit.ts");
  const { app, stores } = fakeApp();
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response("upstream timeout", { status: 502, statusText: "Bad Gateway" });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null;
    },
    async () => {
      const out = (await reviewedHandler({ variables: { prKey: "acme/widgets#14", repo: "acme/widgets", prNumber: 14 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(out.mergeBlockMethod, "uncertain-outcome", "a 5xx is not a GitHub refusal (PR #1737 review)");
    },
  );
  // GitHub may have armed auto-merge before the 5xx: the withdrawal pass must still see the entry.
  assertEquals(outstandingQueueEntry(stores.merges) !== null, true);
  // ...and the lease must NOT reclaim a kept (possibly-armed) reservation after its TTL.
  const { NATIVE_RESERVATION_TTL_MS } = await import("../../app/mergeAudit.ts");
  assertEquals(outstandingQueueEntry(stores.merges, Date.now() + 10 * NATIVE_RESERVATION_TTL_MS) !== null, true);
});

test("pr.merge keeps the native reservation outstanding when the merge call THROWS (PR #1314 review)", async () => {
  const { outstandingQueueEntry, NATIVE_RESERVATION_TTL_MS } = await import("../../app/mergeAudit.ts");
  const { app, stores } = fakeApp();
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) throw new Error("ECONNRESET after accept");
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null;
    },
    async () => {
      try {
        await reviewedHandler({ variables: { prKey: "acme/widgets#15", repo: "acme/widgets", prNumber: 15 } } as any, app);
      } catch {
        // a propagated throw is fine; the reservation outcome is what matters
      }
    },
  );
  assertEquals(outstandingQueueEntry(stores.merges, Date.now() + 10 * NATIVE_RESERVATION_TTL_MS) !== null, true);
});

// PR #1314 review (human): a reservation must always be released — a hold that lands while the
// write-ahead reservation insert is pending refuses the merge AND releases the reservation.
test("pr.merge #1140: a refusal after the write-ahead reservation releases the reservation", async () => {
  await withGithub(holdRoutes(false), async (calls) => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#9", repo: "acme/widgets", number: 9, merge_requested: 1 });
    const table = app.data.table.bind(app.data);
    (app.data as any).table = (name: string, key: string) => {
      const t = table(name, key);
      if (name !== "merges") return t;
      return {
        ...t,
        insert: async (r: Record<string, unknown>) => {
          const id = await t.insert(r);
          if (r.outcome === "enqueue-posted") stores.pull_requests[0].merge_requested = 0; // withdrawal lands mid-insert
          return id;
        },
      };
    };
    const handler = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
      readHeadSha: async () => "reviewedhead",
      readDraftHold: async () => false,
      readIsDraft: async () => false,
    });
    const out = (await handler({ variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(calls.some((c) => /\/merge$/.test(c.url) && c.method === "PUT"), false);
    assertEquals(stores.merges.some((r) => r.outcome === "enqueue-posted"), false);
    assertEquals(stores.merges.some((r) => r.outcome === "enqueue-abandoned" && String(r.detail).startsWith("native merge attempt released")), true);
  });
});

// Issue #901 (PR #1396 review): the CI-refusal classification for a land-time `blocked`.
const refusingRoutes = (url: string): Response | null => {
  if (/\/pulls\/\d+\/merge$/.test(url)) return new Response("Required status check failing", { status: 405 });
  if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "blocked" }));
  return null;
};
const redState = (head: string) =>
  ({ failingChecks: 2, failingCheckNames: ["rustfmt", "lint"], headRefOid: head }) as any;
function refusalHandler(readPrState: () => Promise<any>) {
  return makeHandler({
    readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
    readHeadSha: async () => "reviewedhead",
    readPrState,
  });
}
const job901 = { variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any;

test("#901: a refused merge re-reads checks AFTER the refusal and reports the attempted head's failures", async () => {
  await withGithub(refusingRoutes, async () => {
    const { app } = fakeApp();
    let reads = 0;
    const out = (await refusalHandler(async () => (reads++, redState("reviewedhead")))(job901, app)) as Record<string, unknown>;
    assertEquals(reads, 1);
    assertEquals(out.blockedByChecks, true);
    assertEquals(out.attemptFailingChecks, 2);
    assertEquals(out.attemptFailingChecksList, "rustfmt\nlint");
  });
});

test("#2055: a refused merge whose head has only a check awaiting its re-run retries instead of escalating", async () => {
  await withGithub(refusingRoutes, async () => {
    const attempt = async (state: Record<string, unknown>) => {
      const { app } = fakeApp();
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
        readHeadSha: async () => "reviewedhead",
        readPrState: async () => ({ checkGateConclusions: {}, headRefOid: "reviewedhead", ...state }) as any,
      });
      const job = { variables: { prKey: "acme/widgets#9", repo: "acme/widgets", prNumber: 9 } } as any;
      return ((await h(job, app)) as Record<string, unknown>).mergeStatus;
    };
    assertEquals(await attempt({ failingChecks: 0, failingCheckNames: [], awaitingRerunCheckNames: ["build"] }), "retry");
    assertEquals(await attempt({ failingChecks: 1, failingCheckNames: ["lint"], awaitingRerunCheckNames: ["build"] }), "blocked");
    assertEquals(await attempt({ failingChecks: 0, failingCheckNames: [], awaitingRerunCheckNames: [] }), "blocked");
  });
});

test("#901: a timed-out post-refusal check read is CANCELLED, not left running past the lock", async () => {
  await withGithub(refusingRoutes, async () => {
    const { app } = fakeApp();
    let aborted = false;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
      readHeadSha: async () => "reviewedhead",
      holdReadBudgetMs: 20,
      readPrState: () =>
        new Promise<any>((_, reject) => {
          const signal = githubCancelSignal();
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    });
    const out = (await h(job901, app)) as Record<string, unknown>;
    assertEquals(out.blockedByChecks, false);
    assertEquals(aborted, true);
  });
});

test("#901: a post-refusal check read of a DIFFERENT head is not trusted", async () => {
  await withGithub(refusingRoutes, async () => {
    const { app } = fakeApp();
    const out = (await refusalHandler(async () => redState("otherhead"))(job901, app)) as Record<string, unknown>;
    assertEquals(out.blockedByChecks, false);
  });
});

test("#901: an unreadable post-refusal check read keeps the escalation", async () => {
  await withGithub(refusingRoutes, async () => {
    const { app } = fakeApp();
    const out = (await refusalHandler(async () => {
      throw new Error("boom");
    })(job901, app)) as Record<string, unknown>;
    assertEquals(out.blockedByChecks, false);
  });
});

test("#901: a manual-UI protocol block is never a CI refusal, even with a red check, and carries an explicit false", async () => {
  await withGithub(
    (url) => {
      if (/\/contents\/AGENTS\.md$/.test(url))
        return new Response('# r\n\n```merge-protocol\n{ "land": { "method": "ui" } }\n```\n');
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" }));
      return null;
    },
    async () => {
      const { app } = fakeApp();
      let reads = 0;
      const out = (await refusalHandler(async () => (reads++, redState("reviewedhead")))(job901, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(out.blockedByChecks, false);
      assertEquals(out.mergeBlockMethod, "manual-ui", "issue #898: a UI-protocol block is not a GitHub refusal");
      assertEquals(reads, 0);
    },
  );
});

// Issue #1246: every GitHub/Mergify call inside the land-time dependency lock carries a transport
// deadline, so a hung call can never hold the lock (overlap enrollment waits on it while holding the
// repo-wide overlap lock). An expired merge is UNCERTAIN: its write-ahead reservation stays outstanding.
test("pr.merge #1246: a hung native merge PUT is aborted at the lock-section deadline and its reservation kept", async () => {
  let aborted = false;
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" })) : null),
    async () => {
      const routed = globalThis.fetch;
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
        if (/\/pulls\/\d+\/merge$/.test(String(input))) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          });
        }
        return routed(input, init);
      }) as typeof fetch;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
        readHeadSha: async () => "reviewedhead",
        lockIoBudgetMs: 50,
      });
      const { app, stores } = fakeApp();
      const out = (await h({ variables: { prKey: "acme/widgets#46", repo: "acme/widgets", prNumber: 46 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(aborted, true);
      const reservation = stores.merges.find((r) => r.outcome === "enqueue-posted");
      assertEquals(String(reservation?.detail ?? "").startsWith("native merge kept"), true);
      // The lock is free again: a peer acquires it immediately.
      assertEquals(await withDependencyLock("acme/widgets#46", async () => "free"), "free");
    },
  );
});

test("#901: an UNCERTAIN merge failure (5xx) on a red head never routes to fix-ci", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response("upstream error", { status: 502 });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "blocked" }));
      return null;
    },
    async () => {
      const { app } = fakeApp();
      let reads = 0;
      const out = (await refusalHandler(async () => (reads++, redState("reviewedhead")))(job901, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(out.blockedByChecks, false);
      assertEquals(reads, 0);
      assertEquals(out.mergeBlockMethod, "uncertain-outcome");
    },
  );
});
test("#901: a known non-CI refusal (merge conflict) on a red head never routes to fix-ci (PR #1396 review)", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response("Pull Request is not mergeable: merge conflict", { status: 405 });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "dirty" }));
      return null;
    },
    async () => {
      const { app } = fakeApp();
      let reads = 0;
      const out = (await refusalHandler(async () => (reads++, redState("reviewedhead")))(job901, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(out.blockedByChecks, false);
      assertEquals(reads, 0);
    },
  );
});
test("pr.merge #2051: an opted-in repo lands only a head whose own post-ready CI is green", async () => {
  const skipped = { failingChecks: 0, failingCheckNames: [], totalChecks: 1, presentCheckNames: ["build"], pendingCheckNames: [], checkGateConclusions: { build: ["SKIPPED"] }, checkGateApps: { build: [undefined] } };
  const none = { failingChecks: 0, failingCheckNames: [], totalChecks: 0, presentCheckNames: [], pendingCheckNames: [], checkGateConclusions: {}, checkGateApps: {} };
  const base = { merged: false, state: "open", mergeStateStatus: "CLEAN", isDraft: false, headRefOid: "reviewedhead", unresolvedThreads: 0, mergeQueueEntry: null, ...skipped };
  // The reviewed head's only run is from the draft era, versus one started after the ready transition.
  const draftEra = { ...base, postReadyChecks: { ...none, awaitedGates: [{ name: "build" }], headRunNames: ["build"] } };
  const postReady = { ...base, postReadyChecks: { ...skipped, awaitedGates: [], headRunNames: ["build"] } };
  const run = async (state: unknown, optedIn: boolean, method: "squash" | "mergify-queue") => {
    let reads = 0;
    let landed = false;
    let out: Record<string, unknown> = {};
    await withGithub(
      (url, init) => {
        const write = (init?.method ?? "GET").toUpperCase() !== "GET";
        if (write && (/\/merge$/.test(url) || /\/comments$/.test(url))) {
          landed = true;
          return new Response(JSON.stringify({ merged: true, sha: "m", id: 1, created_at: "2026-01-01T00:00:00Z" }));
        }
        if (/\/comments\b/.test(url)) return new Response("[]");
        return /\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" })) : null;
      },
      async () => {
        const h = makeHandler({
          readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
          readHeadSha: async () => "reviewedhead",
          readPrState: async () => (reads++, state as any),
          enqueueConfirm: { timeoutMs: 1, pollMs: 1, sleep: async () => {} },
          enqueueRetry: { maxAttempts: 1, sleep: async () => {} },
          loadProtocol: async () => ({
            ...DEFAULT_MERGE_PROTOCOL,
            requiredChecks: [{ name: "build", acceptedConclusions: ["success", "skipped"] }],
            land: method === "squash" ? DEFAULT_MERGE_PROTOCOL.land : { method, comment: "@mergifyio queue" },
            ...(optedIn ? { draftUntilConverged: true } : {}),
          }),
        });
        out = (await h({ variables: { prKey: "acme/widgets#51", repo: "acme/widgets", prNumber: 51 } } as any, fakeApp().app)) as Record<string, unknown>;
      },
    );
    return { reads, landed, status: out.mergeStatus, cooldown: out.mergeCooldown };
  };
  for (const method of ["squash", "mergify-queue"] as const) {
    for (const state of [draftEra, base, { ...postReady, headRefOid: "otherhead" }, null]) {
      assertEquals(await run(state, true, method), { reads: 1, landed: false, status: "retry", cooldown: false });
    }
    assertEquals((await run(postReady, true, method)).landed, true);
    assertEquals((await run(draftEra, false, method)).landed, true);
  }
  assertEquals((await run(draftEra, false, "squash")).reads, 0, "no extra read without the key");
});

test("pr.merge #1246: a hung merge-protocol read inside the lock retries instead of holding the lock", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" })) : null),
    async (calls) => {
      let seen: AbortSignal | undefined;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
        readHeadSha: async () => "reviewedhead",
        lockIoBudgetMs: 50,
        loadProtocol: (_repo, _token, signal) => {
          seen = signal;
          return new Promise(() => {});
        },
      });
      const { app } = fakeApp();
      const out = (await h({ variables: { prKey: "acme/widgets#47", repo: "acme/widgets", prNumber: 47 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "retry");
      // The overrun read is CANCELLED, not left running behind the retry (closer-look review).
      assertEquals(seen?.aborted, true);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      assertEquals(await withDependencyLock("acme/widgets#47", async () => "free"), "free");
    },
  );
});

test("pr.merge #1246: an UNREADABLE merge protocol (failed transport, cold cache) retries instead of a native merge", async () => {
  await withGithub(
    (url) => {
      if (/\/contents\//.test(url)) return new Response("boom", { status: 500 });
      return /\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" })) : null;
    },
    async (calls) => {
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
        readHeadSha: async () => "reviewedhead",
        lockIoBudgetMs: 2000,
      });
      const { app } = fakeApp();
      const out = (await h({ variables: { prKey: "unreadable/protocol#48", repo: "unreadable/protocol", prNumber: 48 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "retry");
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
    },
  );
});

test("phaseCappedTimeoutMs caps the transport timeout to the remaining phase budget (issue #1246)", () => {
  assertEquals(phaseCappedTimeoutMs(5000, 120), 120);
  assertEquals(phaseCappedTimeoutMs(5000, 9000), 5000);
  assertEquals(phaseCappedTimeoutMs(5000, 0), 1);
  assertEquals(phaseCappedTimeoutMs(5000, -50), 1);
  assertEquals(phaseCappedTimeoutMs(5000, Number.NaN), 1);
});

// Issue #1430: the remaining in-lock reads (Mergify comment lookup, live draft re-check) are bounded by
// the lock I/O budget AND cancelled on expiry, so the lock is released within budget plus a margin.
test("pr.merge #1430: a hung Mergify comment lookup is cancelled and the lock released within the lock budget", async () => {
  await withGithub(mergifyRoutes, async (calls) => {
    const signals: AbortSignal[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: (_r, _n, signal) => {
        if (signal) signals.push(signal);
        return new Promise(() => {});
      },
      lockIoBudgetMs: 50,
      // A confirm bound far above the lock budget: the lookup must still honour the lock budget.
      enqueueConfirm: { timeoutMs: 10_000, pollMs: 5 },
    });
    const { app } = fakeApp();
    const started = Date.now();
    const out = (await h({ variables: { prKey: "acme/widgets#61", repo: "acme/widgets", prNumber: 61 } } as any, app)) as Record<string, unknown>;
    assertEquals(Date.now() - started < 50 + 2_000, true);
    assertEquals(out.mergeStatus === "queued", false);
    assertEquals(signals.length > 0 && signals.every((s) => s.aborted), true);
    // An unreadable lookup never posts a queue command (fail closed).
    assertEquals(calls.some((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST"), false);
    assertEquals(await withDependencyLock("acme/widgets#61", async () => "free"), "free");
  });
});

test("pr.merge #1430: a hung live draft re-check before landing is cancelled and holds the merge", async () => {
  await withGithub(
    (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean" })) : null),
    async (calls) => {
      let seen: AbortSignal | undefined;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "reviewedhead" }),
        readHeadSha: async () => "reviewedhead",
        readIsDraft: (_r, _n, signal) => {
          seen = signal;
          return new Promise(() => {});
        },
        holdReadBudgetMs: 50,
        lockIoBudgetMs: 50,
      });
      const { app } = fakeApp();
      const out = (await h({ variables: { prKey: "acme/widgets#62", repo: "acme/widgets", prNumber: 62 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, "blocked");
      assertEquals(seen?.aborted, true);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      assertEquals(await withDependencyLock("acme/widgets#62", async () => "free"), "free");
    },
  );
});

// ── Clean-rebase review carry (issue #1497) ──────────────────────────────────
// A rebase that applied every hunk unchanged keeps the converged review verdict (no new review
// round); a rebase that hand-resolved conflicts runs a review round scoped to the changed files.
const OLD_HEAD = "aaaaaaa111111111111111111111111111111111";
const NEW_HEAD = "bbbbbbb222222222222222222222222222222222";

const NO_OPEN_THREADS = {
  data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } },
};

function carryReader(newDiff: Map<string, string | null>, posts: string[]) {
  return {
    reader: () => ({
      prSideDiff: async (sha: string) => (sha === OLD_HEAD ? new Map([["a.ts", "@@ -1 +1 @@\n-x\n+y"]]) : newDiff),
      mergeOnly: async () => null, // a rebase: the new head is not a descendant of the reviewed head
    }),
    post: async (_r: string, _n: number, body: string) => {
      posts.push(body);
    },
  };
}

test("pr.merge #1497: a CLEAN rebase carries the converged review and lands with no review round", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }), { status: 200 });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean", head: { sha: NEW_HEAD } }));
      if (/\/graphql$/.test(url)) return new Response(JSON.stringify(NO_OPEN_THREADS));
      return backstopRoutes(url);
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const posts: string[] = [];
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
        readHeadSha: async () => NEW_HEAD,
        carry: carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+y"]]), posts),
      });
      const out = (await h({ variables: { prKey: "acme/widgets#31", repo: "acme/widgets", prNumber: 31 } } as any, app)) as Record<
        string,
        unknown
      >;
      assertEquals(out.mergeStatus, "merged");
      assertEquals(stores.merges.some((r) => r.outcome === "review-pending"), false);
      const carried = stores.merges.filter((r) => r.outcome === "review-carried");
      assertEquals(carried.length, 1);
      assertEquals(carried[0].method, "rebase-review-carry");
      assertEquals(posts.length, 1);
      assertEquals(posts[0].startsWith("nano-review: carried bbbbbbb from aaaaaaa"), true);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), true);
      // PR #1502 review: the carry's state read PROBES review threads, so protocol-aware readiness can
      // classify a `BLOCKED` state (e.g. Mergify pre-enqueue) instead of reading `unresolvedThreads: -1`.
      assertEquals(calls.some((c) => /\/graphql$/.test(c.url)), true);
    },
  );
});

test("pr.merge #1502 review: a clean rebase does NOT carry when required CI is not verified green on THAT head", async () => {
  // `merge-ready` carries no SHA: the live state below reports a DIFFERENT head (or a non-clean one),
  // so readiness is not pinned to the carried head and the review path applies (fail closed).
  for (const pr of [
    { merged: false, mergeable_state: "clean", head: { sha: OLD_HEAD } },
    { merged: false, mergeable_state: "blocked", head: { sha: NEW_HEAD } },
  ]) {
    await withGithub(
      (url) => (/\/pulls\/\d+$/.test(url) ? new Response(JSON.stringify(pr)) : backstopRoutes(url)),
      async (calls) => {
        const { app, stores } = fakeApp();
        const posts: string[] = [];
        const h = makeHandler({
          readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
          readHeadSha: async () => NEW_HEAD,
          carry: carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+y"]]), posts),
        });
        const out = (await h({ variables: { prKey: "acme/widgets#35", repo: "acme/widgets", prNumber: 35 } } as any, app)) as Record<string, unknown>;
        assertEquals(out, { mergeStatus: "review-pending", reviewHead: NEW_HEAD });
        assertEquals(stores.merges.some((r) => r.outcome === "review-carried"), false);
        assertEquals(posts.length, 0);
        assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      },
    );
  }
});

test("pr.merge #1497: a hand-resolved rebase runs a review round scoped to the conflict files", async () => {
  await withGithub(backstopRoutes, async (calls) => {
    const { app, stores } = fakeApp();
    const posts: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
      readHeadSha: async () => NEW_HEAD,
      carry: carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+z"]]), posts),
    });
    const vars = { variables: { prKey: "acme/widgets#32", repo: "acme/widgets", prNumber: 32 } } as any;
    const out = (await h(vars, app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "review-pending", reviewHead: NEW_HEAD });
    const scoped = stores.merges.filter((r) => r.outcome === "review-scoped");
    assertEquals(scoped.length, 1);
    assertEquals(String(scoped[0].detail).includes("a.ts"), true);
    assertEquals(posts.length, 1);
    assertEquals(posts[0].includes("in: a.ts"), true);
    // A re-poll of the same head does not re-record or re-post the scoping.
    await h(vars, app);
    assertEquals(stores.merges.filter((r) => r.outcome === "review-scoped").length, 1);
    assertEquals(posts.length, 1);
    assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
  });
});

test("pr.merge #1502 closer-look: a failed carry post writes no audit row and is retried on the next poll", async () => {
  await withGithub(backstopRoutes, async () => {
    const { app, stores } = fakeApp();
    const posts: string[] = [];
    const base = carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+z"]]), posts);
    let attempts = 0;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
      readHeadSha: async () => NEW_HEAD,
      carry: {
        reader: base.reader,
        post: async (r: string, n: number, body: string) => {
          attempts += 1;
          if (attempts === 1) throw new Error("github 502");
          await base.post(r, n, body);
        },
      },
    });
    const vars = { variables: { prKey: "acme/widgets#36", repo: "acme/widgets", prNumber: 36 } } as any;
    // The post failure must not throw out of the merge pass.
    const out = (await h(vars, app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "review-pending", reviewHead: NEW_HEAD });
    assertEquals(stores.merges.filter((r) => r.outcome === "review-scoped").length, 0);
    assertEquals(posts.length, 0);
    // Re-poll the same head: the comment is posted exactly once and the audit row written once.
    await h(vars, app);
    assertEquals(posts.length, 1);
    assertEquals(stores.merges.filter((r) => r.outcome === "review-scoped").length, 1);
  });
});

test("pr.merge #1502 closer-look: the PRODUCTION rebase-carry poster rejects on a 500 comment POST — no audit row, retried next poll", async () => {
  let fail = true;
  let commentPosts = 0;
  await withGithub(
    (url, init) => {
      if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
        commentPosts += 1;
        return fail ? new Response("boom", { status: 500 }) : new Response(JSON.stringify({ id: 7 }), { status: 201 });
      }
      return backstopRoutes(url, init);
    },
    async () => {
      const { app, stores } = fakeApp();
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
        readHeadSha: async () => NEW_HEAD,
        carry: { ...carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+z"]]), []), post: productionCarry.post, postStrict: productionCarry.postStrict },
      });
      const vars = { variables: { prKey: "acme/widgets#37", repo: "acme/widgets", prNumber: 37 } } as any;
      await h(vars, app);
      const carryRows = () => stores.merges.filter((r) => r.outcome === "review-scoped" || r.outcome === "review-carried").length;
      assertEquals(carryRows(), 0);
      const firstPosts = commentPosts;
      assertEquals(firstPosts > 0, true);
      fail = false;
      await h(vars, app);
      assertEquals(commentPosts > firstPosts, true);
      assertEquals(carryRows(), 1);
    },
  );
});

test("pr.merge #1502 review: a CLEAN carry whose timeline post fails does NOT land — it takes the bounded merge-retry route (no review round), then lands", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }), { status: 200 });
      if (/\/pulls\/\d+$/.test(url)) return new Response(JSON.stringify({ merged: false, draft: false, mergeable_state: "clean", head: { sha: NEW_HEAD } }));
      if (/\/graphql$/.test(url)) return new Response(JSON.stringify(NO_OPEN_THREADS));
      return backstopRoutes(url);
    },
    async (calls) => {
      const { app, stores } = fakeApp();
      const posts: string[] = [];
      const base = carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+y"]]), posts);
      let fail = true;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
        readHeadSha: async () => NEW_HEAD,
        carry: {
          reader: base.reader,
          post: async (r: string, n: number, body: string) => {
            if (fail) throw new Error("github 500");
            await base.post(r, n, body);
          },
        },
      });
      const vars = { variables: { prKey: "acme/widgets#38", repo: "acme/widgets", prNumber: 38 } } as any;
      const first = (await h(vars, app)) as Record<string, unknown>;
      assertEquals(first, { mergeStatus: "retry", mergeCooldown: false });
      assertEquals(stores.merges.some((r) => r.outcome === "review-pending"), false);
      assertEquals(calls.some((c) => /\/merge$/.test(c.url)), false);
      assertEquals(stores.merges.some((r) => r.outcome === "review-carried"), false);
      fail = false;
      const second = (await h(vars, app)) as Record<string, unknown>;
      assertEquals(second.mergeStatus, "merged");
      assertEquals(posts.length, 1);
      assertEquals(stores.merges.filter((r) => r.outcome === "review-carried").length, 1);
    },
  );
});

test("pr.merge #1502 review: a retry RECONCILES a carry comment a crashed attempt already posted — no duplicate post", async () => {
  await withGithub(backstopRoutes, async () => {
    const { app, stores } = fakeApp();
    const posts: string[] = [];
    const base = carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+z"]]), posts);
    const already = `nano-review: scoped bbbbbbb from aaaaaaa (rebase resolved conflicts by hand)\n\nearlier body`;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
      readHeadSha: async () => NEW_HEAD,
      carry: { ...base, listComments: async () => [already] },
    });
    const out = (await h({ variables: { prKey: "acme/widgets#39", repo: "acme/widgets", prNumber: 39 } } as any, app)) as Record<string, unknown>;
    assertEquals(out, { mergeStatus: "review-pending", reviewHead: NEW_HEAD });
    assertEquals(posts.length, 0);
    assertEquals(stores.merges.filter((r) => r.outcome === "review-scoped").length, 1);
  });
});

test("pr.merge #1502 review: an UNREADABLE comment list records nothing and posts nothing (fail closed, retried)", async () => {
  await withGithub(backstopRoutes, async () => {
    const { app, stores } = fakeApp();
    const posts: string[] = [];
    const base = carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+z"]]), posts);
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: OLD_HEAD }),
      readHeadSha: async () => NEW_HEAD,
      carry: { ...base, listComments: async () => null },
    });
    await h({ variables: { prKey: "acme/widgets#40", repo: "acme/widgets", prNumber: 40 } } as any, app);
    assertEquals(posts.length, 0);
    assertEquals(stores.merges.some((r) => r.outcome === "review-scoped"), false);
  });
});

test("pr.merge #1497: a clean rebase of a review WITH open findings does not carry", async () => {
  await withGithub(backstopRoutes, async () => {
    const { app, stores } = fakeApp();
    const posts: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "### 🟡 Changes recommended", commitId: OLD_HEAD }),
      readHeadSha: async () => NEW_HEAD,
      carry: carryReader(new Map([["a.ts", "@@ -1 +1 @@\n-x\n+y"]]), posts),
    });
    const out = (await h({ variables: { prKey: "acme/widgets#33", repo: "acme/widgets", prNumber: 33 } } as any, app)) as Record<
      string,
      unknown
    >;
    assertEquals(out.mergeStatus, "review-pending");
    assertEquals(stores.merges.some((r) => r.outcome === "review-carried"), false);
    assertEquals(posts.length, 0);
  });
});

// Assembled at runtime so the source carries no token-shaped literal.
const FAKE_TOKEN = ["ghp", "_", "a".repeat(36)].join("");

test("readBackstopWithRetry #1505: a transient failure is retried with backoff and its real cause is logged", async () => {
  const logs: string[] = [];
  const sleeps: number[] = [];
  let n = 0;
  const out = await readBackstopWithRetry(
    "head read",
    async () => {
      n++;
      if (n === 1) throw new Error(`gh exited 1: token ${FAKE_TOKEN} rejected`);
      if (n === 2) return "  ";
      return "h1";
    },
    (v) => typeof v === "string" && v.trim() !== "",
    (m) => logs.push(m),
    { maxAttempts: 3, baseDelayMs: 10, sleep: async (ms) => { sleeps.push(ms); } },
  );
  assertEquals(out, "h1");
  assertEquals(sleeps, [10, 20]);
  assertEquals(logs.length, 2);
  assertEquals(logs[0].includes("gh exited 1"), true);
  assertEquals(logs[0].includes(FAKE_TOKEN), false);
  assertEquals(logs[1].includes("empty value"), true);
});

test("readBackstopWithRetry #1505: a persistent failure resolves null after maxAttempts, each logged; a hung read times out", async () => {
  const logs: string[] = [];
  const out = await readBackstopWithRetry("review read", () => new Promise<null>(() => {}), (v) => v != null, (m) => logs.push(m), {
    maxAttempts: 2,
    attemptBudgetMs: 5,
    sleep: async () => {},
  });
  assertEquals(out, null);
  assertEquals(logs.length, 2);
  assertEquals(logs.every((l) => l.includes("timed out")), true);
});

test("pr.merge #1505: a backstop read that fails once then recovers does NOT escalate", async () => {
  await withGithub(
    (url) => {
      if (/\/pulls\/\d+\/merge$/.test(url)) return new Response(JSON.stringify({ merged: true }), { status: 200 });
      return backstopRoutes(url);
    },
    async () => {
      const { app, stores } = fakeApp();
      let n = 0;
      const backstop = makeHandler({
        readReview: async () => {
          if (n++ === 0) throw new Error("timeout");
          return { body: "lgtm", commitId: "h9" };
        },
        readHeadSha: async () => "h9",
        backstopRetry: { sleep: async () => {} },
      } as any);
      const out = (await backstop({ variables: { prKey: "acme/widgets#28", repo: "acme/widgets", prNumber: 28 } } as any, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus === "blocked" && String(out.question).includes("could not be read"), false);
      assertEquals(stores.merges.some((m) => m.method === "review-backstop" && m.outcome === "blocked"), false);
    },
  );
});

// Issue #899: a dead-end base is retargeted onto the default branch instead of escalating.
const DEAD_END_CUT = "c".repeat(40);
const DEAD_END_INTENT_DETAIL = JSON.stringify({ oldBase: "feat/x", cutoff: DEAD_END_CUT, bound: true });
type Landed = "landed" | "landed-elsewhere" | "open" | "unknown";
function deadEndHandler(
  opts: { landed: Landed; compare: string | null; headCompare?: string | null; retargetFails?: boolean; base?: string; head?: () => string },
  retargets: string[],
) {
  const base = opts.base ?? "feat/x";
  const head = opts.head ?? (() => "abcdef1234567");
  return makeHandler({
    readReview: async () => ({ body: "lgtm", commitId: head() }),
    readHeadSha: async () => head(),
    checkBase: async () => ({ deadEnd: base !== "main" && (opts.landed === "landed" || opts.landed === "landed-elsewhere"), base, defaultBranch: "main", landed: base === "main" ? "unknown" : opts.landed, prs: [{ number: 99, base: opts.landed === "landed-elsewhere" ? "feat/a" : "main", merged: true, open: false }] }),
    childBaseRewritten: async () => false,
    landingCommits: async () => [DEAD_END_CUT],
    deadEnd: {
      retarget: async (_r, _n, b) => {
        if (opts.retargetFails) throw new Error("HTTP 422");
        retargets.push(b);
        return "updated";
      },
      compare: async (_r, b) => {
        const s = b === "main" ? opts.compare : opts.headCompare === undefined ? "ahead" : opts.headCompare;
        return s === null ? null : { status: s, mergeBase: DEAD_END_CUT };
      },
    },
  });
}
const DEAD_END_JOB = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
// The operator's verified reply to a dead-end escalation: the exact `wait-merge-answer` completion rides
// the resumed token (review r4998027594) — a new job key alone is never an answer.
// The parked task's question rides the token too: the reply must answer THIS recovery's escalation.
const UNBOUND_QUESTION =
  "Dead-end base: a recovery for this PR from 'feat/x' was recorded by an older merge loop without proof of its replay boundary, " +
  "so it will not be resumed automatically. Make sure PR #7 contains only its own commits on top of its current base, then reply with a line that is exactly " +
  "'checked <sha>' naming the head SHA you checked: any other reply, or one that does not name the PR's current head, is not taken as an acknowledgment.";
// The merge loop's `merge-esc-attempt` prefixes the worker's question before parking `wait-merge-answer`
// (merge-loop.bpmn), so the operator's reply carries the PREFIXED text back (review r4998461622).
const MERGE_ESC_PREFIX = "This PR cannot be merged and needs a human decision. ";
test("pr.merge #1777: the merge-loop escalation prefix the worker strips is the one the BPMN adds", () => {
  const bpmn = readFileSync(new URL("../../resources/processes/merge-loop.bpmn", import.meta.url), "utf8");
  assertEquals(bpmn.includes(`&#34;${MERGE_ESC_PREFIX}&#34;`), true);
  assertEquals(MERGE_ESCALATION_PREFIX, MERGE_ESC_PREFIX);
});
const deadEndReply = (
  jobKey: string,
  completedCompletionId: number,
  question: string = MERGE_ESC_PREFIX + UNBOUND_QUESTION,
  completedUserTaskKey: string = ANSWERED_TASK_KEY,
) => ({ ...DEAD_END_JOB, jobKey, processInstanceKey: PIK, variables: { ...DEAD_END_JOB.variables, completedCompletionId, question, completedUserTaskKey } }) as any;

test("pr.merge #899: a base landed via merge commit is retargeted and re-armed without a replay", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "landed", compare: "behind" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "dead-end-base");
    assertEquals(out.deadEndRebase, false);
    assertEquals(retargets, ["main"]);
    assertEquals(stores.merges.map((r) => r.outcome), ["dead-end-intent", "dead-end-resolved"]);
  });
});

test("pr.merge #899: a squash-merged base is retargeted and replays only the PR's own commits", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "landed", compare: "diverged" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "dead-end-base");
    assertEquals(out.deadEndRebase, true);
    assertEquals(out.deadEndBase, "feat/x");
    assertEquals(String(out.deadEndRebaseBrief).includes(`git rebase --onto 'refs/remotes/nano-base/main' '${DEAD_END_CUT}'`), true);
    assertEquals(stores.merges[0].detail, DEAD_END_INTENT_DETAIL); // the immutable cutoff is pinned with the intent
    assertEquals(retargets, ["main"]);
    assertEquals(stores.merges.map((r) => r.outcome), ["dead-end-intent", "replay-dispatched"]);
  });
});

test("pr.merge #899: the intent survives a redelivery / unconfirmed replay — a PR already on main still replays, then escalates", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: DEAD_END_INTENT_DETAIL });
    const retargets: string[] = [];
    const h = deadEndHandler({ landed: "unknown", compare: "diverged", base: "main" }, retargets);
    const first = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(first.mergeStatus, "dead-end-base");
    assertEquals(first.deadEndRebase, true);
    assertEquals(retargets, []);
    await h(DEAD_END_JOB, app);
    const third = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(third.mergeStatus, "blocked");
    assertEquals(third.mergeBlockMethod, "base-guard");
  });
});

test("pr.merge #899: an interrupted retarget resumes on redelivery without a second intent row", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: DEAD_END_INTENT_DETAIL });
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "landed", compare: "diverged" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.deadEndRebase, true);
    assertEquals(retargets, ["main"]);
    assertEquals(stores.merges.filter((r) => r.outcome === "dead-end-intent").length, 1);
  });
});

test("pr.merge #899: a base merged into a non-default branch escalates and is never retargeted", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app } = fakeApp();
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "landed-elsewhere", compare: "diverged" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(/not into 'main'/.test(String(out.question)), true);
    assertEquals(retargets, []);
  });
});

test("pr.merge #899: a failed retarget escalates with the dead-end-base question", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app } = fakeApp();
    const out = (await deadEndHandler({ landed: "landed", compare: "diverged", retargetFails: true }, [])(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(out.mergeBlockMethod, "base-guard");
    assertEquals(/^Dead-end base: .*retargeting it to 'main' failed \(HTTP 422\)/.test(String(out.question)), true);
  });
});

test("pr.merge #899: a redelivered replay handoff (same job key) is charged once", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const h = deadEndHandler({ landed: "landed", compare: "diverged" }, []);
    const job = { ...DEAD_END_JOB, jobKey: "42" };
    for (let i = 0; i < 3; i++) assertEquals(((await h(job, app)) as Record<string, unknown>).deadEndRebase, true);
    assertEquals(stores.merges.filter((r) => r.outcome === "replay-dispatched").length, 1);
  });
});

test("pr.merge #899: an unresolvable replay cutoff fails closed without recording intent or retargeting", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => false,
      landingCommits: async () => [DEAD_END_CUT],
      deadEnd: { retarget: async (_r, _n, b) => (retargets.push(b), "updated"), compare: async () => ({ status: "diverged" }) },
    });
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    assertEquals(retargets, []);
    assertEquals(stores.merges.some((r) => r.outcome === "dead-end-intent"), false);
  });
});

test("pr.merge #899: a hold placed before the retarget refuses it without touching GitHub", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#7", repo: "acme/widgets", number: 7, merge_requested: 1 });
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readIsDraft: async () => {
        stores.pull_requests[0].merge_requested = 0; // intent withdrawn during the reads
        return false;
      },
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => false,
      landingCommits: async () => [DEAD_END_CUT],
      deadEnd: { retarget: async (_r, _n, b) => (retargets.push(b), "updated"), compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }) },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(out.mergeBlockMethod, "operator-hold");
    assertEquals(retargets, []);
  });
});

test("pr.merge #899: a PR re-stacked onto another parent under the lock is not retargeted (live base re-read)", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#7", repo: "acme/widgets", number: 7, merge_requested: 1 });
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => false,
      landingCommits: async () => [DEAD_END_CUT],
      deadEnd: {
        retarget: async (_r: string, _n: number, b: string) => (retargets.push(b), "updated"),
        compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }),
        readBase: async () => "feat/other", // operator re-stacked during the lock wait
      },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(retargets, []);
    assertEquals(out.deadEndRebase === true, false);
  });
});

test("pr.merge #899: an unreadable live base fails closed (retry, no retarget)", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#7", repo: "acme/widgets", number: 7, merge_requested: 1 });
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => false,
      landingCommits: async () => [DEAD_END_CUT],
      deadEnd: {
        retarget: async (_r: string, _n: number, b: string) => (retargets.push(b), "updated"),
        compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }),
        readBase: async () => null,
      },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    assertEquals(retargets, []);
  });
});

test("pr.merge #899: a hold placed during the retarget stops the replay handoff", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.pull_requests.push({ pr_key: "acme/widgets#7", repo: "acme/widgets", number: 7, merge_requested: 1 });
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => false,
      landingCommits: async () => [DEAD_END_CUT],
      deadEnd: {
        retarget: async (_r: string, _n: number, b: string) => {
          retargets.push(b);
          stores.pull_requests[0].merge_requested = 0; // intent withdrawn while GitHub retargets
          return "updated";
        },
        compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }),
      },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(out.mergeBlockMethod, "operator-hold");
    assertEquals(stores.merges.some((r) => r.outcome === "replay-dispatched"), false);
  });
});

test("pr.merge #899: a still-open base is left untouched", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app } = fakeApp();
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "open", compare: "diverged" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus === "dead-end-base", false);
    assertEquals(retargets, []);
  });
});

test("pr.merge #899: a redelivery after the resolution insert replays the re-arm instead of landing", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const retargets: string[] = [];
    const job = { ...DEAD_END_JOB, jobKey: "job-1" };
    const first = (await deadEndHandler({ landed: "landed", compare: "behind" }, retargets)(job, app)) as Record<string, unknown>;
    assertEquals(first.deadEndRebase, false);
    // Completion failed; the job is redelivered and now sees the default base and no pending recovery.
    const again = (await deadEndHandler({ landed: "unknown", compare: "behind", base: "main" }, retargets)(job, app)) as Record<string, unknown>;
    assertEquals(again.mergeStatus, "dead-end-base");
    assertEquals(again.deadEndRebase, false);
    assertEquals(again.deadEndBase, "feat/x");
    assertEquals(retargets, ["main"]);
    // A DIFFERENT job (the post-re-arm attempt) is not re-armed again.
    const next = (await deadEndHandler({ landed: "unknown", compare: "behind", base: "main" }, retargets)({ ...DEAD_END_JOB, jobKey: "job-2" }, app)) as Record<string, unknown>;
    assertEquals(next.mergeStatus === "dead-end-base", false);
    assertEquals(stores.merges.filter((r) => r.outcome === "dead-end-resolved").length, 1);
  });
});

test("pr.merge #899: a pending recovery never overwrites an operator-retargeted open parent", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: DEAD_END_INTENT_DETAIL });
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "open", compare: "diverged", base: "feat/y" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("now targets 'feat/y'"), true);
    assertEquals(retargets, []);
  });
});

test("pr.merge #899: a redelivery after the retarget but before the resolution insert still re-arms", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    // Interrupted run: intent recorded and GitHub accepted the retarget, but no resolution row.
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: DEAD_END_INTENT_DETAIL });
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "unknown", compare: "behind", base: "main" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "dead-end-base");
    assertEquals(out.deadEndRebase, false);
    assertEquals(retargets, []);
    assertEquals(stores.merges.map((r) => r.outcome), ["dead-end-intent", "dead-end-resolved"]);
  });
});

test("pr.merge #1777: a base whose landed revisions do not contain the fork point is escalated, never retargeted", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => false,
      landingCommits: async () => ["1".repeat(40)],
      deadEnd: { retarget: async (_r: string, _n: number, b: string) => (retargets.push(b), "updated"), compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }) },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("force-pushed or rebased"), true);
    assertEquals(retargets, []);
    assertEquals(stores.merges.some((r) => r.outcome === "dead-end-intent"), false);
  });
});

test("pr.merge #1777: a parent rewritten before its PR opened (child base_ref_force_pushed) is escalated, never retargeted", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({ deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed", prs: [{ number: 99, base: "main", merged: true, open: false }] }),
      childBaseRewritten: async () => true,
      landingCommits: async () => [DEAD_END_CUT],
      deadEnd: { retarget: async (_r: string, _n: number, b: string) => (retargets.push(b), "updated"), compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }) },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(retargets, []);
    assertEquals(stores.merges.some((r) => r.outcome === "dead-end-intent"), false);
  });
});

test("pr.merge #1777: a reused branch name whose fork-point revision merged only into a parent is not retargeted", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app } = fakeApp();
    const retargets: string[] = [];
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      checkBase: async () => ({
        deadEnd: true, base: "feat/x", defaultBranch: "main", landed: "landed",
        prs: [{ number: 1, base: "main", merged: true, open: false }, { number: 2, base: "feat/a", merged: true, open: false }],
      }),
      childBaseRewritten: async () => false,
      landingCommits: async (_r: string, n: number) => (n === 2 ? [DEAD_END_CUT] : ["a".repeat(40)]),
      deadEnd: { retarget: async (_r: string, _n: number, b: string) => (retargets.push(b), "updated"), compare: async () => ({ status: "diverged", mergeBase: DEAD_END_CUT }) },
    } as any);
    const out = (await h(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("not into 'main'"), true);
    assertEquals(retargets, []);
  });
});

const LEGACY_INTENT = JSON.stringify({ oldBase: "feat/x", cutoff: DEAD_END_CUT });
test("pr.merge #1777: a legacy (unbound) intent on the original base is re-bound to landing evidence before resuming", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "landed", compare: "diverged" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.deadEndRebase, true);
    assertEquals(stores.merges.filter((r) => r.outcome === "dead-end-intent").map((r) => r.detail), [LEGACY_INTENT, DEAD_END_INTENT_DETAIL]);
  });
});

test("pr.merge #1777: a legacy (unbound) intent on an already-retargeted PR escalates instead of resuming", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    const retargets: string[] = [];
    const out = (await deadEndHandler({ landed: "unknown", compare: "diverged", base: "main" }, retargets)(DEAD_END_JOB, app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(out.mergeBlockMethod, "base-guard");
    assertEquals(String(out.question).includes("older merge loop"), true);
    assertEquals(retargets, []);
    assertEquals(stores.merges.some((r) => r.outcome === "replay-dispatched"), false);
  });
});

test("pr.merge #1777: a redelivery of the job that escalated a legacy intent (completion failed) re-escalates instead of landing", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    const retargets: string[] = [];
    const handler = deadEndHandler({ landed: "unknown", compare: "diverged", base: "main" }, retargets);
    const job = { ...DEAD_END_JOB, jobKey: "42" };
    const first = (await handler(job, app)) as Record<string, unknown>;
    assertEquals(first.mergeStatus, "blocked");
    // Same job redelivered: the hold must survive; only the operator's reply (a new job) clears it.
    const again = (await handler(job, app)) as Record<string, unknown>;
    assertEquals(again.mergeStatus, "blocked");
    assertEquals(again.mergeBlockMethod, "base-guard");
    assertEquals(String(again.question).includes("older merge loop"), true);
    assertEquals(retargets, []);
    // A NEW job without a verified answer (a head-move redelivery, an unattended adoption) stays held.
    const unanswered = (await handler({ ...DEAD_END_JOB, jobKey: "43" }, app)) as Record<string, unknown>;
    assertEquals(String(unanswered.question).includes("older merge loop"), true);
    // A completion of another instance, or an auto-applied one, is not the operator's answer either.
    const foreign = await answered(app, "checked abcdef1", { pik: "999" });
    const notMine = (await handler(deadEndReply("43", foreign), app)) as Record<string, unknown>;
    assertEquals(String(notMine.question).includes("older merge loop"), true);
    const auto = await answered(app, "checked abcdef1", { autoApplied: 1 });
    const autoReply = (await handler(deadEndReply("43", auto), app)) as Record<string, unknown>;
    assertEquals(String(autoReply.question).includes("older merge loop"), true);
    // A verified reply to a DIFFERENT escalation (e.g. a closer-look question a redelivery raised after the
    // failed completion) does not release the recovery hold (review r4998222397).
    const other = await answered(app, "accept");
    const otherReply = (await handler(deadEndReply("43", other, "Needs a closer look: accept head?"), app)) as Record<string, unknown>;
    assertEquals(String(otherReply.question).includes("older merge loop"), true);
    const otherPrefixed = (await handler(deadEndReply("43", other, `${MERGE_ESC_PREFIX}Needs a closer look: accept head?`), app)) as Record<string, unknown>;
    assertEquals(String(otherPrefixed.question).includes("older merge loop"), true);
    const noQuestion = (await handler(deadEndReply("43", other, ""), app)) as Record<string, unknown>;
    assertEquals(String(noQuestion.question).includes("older merge loop"), true);
    // The verified completion must be of the EXACT user task the token resumed from (its task key), not
    // another task's completion that happens to share the instance and question.
    const otherTask = await answered(app, "checked abcdef1", { taskKey: "2251799813799999" });
    const wrongTask = (await handler(deadEndReply("43", otherTask), app)) as Record<string, unknown>;
    assertEquals(String(wrongTask.question).includes("older merge loop"), true);
    const noTaskKey = (await handler(deadEndReply("43", await answered(app, "checked abcdef1"), MERGE_ESC_PREFIX + UNBOUND_QUESTION, ""), app)) as Record<string, unknown>;
    assertEquals(String(noTaskKey.question).includes("older merge loop"), true);
    // The operator's verified reply releases it.
    const reply = (await handler(deadEndReply("43", await answered(app, "checked abcdef1")), app)) as Record<string, unknown>;
    assertEquals(String(reply.question ?? "").includes("older merge loop"), false);
  });
});

test("pr.merge #1777: an operator repair (force-push H1 -> H2) then reply is acknowledged once; a later head change re-escalates (full-length SHAs)", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    const retargets: string[] = [];
    let head = "1".repeat(40);
    const handler = deadEndHandler({ landed: "unknown", compare: "diverged", base: "main", head: () => head }, retargets);
    const first = (await handler({ ...DEAD_END_JOB, jobKey: "60" }, app)) as Record<string, unknown>;
    assertEquals(String(first.question).includes("older merge loop"), true);
    // The operator repairs the head, then replies: the reply job honours the acknowledgment.
    head = "2".repeat(40);
    // An automatic new job at the repaired head (no operator answer) is NOT an acknowledgment.
    const auto = (await handler({ ...DEAD_END_JOB, jobKey: "61" }, app)) as Record<string, unknown>;
    assertEquals(String(auto.question).includes("older merge loop"), true);
    const answerId = await answered(app, "checked 2222222");
    const reply = (await handler(deadEndReply("61", answerId), app)) as Record<string, unknown>;
    assertEquals(String(reply.question ?? "").includes("older merge loop"), false);
    // A redelivery of the reply job at the same head stays released.
    const redelivered = (await handler(deadEndReply("61", answerId), app)) as Record<string, unknown>;
    assertEquals(String(redelivered.question ?? "").includes("older merge loop"), false);
    // A LATER head change (no operator in the loop) reopens the recovery and escalates again.
    head = "3".repeat(40);
    const later = (await handler({ ...DEAD_END_JOB, jobKey: "62" }, app)) as Record<string, unknown>;
    assertEquals(String(later.question).includes("older merge loop"), true);
    assertEquals(retargets, []);
  });
});

test("pr.merge #1777: a legacy intent already resolved by older code (same head) escalates once on a new job, then an operator reply proceeds", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    // Older code closed the intent without escalating (no `escalated` marker).
    stores.merges.push({ id: 2, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", defaultBranch: "main" }) });
    const retargets: string[] = [];
    const handler = deadEndHandler({ landed: "unknown", compare: "diverged", base: "main" }, retargets);
    const first = (await handler({ ...DEAD_END_JOB, jobKey: "50" }, app)) as Record<string, unknown>;
    assertEquals(first.mergeStatus, "blocked");
    assertEquals(first.mergeBlockMethod, "base-guard");
    assertEquals(String(first.question).includes("older merge loop"), true);
    assertEquals(retargets, []);
    const again = (await handler({ ...DEAD_END_JOB, jobKey: "50" }, app)) as Record<string, unknown>;
    assertEquals(again.mergeStatus, "blocked");
    const unanswered = (await handler({ ...DEAD_END_JOB, jobKey: "51" }, app)) as Record<string, unknown>;
    assertEquals(unanswered.mergeStatus, "blocked");
    const reply = (await handler(deadEndReply("51", await answered(app, "checked abcdef1")), app)) as Record<string, unknown>;
    assertEquals(String(reply.question ?? "").includes("older merge loop"), false);
  });
});
test("pr.merge #1777: a reply that does not name the current head (a push landed after the reply) is not an acknowledgment", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    const retargets: string[] = [];
    let head = "1".repeat(40);
    const handler = deadEndHandler({ landed: "unknown", compare: "diverged", base: "main", head: () => head }, retargets);
    await handler({ ...DEAD_END_JOB, jobKey: "70" }, app);
    // The operator repairs H1 -> H2 and replies naming H2, but H3 is pushed before the reply job runs.
    const answerId = await answered(app, "checked 2222222");
    head = "3".repeat(40);
    const reply = (await handler(deadEndReply("71", answerId), app)) as Record<string, unknown>;
    assertEquals(String(reply.question).includes("older merge loop"), true);
    assertEquals(stores.merges.some((r) => r.outcome === "dead-end-resolved" && JSON.parse(String(r.detail)).acked === true), false);
    // A bare reply naming no head is not an acknowledgment either.
    const bare = (await handler(deadEndReply("72", await answered(app, "checked")), app)) as Record<string, unknown>;
    assertEquals(String(bare.question).includes("older merge loop"), true);
    // A reply that merely MENTIONS the head without the affirmative command rejects it (review r4999426178).
    for (const [i, text] of ["Do not merge 3333333; it still contains parent commits", "not checked 3333333", "3333333", "repaired 3333333"].entries()) {
      const neg = (await handler(deadEndReply(String(90 + i), await answered(app, text)), app)) as Record<string, unknown>;
      assertEquals(String(neg.question).includes("older merge loop"), true, text);
    }
    // A reply naming the head actually present is.
    const named = (await handler(deadEndReply("73", await answered(app, "checked 3333333")), app)) as Record<string, unknown>;
    assertEquals(String(named.question ?? "").includes("older merge loop"), false);
    assertEquals(retargets, []);
  });
});

test("pr.merge #1777: an acknowledgment whose completion is reverted after a retry no longer releases the recovery", async () => {
  await withGithub(mergifyRoutes, async () => {
    const { app, stores } = fakeApp();
    stores.merges.push({ id: 1, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-intent", detail: LEGACY_INTENT });
    const retargets: string[] = [];
    const head = "4".repeat(40);
    const handler = deadEndHandler({ landed: "unknown", compare: "diverged", base: "main", head: () => head }, retargets);
    await handler({ ...DEAD_END_JOB, jobKey: "80" }, app);
    const answerId = await answered(app, "checked 4444444");
    const ack = (await handler(deadEndReply("81", answerId), app)) as Record<string, unknown>;
    assertEquals(String(ack.question ?? "").includes("older merge loop"), false);
    // The completion is reverted after this attempt (e.g. it retried): a later attempt must hold again.
    await app.data.table("task_completions", "id").update(answerId, { reverted: 1 });
    const after = (await handler({ ...DEAD_END_JOB, jobKey: "82" }, app)) as Record<string, unknown>;
    assertEquals(String(after.question).includes("older merge loop"), true, String(ack.question));
    // An ack row without a completion id (cannot be revalidated) also holds.
    stores.merges.push({ id: 999, pr_key: "acme/widgets#7", method: "base-guard", outcome: "dead-end-resolved", detail: JSON.stringify({ oldBase: "feat/x", defaultBranch: "main", head, acked: true }) });
    const legacyAck = (await handler({ ...DEAD_END_JOB, jobKey: "83" }, app)) as Record<string, unknown>;
    assertEquals(String(legacyAck.question).includes("older merge loop"), true);
    assertEquals(retargets, []);
  });
});

// Issue #1241: retry/reconciliation edge cases.
test("pr.merge #1241: an uncertain rate-limited post persists GitHub's deadline and a later pass never reposts early", async () => {
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "retry-after": "3600" },
      });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app, stores } = fakeApp();
    let reads = 0;
    // The pre-post lookup reads fine; the did-it-land probe is unreadable → uncertain deferral.
    const h = retryHandler(() => {
      if (reads++ > 0) throw new Error("HTTP 502 comments");
      return [];
    });
    const out = (await h(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "retry");
    const anchor = stores.merges.find((r) => r.outcome === "enqueue-posted");
    assertEquals(/retry-at=\S+/.test(String(anchor?.detail)), true, String(anchor?.detail));
    assertEquals(calls.filter(isPost).length, 1);
    // A later pass, past the confirm bound and with readable (empty) comments, must still wait.
    await new Promise((r) => setTimeout(r, 50));
    const again = (await retryHandler(() => [])(job7(), app)) as Record<string, unknown>;
    assertEquals(again.mergeStatus, "retry");
    assertEquals(again.mergeCooldown, true);
    assertEquals(calls.filter(isPost).length, 1, "no repost before the rate-limit reset");
  });
});

test("pr.merge #1241: a replay INSIDE the confirm window honours the retry deadline, not a false escalation", async () => {
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
        status: 429,
        statusText: "Too Many Requests",
        headers: { "retry-after": "3600" },
      });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async (calls) => {
    const { app } = fakeApp();
    let reads = 0;
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => {
        if (reads++ > 0) throw new Error("HTTP 502 comments");
        return [];
      },
      // A long confirm bound: the replay below lands well inside the original window.
      enqueueConfirm: { timeoutMs: 60_000, pollMs: 5 },
      enqueueRetry: { sleep: async () => {} },
    });
    assertEquals(((await h(job7(), app)) as Record<string, unknown>).mergeStatus, "retry");
    const replay = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => [],
      enqueueConfirm: { timeoutMs: 60_000, pollMs: 5 },
      enqueueRetry: { sleep: async () => {} },
    });
    const again = (await replay(job7(), app)) as Record<string, unknown>;
    assertEquals(again.mergeStatus, "retry", String(again.question ?? again.mergeDetail ?? ""));
    assertEquals(again.mergeCooldown, true);
    assertEquals(calls.filter(isPost).length, 1, "no repost before the rate-limit reset");
  });
});

// Review #1793: a deferred replay skips the ack wait, so the early queue reconcile must apply the same
// merged-state liveness check — a stale merged report on an OPEN PR never parks it on `queued`.
for (const [name, live, want] of [
  ["a stale merged report on an open PR still honours the retry deadline", "open", "retry"],
  ["a merged report GitHub confirms parks on queued", "merged", "queued"],
] as const) {
  test(`pr.merge #1793: deferred replay — ${name}`, async () => {
    const routes = (url: string, init: RequestInit | undefined) => {
      if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
        return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
          status: 429,
          statusText: "Too Many Requests",
          headers: { "retry-after": "3600" },
        });
      }
      return mergifyRoutes(url);
    };
    await withGithub(routes, async (calls) => {
      const { app, stores } = fakeApp();
      let reads = 0;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
        readHeadSha: async () => "abcdef1234567",
        readComments: async () => {
          if (reads++ > 0) throw new Error("HTTP 502 comments");
          return [];
        },
        enqueueConfirm: { timeoutMs: 60_000, pollMs: 5 },
        enqueueRetry: { sleep: async () => {} },
      });
      assertEquals(((await h(job7(), app)) as Record<string, unknown>).mergeStatus, "retry");
      const prior = [...stores.merges].reverse().find((r) => String(r.outcome ?? "").startsWith("enqueue"));
      const replay = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
        readHeadSha: async () => "abcdef1234567",
        readComments: async () => [mergifyReply('<!-- {"state": "merged"} -->\n### Merged', String(prior?.at))],
        readPrState: async () => ({ merged: live === "merged", state: live }) as any,
        enqueueConfirm: { timeoutMs: 60_000, pollMs: 5 },
        enqueueRetry: { sleep: async () => {} },
      });
      const again = (await replay(job7(), app)) as Record<string, unknown>;
      assertEquals(again.mergeStatus, want, JSON.stringify(again));
      assertEquals(calls.filter(isPost).length, 1, "no repost");
    });
  });
}

test("pr.merge #1241: a failed post whose PR is already queued reports queued, not a false escalation", async () => {
  let comments: any[] = [];
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      comments = [mergifyReply('<!-- {"state": "queued"} -->\n### Waiting for checks')];
      return new Response(JSON.stringify({ message: "Unable to create comment because issue is locked." }), { status: 422, statusText: "Unprocessable Entity" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async () => {
    const { app } = fakeApp();
    const out = (await retryHandler(() => comments)(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "queued", JSON.stringify(out));
  });
});

test("pr.merge review #1793: reconcile reads past the invocation deadline are skipped (unknown), leaving time to persist", async () => {
  // The PR IS queued, but the shared invocation budget is already spent when the failed post is
  // reconciled: the reads must be skipped (not run past the lease) and the outcome still persisted.
  let comments: any[] = [];
  let reconcileReads = 0;
  let posted = false;
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      posted = true;
      comments = [mergifyReply('<!-- {"state": "queued"} -->\n### Waiting for checks')];
      return new Response(JSON.stringify({ message: "Unable to create comment because issue is locked." }), { status: 422, statusText: "Unprocessable Entity" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async () => {
    const { app, stores } = fakeApp();
    const h = makeHandler({
      readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
      readHeadSha: async () => "abcdef1234567",
      readComments: async () => {
        if (posted) reconcileReads++;
        return comments;
      },
      invocationBudgetMs: 0,
      enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
      enqueueRetry: { sleep: async () => {} },
    });
    const out = (await h(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked", JSON.stringify(out));
    assertEquals(String(out.question).includes("queue state is unknown"), true, String(out.question));
    assertEquals(reconcileReads, 0, "no reconcile read past the invocation deadline");
    assertEquals(stores.merges.length > 0, true, "outcome persisted");
  });
});

test("pr.merge #1241: escalations name the real queue state", async () => {
  const routes = (url: string, init: RequestInit | undefined) => {
    if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
      return new Response(JSON.stringify({ message: "Unable to create comment because issue is locked." }), { status: 422, statusText: "Unprocessable Entity" });
    }
    return mergifyRoutes(url);
  };
  await withGithub(routes, async () => {
    const { app } = fakeApp();
    const out = (await retryHandler(() => [])(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("queue state is unknown"), true, String(out.question));
  });
  // Posted but never acknowledged: the question names the state instead of assuming.
  await withGithub(mergifyRoutes, async () => {
    const { app } = fakeApp();
    const out = (await retryHandler(() => [])(job7(), app)) as Record<string, unknown>;
    assertEquals(out.mergeStatus, "blocked");
    assertEquals(String(out.question).includes("queue state is unknown"), true, String(out.question));
  });
});

test("#1241: describeQueueState names each state", () => {
  assertEquals(describeQueueState({ kind: "left", detail: "dequeued" }).includes("left the queue"), true);
  assertEquals(describeQueueState({ kind: "unknown" }).includes("unknown"), true);
});

// Review #1793: the failed POST is not an enqueue, so a Mergify report that PREDATES it is still the
// real queue state — only an unscoped `merged` (stale on an open PR) is discounted.
for (const [name, body, want] of [
  ["a queue report predating the failed POST reports queued", '<!-- {"state": "queued"} -->\n### Waiting for checks', "queued"],
  ["an earlier dequeue report names the PR as left the queue", '<!-- {"state": "dequeued"} -->\nThe pull request has been dequeued', "left the queue"],
  ["a stale merged report is unknown, never queued", '<!-- {"state": "merged"} -->\n### Merged', "queue state is unknown"],
] as const) {
  test(`pr.merge #1793: failed post — ${name}`, async () => {
    const old = [mergifyReply(body, new Date(Date.now() - 60_000).toISOString())];
    const routes = (url: string, init: RequestInit | undefined) => {
      if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
        return new Response(JSON.stringify({ message: "Unable to create comment because issue is locked." }), { status: 422, statusText: "Unprocessable Entity" });
      }
      return mergifyRoutes(url);
    };
    await withGithub(routes, async () => {
      const { app } = fakeApp();
      // The pre-post lookup sees nothing yet (queued during the head re-read); later reads see the old report.
      let reads = 0;
      const out = (await retryHandler(() => (reads++ === 0 ? [] : old))(job7(), app)) as Record<string, unknown>;
      if (want === "queued") assertEquals(out.mergeStatus, "queued", JSON.stringify(out));
      else {
        assertEquals(out.mergeStatus, "blocked", JSON.stringify(out));
        assertEquals(String(out.question).includes(want), true, String(out.question));
      }
    });
  });
}

// Review #1793 (closer look): a failed FIRST post (no prior enqueue row) whose comments carry a merged
// report must still check the live PR — merged → queued; OPEN → blocked as unknown.
for (const [live, want] of [
  ["merged", "queued"],
  ["open", "blocked"],
] as const) {
  test(`pr.merge #1793: failed first post with a merged report and a ${live} PR is ${want}`, async () => {
    const merged = [mergifyReply('<!-- {"state": "merged"} -->\n### Merged', new Date(Date.now() - 60_000).toISOString())];
    const routes = (url: string, init: RequestInit | undefined) => {
      if (/\/issues\/\d+\/comments$/.test(url) && (init?.method ?? "GET").toUpperCase() === "POST") {
        return new Response(JSON.stringify({ message: "Unable to create comment because issue is locked." }), { status: 422, statusText: "Unprocessable Entity" });
      }
      return mergifyRoutes(url);
    };
    await withGithub(routes, async () => {
      const { app } = fakeApp();
      let reads = 0;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
        readHeadSha: async () => "abcdef1234567",
        readComments: async () => (reads++ === 0 ? [] : merged),
        readPrState: async () => ({ merged: live === "merged", state: live }) as any,
        enqueueConfirm: { timeoutMs: 30, pollMs: 5 },
        enqueueRetry: { sleep: async () => {} },
      });
      const out = (await h(job7(), app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, want, JSON.stringify(out));
      if (want === "blocked") assertEquals(String(out.question).includes("queue state is unknown"), true, String(out.question));
    });
  });
}

// Review #1793 (closer look): the crash-redelivery ack wait times out → re-read the queue state too.
for (const [name, replies, want, reply] of [
  ["a PR Mergify queued during the wait reports queued", true, "queued", '<!-- {"state": "queued"} -->\n### Waiting for checks'],
  ["no status report escalates naming the unknown queue state", false, "blocked", ""],
  // Review #1793: a stale merged report inside the 1 s skew of the post, on a PR GitHub reports OPEN,
  // is never evidence the PR was queued.
  ["a stale merged report on an open PR escalates as unknown", true, "blocked", '<!-- {"state": "merged"} -->\n### Merged'],
  // Review #1793: the PR merged DURING a short replay wait — a fresh GitHub read confirms it.
  ["a PR that merged during the wait reports queued", true, "queued-merged", '<!-- {"state": "merged"} -->\n### Merged'],
] as const) {
  test(`pr.merge #1241: crash redelivery ack timeout — ${name}`, async () => {
    await withGithub(mergifyRoutes, async (calls) => {
      const { app, stores } = fakeApp();
      const job = { variables: { prKey: "acme/widgets#7", repo: "acme/widgets", prNumber: 7 } } as any;
      await mergifyHandler(() => [])(job, app);
      const posted = stores.merges.find((r) => r.outcome === "enqueue-posted");
      // Make the first delivery look like a crash: only the write-ahead row is left.
      stores.merges.splice(0, stores.merges.length, posted);
      const postedAt = Date.parse(String(posted?.at));
      // An injected clock with 20ms of the prior confirm window left; the injected sleep advances it,
      // so the replayed wait deterministically times out (no wall-clock race).
      const deadline = postedAt + 60_000;
      let t = deadline - 20;
      let afterTimeout = false;
      const h = makeHandler({
        readReview: async () => ({ body: "lgtm", commitId: "abcdef1234567" }),
        readHeadSha: async () => "abcdef1234567",
        // Nothing until the ack wait has TIMED OUT; only then a Mergify status report (when `replies`),
        // so `queued` can come only from the post-timeout reconciliation, never from the ack wait.
        ...(want === "queued-merged" ? { readPrState: async () => (afterTimeout ? { merged: true, state: "merged" } : { merged: false, state: "open" }) as any } : {}),
        readComments: async () => {
          if (t >= deadline) afterTimeout = true;
          return replies && afterTimeout ? [mergifyReply(reply, String(posted?.at))] : [];
        },
        enqueueConfirm: {
          timeoutMs: 60_000,
          pollMs: 5,
          now: () => t,
          sleep: async (ms: number) => {
            t += Math.max(ms, 1);
          },
        },
      });
      const out = (await h(job, app)) as Record<string, unknown>;
      assertEquals(out.mergeStatus, want === "queued-merged" ? "queued" : want, JSON.stringify(out));
      if (want === "blocked") assertEquals(String(out.question).includes("queue state is unknown"), true, String(out.question));
      const posts = calls.filter((c) => /\/issues\/\d+\/comments$/.test(c.url) && c.method === "POST");
      assertEquals(posts.length, 1, "no repost");
      assertEquals(afterTimeout, true, "the ack wait timed out before the reconciliation read");
    });
  });
}

// PR #2056 review: a required re-run queued between the ready verdict and the refusal routes to the
// bounded retry gate, never to a human escalation.
test("landTimeAwaitingRerun: only a readable, current-head, failure-free read with a pending re-run", () => {
  const st = { failingChecks: 0, awaitingRerunCheckNames: ["build"], headRefOid: "abc" };
  assertEquals(landTimeAwaitingRerun(st, "abc"), true);
  assertEquals(landTimeAwaitingRerun(st, null), true);
  assertEquals(landTimeAwaitingRerun(st, "def"), false);
  assertEquals(landTimeAwaitingRerun({ ...st, failingChecks: 1 }, "abc"), false);
  assertEquals(landTimeAwaitingRerun({ ...st, failingChecks: -1 }, "abc"), false);
  assertEquals(landTimeAwaitingRerun({ ...st, awaitingRerunCheckNames: [] }, "abc"), false);
  assertEquals(landTimeAwaitingRerun({ ...st, headRefOid: "" }, "abc"), false);
  assertEquals(landTimeAwaitingRerun(null, "abc"), false);
});

// Issue #2064: the post-refusal re-read ignores a cancelled check that is provably not required.
test("#2064: a refused merge never routes a cancelled non-required check to fix-ci", async () => {
  const attempt = async (repo: string, rulesReadable: boolean, build: string) => {
    let out: Record<string, unknown> = {};
    await withGithub((url) => {
      const refused = refusingRoutes(url);
      if (refused) return refused;
      if (url.endsWith(`/repos/${repo}`)) return new Response(JSON.stringify({ default_branch: "main" }));
      if (url.includes("/rules/branches/main")) {
        return rulesReadable ? new Response(JSON.stringify([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }])) : new Response("no", { status: 403 });
      }
      if (url.endsWith("/branches/main")) return new Response(JSON.stringify({ protection: { enabled: false } }));
      return null;
    }, async () => {
      const { app } = fakeApp();
      const failing = build === "SUCCESS" ? ["upgrade"] : ["build", "upgrade"];
      const state = { failingChecks: failing.length, failingCheckNames: failing, checkGateConclusions: { build: [build], upgrade: ["CANCELLED"] }, headRefOid: "reviewedhead", baseRefName: "main" };
      const job = { variables: { prKey: `${repo}#9`, repo, prNumber: 9 } } as any;
      out = (await refusalHandler(async () => state)(job, app)) as Record<string, unknown>;
    });
    return [out.mergeStatus, out.blockedByChecks, out.attemptFailingChecksList];
  };
  assertEquals(await attempt("acme/cancelled-only", true, "SUCCESS"), ["blocked", false, undefined]);
  assertEquals(await attempt("acme/cancelled-beside-red", true, "FAILURE"), ["blocked", true, "build"]);
  assertEquals(await attempt("acme/cancelled-required", true, "CANCELLED"), ["blocked", true, "build"]);
  assertEquals(await attempt("acme/cancelled-unknown", false, "SUCCESS"), ["blocked", true, "upgrade"]);
});
