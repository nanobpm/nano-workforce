// Issue #1183 — transient GitHub read failures back off and retry instead of escalating, and the
// token budget is spent frugally (ETag conditional requests, quota-paced polling).
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals, assertStringIncludes } from "#test-assert";
import {
  classifyGithubError,
  GithubReadError,
  githubFetch,
  githubHttpError,
  beginGithubQuotaPass,
  endGithubQuotaPass,
  githubHttpErrorFrom,
  githubQuota,
  githubQuotaPools,
  pollDelayForQuotas,
  throwOnGraphqlErrors,
  pollDelayForQuota,
  recordGithubQuota,
  recordGithubQuotaFromRateLimit,
  resetGithubBudgetForTests,
  transientRetryDelaySeconds,
} from "./githubTransient.ts";

const NOW = new Date("2026-12-08T00:31:00Z");
const hdrs = (h: Record<string, string>) => new Headers(h);

// ── Classifier ──────────────────────────────────────────────────────────────

test("classify: gh primary rate-limit 403 is transient", () => {
  const f = classifyGithubError(new GithubReadError("gh: API rate limit exceeded for user ID 406975. (HTTP 403)"));
  assertEquals(f.transient, true);
  assertEquals(f.cause, "rate-limit");
});

test("classify: secondary rate limit is transient", () => {
  const f = classifyGithubError(new Error("You have exceeded a secondary rate limit. Please wait a few minutes (HTTP 403)"));
  assertEquals(f.transient, true);
  assertEquals(f.cause, "secondary-rate-limit");
});

test("classify: token 403 with x-ratelimit-remaining 0 is a rate limit carrying the reset time", () => {
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  const err = githubHttpError(
    { status: 403, statusText: "Forbidden", headers: hdrs({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }) },
    "",
    NOW,
  );
  const f = classifyGithubError(err);
  assertEquals(f.cause, "rate-limit");
  assertEquals(f.retryAt?.getTime(), reset * 1000);
});

test("classify: 429 with retry-after is transient with the retry-after instant", () => {
  const err = githubHttpError({ status: 429, statusText: "Too Many Requests", headers: hdrs({ "retry-after": "120" }) }, "", NOW);
  const f = classifyGithubError(err);
  assertEquals(f.transient, true);
  assertEquals(f.retryAt?.getTime(), NOW.getTime() + 120_000);
});

test("classify: 5xx, network errors and timeouts are transient", () => {
  for (const e of [
    githubHttpError({ status: 502, statusText: "Bad Gateway", headers: hdrs({}) }),
    new Error("HTTP 503: Service Unavailable (https://api.github.com/graphql)"),
    new GithubReadError("github fetch failed: ECONNRESET"),
    new GithubReadError("killed", { timedOut: true }),
    new Error("Post \"https://api.github.com/graphql\": context deadline exceeded"),
  ]) {
    assertEquals(classifyGithubError(e).transient, true, String(e));
  }
});

test("classify: 404, non-rate-limit auth and malformed output are permanent", () => {
  assertEquals(classifyGithubError(githubHttpError({ status: 404, statusText: "Not Found", headers: hdrs({}) })).cause, "not-found");
  assertEquals(classifyGithubError(new Error("HTTP 401: Bad credentials")).cause, "auth");
  assertEquals(
    classifyGithubError(githubHttpError({ status: 403, statusText: "Forbidden", headers: hdrs({ "x-ratelimit-remaining": "4000" }) }, "Resource not accessible by integration")).cause,
    "auth",
  );
  assertEquals(classifyGithubError(new SyntaxError("Unexpected token < in JSON")).transient, false);
  assertEquals(classifyGithubError(new Error("unknown flag: --slurp")).transient, false);
});

test("retry delay: waits for the reset (plus margin), else bounded exponential backoff", () => {
  const reset = { transient: true, cause: "rate-limit" as const, retryAt: new Date(NOW.getTime() + 600_000), detail: "" };
  assertEquals(transientRetryDelaySeconds(reset, 0, NOW), 605);
  const noReset = { ...reset, retryAt: null };
  assertEquals(transientRetryDelaySeconds(noReset, 0, NOW, () => 0.5), 60);
  assertEquals(transientRetryDelaySeconds(noReset, 2, NOW, () => 0.5), 240);
  // Clamped: never longer than an hour, never a hot loop.
  assertEquals(transientRetryDelaySeconds({ ...reset, retryAt: new Date(NOW.getTime() + 9e6) }, 0, NOW), 3600);
  assertEquals(transientRetryDelaySeconds({ ...reset, retryAt: new Date(NOW.getTime() - 9e6) }, 0, NOW), 30);
});

// ── Token budget ────────────────────────────────────────────────────────────

test("budget: an unchanged GET is served from the ETag cache via a free 304", async () => {
  resetGithubBudgetForTests();
  const seen: (string | null)[] = [];
  const fake = async (_url: string, init?: RequestInit) => {
    const inm = new Headers(init?.headers).get("if-none-match");
    seen.push(inm);
    if (inm === '"v1"') return new Response(null, { status: 304, headers: { "x-ratelimit-remaining": "4999" } });
    return new Response('[{"id":1}]', { status: 200, headers: { etag: '"v1"', "x-ratelimit-remaining": "4999" } });
  };
  const url = "https://api.github.com/repos/o/r/pulls/1/reviews?per_page=100";
  const a = await githubFetch(url, { headers: { authorization: "Bearer t" } }, fake);
  const b = await githubFetch(url, { headers: { authorization: "Bearer t" } }, fake);
  assertEquals(await a.json(), [{ id: 1 }]);
  assertEquals(b.status, 200);
  assertEquals(await b.json(), [{ id: 1 }]);
  assertEquals(seen, [null, '"v1"']);
  // A different token never shares the cached body.
  await githubFetch(url, { headers: { authorization: "Bearer other" } }, fake);
  assertEquals(seen[2], null);
});

