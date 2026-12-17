// The transports attribute every call (issue #1345): `githubFetch` and `runGh` REQUIRE a site label and
// record one call per request with its pool and cost.
import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { runGh } from "./github.ts";
import { drainGithubCalls, resetGithubUsageForTests, withGithubStage } from "./githubUsage.ts";
import { githubFetch } from "./githubTransient.ts";

test("githubFetch without a site label throws before any request", async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    return new Response("{}");
  };
  // @ts-expect-error — the site is required at compile time too.
  await assertRejects(() => githubFetch("https://api.github.com/x", {}, fetchImpl));
  assertEquals(called, false);
});

test("runGh without a site label throws before spawning gh", async () => {
  // @ts-expect-error — the site is required at compile time too.
  await assertRejects(() => runGh(["api", "user"]));
});

test("githubFetch records a GraphQL call costed from rateLimit{cost}, and strips site from the request", async () => {
  resetGithubUsageForTests();
  let seen: RequestInit | undefined;
  const fetchImpl = async (_u: string, init?: RequestInit) => {
    seen = init;
    return new Response(JSON.stringify({ data: { rateLimit: { cost: 2 }, x: 1 } }), {
      status: 200,
      headers: { "x-ratelimit-resource": "graphql", "x-ratelimit-used": "10", "x-ratelimit-reset": "99" },
    });
  };
  const r = await withGithubStage("reviews", () => githubFetch("https://api.github.com/graphql", { site: "github.fetch-review-threads", method: "POST", body: "{}" }, fetchImpl));
  // The caller can still read the body (the recorder reads a clone).
  assertEquals((await r.json()).data.x, 1);
  assert(seen && !("site" in seen));
  const calls = drainGithubCalls();
  assertEquals(calls.length, 1);
  assertEquals(calls[0]?.site, "reviews:github.fetch-review-threads");
  assertEquals(calls[0]?.pool, "graphql");
  assertEquals(calls[0]?.transport, "token");
  assertEquals(calls[0]?.cost, 2);
  assertEquals(calls[0]?.status, 200);
});

test("githubFetch costs a REST call from the x-ratelimit-used delta and flags a rate limit", async () => {
  resetGithubUsageForTests();
  const hdr = (used: string, remaining: string) => ({ "x-ratelimit-resource": "core", "x-ratelimit-used": used, "x-ratelimit-remaining": remaining, "x-ratelimit-reset": "500" });
  const responses = [new Response("[]", { status: 200, headers: hdr("40", "4960") }), new Response("[]", { status: 200, headers: hdr("41", "4959") }), new Response("{}", { status: 403, headers: hdr("5000", "0") })];
  const fetchImpl = async () => responses.shift() ?? new Response("{}");
  for (let i = 0; i < 3; i++) await githubFetch(`https://api.github.com/repos/o/r/pulls?i=${i}`, { site: "github.list-open-prs" }, fetchImpl);
  const calls = drainGithubCalls();
  assertEquals(calls.map((c) => c.cost), [null, 1, 4959]);
  assertEquals(calls.map((c) => c.rateLimited), [false, false, true]);
  assertEquals(calls.every((c) => c.pool === "core"), true);
});
