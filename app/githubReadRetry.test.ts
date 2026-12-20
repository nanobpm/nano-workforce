// Issue #1633: every GitHub-calling service worker runs inside a transient read-retry scope, so an
// idempotent GitHub read that hits an i/o timeout / connection reset / 5xx is retried in-job instead
// of failing the job into a JOB_NO_RETRIES incident. Writes are never retried by the transport.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubFetch, isIdempotentGithubRequest, isReadOnlyGhCommand, retryingGithubWorker, withGithubReadRetry } from "./githubTransient.ts";

const instant = { sleep: async () => {} };
const ioTimeout = () => Object.assign(new Error("read tcp: i/o timeout"), { name: "Error" });

function flakyFetch(failures: number, fail: () => Promise<Response> = () => Promise.reject(ioTimeout())) {
  const calls: string[] = [];
  let n = 0;
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${String(url)}`);
    if (n++ < failures) return await fail();
    return new Response("{}", { status: 200 });
  };
  return { calls, impl };
}

test("a worker's idempotent GET survives an i/o timeout (#1633)", async () => {
  const { calls, impl } = flakyFetch(2);
  const handler = retryingGithubWorker(async (_job: unknown, _app: unknown) => {
    const r = await githubFetch("https://api.github.com/repos/o/r/pulls/1", { site: "test.read" }, impl);
    return { status: r.status };
  }, instant);
  assert.deepEqual(await handler({}, {}), { status: 200 });
  assert.equal(calls.length, 3);
});

test("a 5xx GET response is retried inside the scope; the last attempt's response is returned", async () => {
  const { calls, impl } = flakyFetch(1, async () => new Response("bad", { status: 502, statusText: "Bad Gateway" }));
  const r = await withGithubReadRetry(() => githubFetch("https://api.github.com/x", { site: "test.read" }, impl), instant);
  assert.equal(r.status, 200);
  assert.equal(calls.length, 2);
  const always = flakyFetch(99, async () => new Response("bad", { status: 503 }));
  const last = await withGithubReadRetry(() => githubFetch("https://api.github.com/y", { site: "test.read" }, always.impl), { ...instant, attempts: 3 });
  assert.equal(last.status, 503);
  assert.equal(always.calls.length, 3);
});

test("a non-idempotent write is NOT retried by the transport", async () => {
  const { calls, impl } = flakyFetch(1);
  await assert.rejects(
    withGithubReadRetry(() => githubFetch("https://api.github.com/repos/o/r/issues/1/comments", { site: "test.write", method: "POST", body: "{}" }, impl), instant),
    /i\/o timeout/,
  );
  assert.equal(calls.length, 1);
});

test("outside a worker scope (the poller) a read fails fast", async () => {
  const { calls, impl } = flakyFetch(1);
  await assert.rejects(githubFetch("https://api.github.com/z", { site: "test.read" }, impl), /i\/o timeout/);
  assert.equal(calls.length, 1);
});

test("a permanent 4xx is not retried", async () => {
  const { calls, impl } = flakyFetch(5, async () => new Response("nope", { status: 404 }));
  const r = await withGithubReadRetry(() => githubFetch("https://api.github.com/w", { site: "test.read" }, impl), instant);
  assert.equal(r.status, 404);
  assert.equal(calls.length, 1);
});

test("isIdempotentGithubRequest: GET/HEAD and GraphQL queries only", () => {
  assert.equal(isIdempotentGithubRequest("https://api.github.com/x", "GET", undefined), true);
  assert.equal(isIdempotentGithubRequest("https://api.github.com/x", "PATCH", "{}"), false);
  assert.equal(isIdempotentGithubRequest("https://api.github.com/graphql", "POST", JSON.stringify({ query: "query { a }" })), true);
  assert.equal(isIdempotentGithubRequest("https://api.github.com/graphql", "POST", JSON.stringify({ query: "{ a }" })), true);
  assert.equal(isIdempotentGithubRequest("https://api.github.com/graphql", "POST", JSON.stringify({ query: " mutation { a }" })), false);
});

test("isReadOnlyGhCommand: read verbs and GET api calls only", () => {
  assert.equal(isReadOnlyGhCommand(["pr", "view", "1", "--json", "state"]), true);
  assert.equal(isReadOnlyGhCommand(["issue", "list"]), true);
  assert.equal(isReadOnlyGhCommand(["pr", "merge", "1"]), false);
  assert.equal(isReadOnlyGhCommand(["issue", "comment", "1", "--body", "x"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "repos/o/r/pulls/1"]), true);
  assert.equal(isReadOnlyGhCommand(["api", "-X", "PATCH", "repos/o/r/pulls/1"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "--method=DELETE", "x"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "repos/o/r/issues/1/comments", "-f", "body=x"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "-X", "GET", "search/issues", "-f", "q=x"]), true);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-f", "query=query { a }"]), true);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-f", "query=mutation { a }"]), false);
});

test("GraphQL read classification fails closed on any mutation/subscription (review #1662)", () => {
  const gql = (query: string) => isIdempotentGithubRequest("https://api.github.com/graphql", "POST", JSON.stringify({ query }));
  assert.equal(gql("# comment\nmutation { a }"), false);
  assert.equal(gql("query A { a } mutation B { b }"), false);
  assert.equal(gql("subscription { a }"), false);
  // A keyword in a comment also fails closed (forgoes a retry; never hides a write).
  assert.equal(gql("# mutation in a comment only\nquery { a }"), false);
  assert.equal(gql("query { a }"), true);
  // A `#` inside a quoted string is not a comment: it must not hide a later mutation.
  assert.equal(gql('query A { a(x: "#") } mutation B { b }'), false);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-f", 'query=query A { a(x: "#") } mutation B { b }', "-f", "operationName=B"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-f", "query=# c\nmutation { a }"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-f", "query=query A { a } mutation B { b }", "-f", "operationName=B"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-fquery=mutation { a }"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "-F", "query=@q.graphql"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "graphql", "--raw-field=query=query { a }"]), true);
});