test("budget: quota is recorded and polling stretches as the budget runs low", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(githubQuota().remaining, 4000);
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 60_000);
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "100", "x-ratelimit-reset": String(reset) }), NOW);
  const low = pollDelayForQuota(60_000, githubQuota(), NOW);
  assert(low > 60_000 * 5, `expected stretched interval, got ${low}`);
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 15 * 60_000);
  // 27 loops polling once a minute: when the remaining budget can't cover them until the reset, the
  // paced interval must keep total spend within what's left.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "500", "x-ratelimit-reset": String(reset) }), NOW);
  // 27 PRs × 3 REST reads each = 81 charged requests per pass, MEASURED rather than assumed.
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "419", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  assertEquals(githubQuota().passCost, 81);
  const paced = pollDelayForQuota(60_000, githubQuota(), NOW);
  const passesUntilReset = Math.floor(1_800_000 / paced);
  assert(passesUntilReset * 81 <= 419, `${passesUntilReset} passes × 81 overspend 419`);
  // When the remaining budget cannot fund one more pass, wait for the reset.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "50", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 15 * 60_000);
  resetGithubBudgetForTests();
});

// ── Guard: every GitHub read path goes through the shared classifier surface ─

test("guard: app/github.ts routes every REST/GraphQL call through githubFetch and githubHttpError", () => {
  const src = readFileSync(new URL("./github.ts", import.meta.url), "utf8");
  assertEquals(/[^A-Za-z]fetch\(/.test(src.replace(/githubFetch\(/g, "")), false, "raw fetch( in app/github.ts — use githubFetch");
  assertEquals(/throw new Error\(`github \$\{r\.status\}/.test(src), false, "ad-hoc HTTP error — use githubHttpError");
  assertStringIncludes(src, "new GithubReadError(");
});

test("guard: workers never call GitHub directly — they go through app/ readers", () => {
  const root = new URL("../workers/", import.meta.url);
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    let src: string;
    try {
      src = readFileSync(new URL(`${dir.name}/worker.ts`, root), "utf8");
    } catch {
      continue;
    }
    if (!/api\.github\.com/.test(src)) continue;
    assertStringIncludes(src, "githubFetch", `workers/${dir.name}/worker.ts calls api.github.com without githubFetch`);
  }
});

test("budget: gh-transport quota feed (`gh api rate_limit` body) drives poll pacing", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuotaFromRateLimit({ resources: { core: { limit: 5000, remaining: 100, reset } } }, NOW);
  assertEquals(githubQuota().remaining, 100);
  assert(pollDelayForQuota(60_000, githubQuota(), NOW) > 60_000 * 5);
  // Malformed bodies leave the last observation untouched.
  recordGithubQuotaFromRateLimit({ resources: {} }, NOW);
  recordGithubQuotaFromRateLimit(null, NOW);
  recordGithubQuotaFromRateLimit({ resources: { core: { remaining: "x" } } }, NOW);
  assertEquals(githubQuota().remaining, 100);
  resetGithubBudgetForTests();
});

test("pools: REST core and GraphQL are tracked separately; healthy core cannot mask exhausted graphql", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuotaFromRateLimit({ resources: { core: { limit: 5000, remaining: 4000, reset }, graphql: { limit: 5000, remaining: 0, reset } } }, NOW);
  assertEquals(githubQuotaPools().length, 2);
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 15 * 60_000);
  assertEquals(githubQuota(60_000, NOW).resource, "graphql");
  // Token mode: the x-ratelimit-resource header routes a response to its pool.
  resetGithubBudgetForTests();
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 15 * 60_000);
  resetGithubBudgetForTests();
});

test("classifier: textual CLI 429, native abort and GraphQL RATE_LIMITED are transient", () => {
  assertEquals(classifyGithubError(new Error("HTTP 429: Too Many Requests (https://api.github.com/graphql)")).cause, "rate-limit");
  const abort = new Error("The operation was aborted.");
  abort.name = "AbortError";
  assertEquals(classifyGithubError(abort).cause, "timeout");
  const timeout = new Error("signal timed out");
  timeout.name = "TimeoutError";
  assertEquals(classifyGithubError(timeout).transient, true);
  let thrown: unknown = null;
  try {
    throwOnGraphqlErrors({ data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for user" }] });
  } catch (e) {
    thrown = e;
  }
  assert(thrown instanceof GithubReadError);
  assertEquals(classifyGithubError(thrown).cause, "rate-limit");
  // A payload without errors passes through.
  throwOnGraphqlErrors({ data: {} });
});

test("githubHttpErrorFrom: a secondary-limit 403 with healthy primary quota is transient (body consumed)", async () => {
  const r = new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
    status: 403,
    statusText: "Forbidden",
    headers: { "x-ratelimit-remaining": "4000" },
  });
  const f = classifyGithubError(await githubHttpErrorFrom(r));
  assertEquals(f.cause, "secondary-rate-limit");
  assertEquals(f.transient, true);
});

test("guard: issuePrLink routes its GitHub HTTP through githubFetch and githubHttpErrorFrom", () => {
  const src = readFileSync(new URL("./issuePrLink.ts", import.meta.url), "utf8");
  assertEquals(/[^A-Za-z]fetch\(/.test(src.replace(/githubFetch\(/g, "")), false, "raw fetch( in app/issuePrLink.ts");
  assertEquals(/new Error\(`github \$\{r\.status\}/.test(src), false, "ad-hoc HTTP error in app/issuePrLink.ts");
});
