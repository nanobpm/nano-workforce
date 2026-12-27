// Response-level tests for `fetchBaseRequiresLinearHistory` (issue #1537 review): the conflict
// strategy tests stub this reader, so its own parsing is pinned here against stubbed GitHub
// responses on the token transport.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { fetchBaseRequiresLinearHistory } from "./github.ts";

type Route = { status: number; body?: unknown };

async function run(routes: Record<string, Route>, branch = "main", token = "t"): Promise<{ result: boolean | null; urls: string[] }> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  const urls: string[] = [];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = ((url: string | URL | Request): Promise<Response> => {
    const u = String(url);
    urls.push(u);
    const path = new URL(u).pathname;
    const page = new URL(u).searchParams.get("page");
    const hit =
      Object.entries(routes).find(([suffix]) => page !== null && page !== "1" && `${path}#${page}`.endsWith(suffix)) ??
      Object.entries(routes).find(([suffix]) => path.endsWith(suffix));
    const route = hit?.[1] ?? { status: 404, body: { message: "Not Found" } };
    return Promise.resolve(new Response(JSON.stringify(route.body ?? {}), { status: route.status }));
  }) as typeof fetch;
  try {
    return { result: await fetchBaseRequiresLinearHistory("o/r", branch, token), urls };
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("a required_linear_history ruleset rule answers true without reading classic protection", async () => {
  const { result, urls } = await run({ "/rules/branches/main": { status: 200, body: [{ type: "pull_request" }, { type: "required_linear_history" }] } });
  assertEquals(result, true);
  assertEquals(urls.length, 1);
});

test("classic protection with required_linear_history.enabled answers true when rulesets do not", async () => {
  const { result } = await run({
    "/rules/branches/main": { status: 200, body: [{ type: "pull_request" }] },
    "/branches/main/protection": { status: 200, body: { required_linear_history: { enabled: true } } },
  });
  assertEquals(result, true);
});

test("classic protection still answers true when the rules read fails", async () => {
  const { result } = await run({
    "/rules/branches/main": { status: 500, body: {} },
    "/branches/main/protection": { status: 200, body: { required_linear_history: { enabled: true } } },
  });
  assertEquals(result, true);
});

test("neither source requiring linear history answers false", async () => {
  const { result } = await run({
    "/rules/branches/main": { status: 200, body: [] },
    "/branches/main/protection": { status: 200, body: { required_linear_history: { enabled: false } } },
  });
  assertEquals(result, false);
});

test("an empty rules list with an unreadable (403) protection answers null (incomplete negative evidence)", async () => {
  const { result } = await run({ "/rules/branches/main": { status: 200, body: [] }, "/branches/main/protection": { status: 403, body: {} } });
  assertEquals(result, null);
});

test("a failed rules read with readable protection lacking the rule answers null", async () => {
  const { result } = await run({
    "/rules/branches/main": { status: 500, body: {} },
    "/branches/main/protection": { status: 200, body: { required_linear_history: { enabled: false } } },
  });
  assertEquals(result, null);
});

test("a rule on a full first page is kept even when the next page fails", async () => {
  const full = [...Array.from({ length: 99 }, () => ({ type: "pull_request" })), { type: "required_linear_history" }];
  const { result, urls } = await run({
    "/rules/branches/main": { status: 200, body: full },
    "/rules/branches/main#2": { status: 500, body: {} },
    "/branches/main/protection": { status: 403, body: {} },
  });
  assertEquals(result, true);
  assertEquals(urls.length, 1);
});

test("every read failing answers null", async () => {
  const { result } = await run({ "/rules/branches/main": { status: 500 }, "/branches/main/protection": { status: 404 } });
  assertEquals(result, null);
});

test("no token on the token transport answers null without any request", async () => {
  const { result, urls } = await run({}, "main", "");
  assertEquals(result, null);
  assertEquals(urls.length, 0);
});

test("a base branch containing '/' is path-encoded as one segment", async () => {
  const { result, urls } = await run({ "/rules/branches/release%2F1.x": { status: 200, body: [{ type: "required_linear_history" }] } }, "release/1.x");
  assertEquals(result, true);
  assertEquals(urls[0], "https://api.github.com/repos/o/r/rules/branches/release%2F1.x?per_page=100&page=1");
});

test("a required_linear_history rule on a LATER page of branch rules is found (pagination)", async () => {
  const full = Array.from({ length: 100 }, () => ({ type: "pull_request" }));
  const { result, urls } = await run({
    "/rules/branches/main": { status: 200, body: full },
    "/rules/branches/main#2": { status: 200, body: [{ type: "required_linear_history" }] },
  });
  assertEquals(result, true);
  assertEquals(urls.length, 2);
});

test("a failed later page of branch rules is not read as 'no rule' — falls back to classic protection", async () => {
  const full = Array.from({ length: 100 }, () => ({ type: "pull_request" }));
  const { result } = await run({
    "/rules/branches/main": { status: 200, body: full },
    "/rules/branches/main#2": { status: 500, body: {} },
    "/branches/main/protection": { status: 403, body: {} },
  });
  assertEquals(result, null);
});