test("attached short field args (-fbody=x, -Fenabled=true) mark a gh api call as a write (review #1662)", () => {
  assert.equal(isReadOnlyGhCommand(["api", "repos/o/r/issues/1/comments", "-fbody=x"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "repos/o/r/x", "-Fenabled=true"]), false);
  assert.equal(isReadOnlyGhCommand(["api", "-XGET", "search/issues", "-fq=x"]), true);
});

test("a mid-stream body failure is retried inside the scope (review #1662)", async () => {
  let n = 0;
  const impl = async (): Promise<Response> => {
    if (n++ === 0) {
      const stream = new ReadableStream({ pull: (c) => c.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })) });
      return new Response(stream, { status: 200 });
    }
    return new Response('{"ok":true}', { status: 200, headers: { "x-test": "1" } });
  };
  const r = await withGithubReadRetry(() => githubFetch("https://api.github.com/b", { site: "test.read" }, impl), instant);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(r.headers.get("x-test"), "1");
  assert.equal(n, 2);
  const head = await withGithubReadRetry(() => githubFetch("https://api.github.com/h", { site: "test.read", method: "HEAD" }, async () => new Response(null, { status: 204 })), instant);
  assert.equal(head.status, 204);
});

test("a 4xx response is returned unbuffered: a body reset keeps its status and is not retried (review #1662)", async () => {
  for (const status of [401, 403, 404, 429]) {
    let n = 0;
    const impl = async (): Promise<Response> => {
      n++;
      const stream = new ReadableStream({ pull: (c) => c.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })) });
      return new Response(stream, { status });
    };
    const r = await withGithubReadRetry(() => githubFetch("https://api.github.com/f", { site: "test.read" }, impl), instant);
    assert.equal(r.status, status);
    assert.equal(n, 1);
  }
});

test("a caller deadline bounds the whole retried invocation, not each attempt (review #1662)", async () => {
  const deadlines: number[] = [];
  const impl = async (_u: string | URL | Request, init?: RequestInit): Promise<Response> => {
    deadlines.push(Date.now());
    await new Promise((r) => setTimeout(r, 30));
    void init;
    throw ioTimeout();
  };
  const started = Date.now();
  await assert.rejects(withGithubReadRetry(() => githubFetch("https://api.github.com/d", { site: "test.read", deadlineMs: 50 }, impl), { baseDelayMs: 10, attempts: 10 }));
  assert.ok(Date.now() - started < 200, "stops once the budget is spent");
  assert.ok(deadlines.length < 4);
});

test("cancellation stops retries: no new attempt after a retryable response or during backoff (review #1662)", async () => {
  const ac = new AbortController();
  let calls = 0;
  const impl = async (): Promise<Response> => {
    calls++;
    ac.abort();
    return new Response("bad", { status: 503 });
  };
  const r = await withGithubReadRetry(() => githubFetch("https://api.github.com/c", { site: "test.read", signal: ac.signal }, impl), instant);
  assert.equal(r.status, 503);
  assert.equal(calls, 1);
  const ac2 = new AbortController();
  let calls2 = 0;
  const slow = { baseDelayMs: 60_000 };
  const p = withGithubReadRetry(() => githubFetch("https://api.github.com/c2", { site: "test.read", signal: ac2.signal }, async () => {
    calls2++;
    throw ioTimeout();
  }), slow);
  setTimeout(() => ac2.abort(), 10);
  await assert.rejects(p);
  assert.equal(calls2, 1);
});
