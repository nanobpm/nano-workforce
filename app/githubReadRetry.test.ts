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
