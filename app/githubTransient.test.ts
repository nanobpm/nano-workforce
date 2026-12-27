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

test("classify: gh GraphQL 'rate limit ALREADY exceeded' is a transient rate limit (#1252)", () => {
  const f = classifyGithubError(new Error("refs read failed: GraphQL: API rate limit already exceeded for user ID 1325943."));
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
    new Error("Get \"https://api.github.com/graphql\": dial tcp: lookup api.github.com on 127.0.0.53:53: no such host"),
    new Error("Post \"https://api.github.com/graphql\": dial tcp 140.82.112.6:443: connect: connection refused"),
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
  const a = await githubFetch(url, { site: "test.etag", headers: { authorization: "Bearer t" } }, fake);
  const b = await githubFetch(url, { site: "test.etag", headers: { authorization: "Bearer t" } }, fake);
  assertEquals(await a.json(), [{ id: 1 }]);
  assertEquals(b.status, 200);
  assertEquals(await b.json(), [{ id: 1 }]);
  assertEquals(seen, [null, '"v1"']);
  // A different token never shares the cached body.
  await githubFetch(url, { site: "test.etag", headers: { authorization: "Bearer other" } }, fake);
  assertEquals(seen[2], null);
});

test("budget: a 304 carrying a fresh Link header replaces the cached pagination metadata", async () => {
  resetGithubBudgetForTests();
  let n = 0;
  const fake = async () => {
    n++;
    if (n === 1) return new Response("[]", { status: 200, headers: { etag: '"v1"' } });
    return new Response(null, { status: 304, headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } });
  };
  const url = "https://api.github.com/repos/o/r/issues/1/timeline?per_page=100";
  await githubFetch(url, { site: "test.etag", headers: { authorization: "Bearer t" } }, fake);
  const b = await githubFetch(url, { site: "test.etag", headers: { authorization: "Bearer t" } }, fake);
  assertStringIncludes(b.headers.get("link") ?? "", 'rel="next"');
  const fake304NoLink = async () => new Response(null, { status: 304 });
  const c = await githubFetch(url, { site: "test.etag", headers: { authorization: "Bearer t" } }, fake304NoLink);
  assertStringIncludes(c.headers.get("link") ?? "", 'rel="next"');
});

test("budget: quota is recorded and polling stretches as the budget runs low", () => {
  resetGithubBudgetForTests();
  let reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(githubQuota().remaining, 4000);
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 60_000);
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "100", "x-ratelimit-reset": String(reset) }), NOW);
  const low = pollDelayForQuota(60_000, githubQuota(), NOW);
  assert(low > 60_000 * 5, `expected stretched interval, got ${low}`);
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 1_805_000);
  // 27 loops polling once a minute: when the remaining budget can't cover them until the reset, the
  // paced interval must keep total spend within what's left.
  // (A fresh window: within one window remaining never rises, so the refill rides a newer reset.)
  reset += 1;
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
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 1_806_000);
  resetGithubBudgetForTests();
});

test("pools: out-of-order responses never restore exhausted capacity (stale higher count / older window ignored)", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  // A late response from earlier in the SAME window carries a higher count: must not un-exhaust.
  recordGithubQuota(hdrs({ "x-ratelimit-remaining": "300", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(githubQuota().remaining, 0);
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 1_805_000);
  // A response from an OLDER window is stale and ignored entirely.
  recordGithubQuota(hdrs({ "x-ratelimit-remaining": "4999", "x-ratelimit-reset": String(reset - 3600) }), NOW);
  assertEquals(githubQuota().remaining, 0);
  assertEquals(githubQuota().resetAt?.getTime(), reset * 1000);
  // A NEWER window (a real reset) does refill.
  recordGithubQuota(hdrs({ "x-ratelimit-remaining": "4999", "x-ratelimit-reset": String(reset + 3600) }), NOW);
  assertEquals(githubQuota().remaining, 4999);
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
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 1_805_000);
  assertEquals(githubQuota(60_000, NOW).resource, "graphql");
  // Token mode: the x-ratelimit-resource header routes a response to its pool.
  resetGithubBudgetForTests();
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "graphql", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "core", "x-ratelimit-remaining": "4000", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 1_805_000);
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

// ── Round 3 (PR 1184 review) ───────────────────────────────────────────────

test("pacing: a quota-required wait is NOT truncated by maxMs (cost 81, 50 left, reset in 1h)", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 3600;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "131", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "50", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 3_605_000);
  // Budget-safe interval above maxMs is honoured too: 2 passes affordable over 1h -> 30 min. (A
  // newer window: within one window remaining never rises — out-of-order guard.)
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "162", "x-ratelimit-reset": String(reset + 1) }), NOW);
  assertEquals(pollDelayForQuota(60_000, githubQuota(), NOW), 1_800_500);
  resetGithubBudgetForTests();
});

test("retryAt: the quota reset applies only to an exhausted primary quota, not a 5xx / secondary limit", () => {
  const reset = String(Math.floor(NOW.getTime() / 1000) + 2700);
  const e502 = githubHttpError({ status: 502, statusText: "Bad Gateway", headers: hdrs({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": reset }) }, "", NOW);
  assertEquals(e502.retryAt, null);
  const sec = githubHttpError({ status: 403, statusText: "Forbidden", headers: hdrs({ "x-ratelimit-remaining": "4000", "x-ratelimit-reset": reset }) }, "You have exceeded a secondary rate limit", NOW);
  assertEquals(sec.retryAt, null);
  assert(transientRetryDelaySeconds(classifyGithubError(e502), 0, NOW, () => 0.5) <= 120);
  const prim = githubHttpError({ status: 403, statusText: "Forbidden", headers: hdrs({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }) }, "", NOW);
  assertEquals(prim.retryAt?.getTime(), Number(reset) * 1000);
  const ra = githubHttpError({ status: 403, statusText: "Forbidden", headers: hdrs({ "retry-after": "60", "x-ratelimit-remaining": "4000" }) }, "secondary rate limit", NOW);
  assertEquals(ra.retryAt?.getTime(), NOW.getTime() + 60_000);
});

test("classify: a gh CLI primary limit (no headers) uses the observed exhausted pool's reset", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(Date.now() / 1000) + 1800;
  recordGithubQuotaFromRateLimit({ resources: { graphql: { limit: 5000, remaining: 0, reset }, core: { limit: 5000, remaining: 4000, reset: reset + 99 } } });
  const f = classifyGithubError(new GithubReadError("gh: API rate limit exceeded for user ID 1. (HTTP 403)"));
  assertEquals(f.retryAt?.getTime(), reset * 1000);
  // A non-rate-limit failure never inherits the quota reset.
  assertEquals(classifyGithubError(new GithubReadError("HTTP 502 Bad Gateway")).retryAt, null);
  resetGithubBudgetForTests();
});

test("pools: a sampled-but-unused pool (search) never throttles polling", () => {
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuotaFromRateLimit({ resources: { core: { limit: 5000, remaining: 4000, reset }, graphql: { limit: 5000, remaining: 4000, reset }, search: { limit: 30, remaining: 0, reset } } }, NOW);
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 60_000);
  assertEquals(githubQuota(60_000, NOW).resource === "search", false);
  // ...but a pool a measured pass actually drew on does.
  resetGithubBudgetForTests();
  recordGithubQuotaFromRateLimit({ resources: { search: { limit: 30, remaining: 10, reset } } }, NOW);
  beginGithubQuotaPass();
  recordGithubQuotaFromRateLimit({ resources: { search: { limit: 30, remaining: 0, reset } } }, NOW);
  endGithubQuotaPass();
  assertEquals(pollDelayForQuotas(60_000, githubQuotaPools(), NOW), 1_805_000);
  resetGithubBudgetForTests();
});

test("classify: a mid-stream disconnect (TypeError: terminated, socket error in cause) is a transient network failure", async () => {
  const sock = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  const raw = new TypeError("terminated", { cause: sock });
  assertEquals(classifyGithubError(raw).transient, true);
  assertEquals(classifyGithubError(raw).cause, "network");
  // Through githubFetch's ETag body read.
  resetGithubBudgetForTests();
  const body = new ReadableStream({ pull(c) { c.error(raw); } });
  const fake = async () => new Response(body, { status: 200, headers: { etag: '"x"' } });
  let thrown: unknown;
  try {
    await githubFetch("https://api.github.com/x", { site: "test.stream" }, fake);
  } catch (e) {
    thrown = e;
  }
  assertEquals(classifyGithubError(thrown).cause, "network");
  resetGithubBudgetForTests();
});

test("pacing: the GitHub-stage gate defers only GitHub passes to the quota deadline", async () => {
  resetGithubBudgetForTests();
  const { githubPassDue, scheduleNextGithubPass } = await import("./githubTransient.ts");
  assertEquals(githubPassDue(NOW), true);
  scheduleNextGithubPass(1_805_000, NOW);
  assertEquals(githubPassDue(new Date(NOW.getTime() + 60_000)), false);
  assertEquals(githubPassDue(new Date(NOW.getTime() + 1_805_000)), true);
  resetGithubBudgetForTests();
  assertEquals(githubPassDue(new Date(NOW.getTime() + 60_000)), true);
});

test("review reserve (#1421): a pool too low to fund a full pass still funds the review sweep", async () => {
  const { fullPassDelayForQuotas, reviewSweepDue, markReviewSweep, reviewSweepReserve } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "500", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "300", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  assertEquals(reviewSweepReserve({ limit: 5000 }), 250);
  // 300 remaining minus the 250 reserve cannot fund a 200-cost full pass → full passes wait for reset…
  assertEquals(fullPassDelayForQuotas(60_000, githubQuotaPools(), NOW), 1_805_000);
  // …but the review sweep is still due every base tick from the reserve.
  assertEquals(reviewSweepDue(githubQuotaPools(), 60_000, NOW), true);
  markReviewSweep(NOW);
  assertEquals(reviewSweepDue(githubQuotaPools(), 60_000, new Date(NOW.getTime() + 30_000)), false);
  assertEquals(reviewSweepDue(githubQuotaPools(), 60_000, new Date(NOW.getTime() + 60_000)), true);
  // A genuinely exhausted pool funds nothing until its reset.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(reviewSweepDue(githubQuotaPools(), 60_000, new Date(NOW.getTime() + 60_000)), false);
  assertEquals(reviewSweepDue(githubQuotaPools(), 60_000, new Date(NOW.getTime() + 1_801_000)), true);
  resetGithubBudgetForTests();
});

test("full-pass admission (#1421): a due pass is deferred once review sweeps drain the pool to the reserve", async () => {
  const { fullPassFundable } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "1000", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "900", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  assertEquals(fullPassFundable(githubQuotaPools(), NOW), true);
  // Review-only sweeps spent the headroom down to the 250 reserve: the scheduled pass must not run.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "250", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(fullPassFundable(githubQuotaPools(), NOW), false);
  // After the window resets the stale observation no longer blocks.
  assertEquals(fullPassFundable(githubQuotaPools(), new Date(NOW.getTime() + 1_801_000)), true);
  resetGithubBudgetForTests();
});

test("full-pass admission (#1421): headroom above the reserve must cover the measured pass cost", async () => {
  const { fullPassFundable } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "1000", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "800", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  // 450 remaining - 250 reserve = 200 covers the 200-cost pass: admitted.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "450", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(fullPassFundable(githubQuotaPools(), NOW), true);
  // 300 remaining - 250 reserve = 50 < the 200-cost pass: deferred, though above the reserve.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "300", "x-ratelimit-reset": String(reset) }), NOW);
  assertEquals(fullPassFundable(githubQuotaPools(), NOW), false);
  resetGithubBudgetForTests();
});

test("review reserve (#1421): a consumed search pool carries no reserve, so it never starves full passes", async () => {
  const { fullPassFundable, fullPassDelayForQuotas, reviewSweepReserve } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  assertEquals(reviewSweepReserve({ resource: "search", limit: 30 }), 0);
  assertEquals(reviewSweepReserve({ resource: "core", limit: 5000 }), 250);
  const reset = Math.floor(NOW.getTime() / 1000) + 60;
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "search", "x-ratelimit-limit": "30", "x-ratelimit-remaining": "30", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "search", "x-ratelimit-limit": "30", "x-ratelimit-remaining": "28", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  // A freshly refilled search pool (next window) must fund the pass.
  const later = new Date(NOW.getTime() + 61_000);
  const nextReset = Math.floor(later.getTime() / 1000) + 60;
  recordGithubQuota(hdrs({ "x-ratelimit-resource": "search", "x-ratelimit-limit": "30", "x-ratelimit-remaining": "30", "x-ratelimit-reset": String(nextReset) }), later);
  assertEquals(fullPassFundable(githubQuotaPools(), later), true);
  assertEquals(fullPassDelayForQuotas(60_000, githubQuotaPools(), later), 60_000);
  resetGithubBudgetForTests();
});

test("review reserve (#1421): a measured pass cost above the spendable window budget never wedges full passes", async () => {
  const { fullPassFundable, fullPassDelayForQuotas } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "5000", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "200", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  // Successive refills: each new window is full (5000) yet only 4750 is spendable above the reserve,
  // below the measured 4800 cost. The pass must still be admitted and scheduled on every refill.
  for (let w = 1; w <= 3; w++) {
    const at = new Date(NOW.getTime() + w * 1_801_000);
    const nextReset = Math.floor(at.getTime() / 1000) + 3600;
    recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "5000", "x-ratelimit-reset": String(nextReset) }), at);
    assertEquals(fullPassFundable(githubQuotaPools(), at), true);
    // Paced as one fundable pass across the window, not "wait for reset" (unclamped: 3_605_000).
    assertEquals(fullPassDelayForQuotas(60_000, githubQuotaPools(), at), 3_600_000);
  }
  resetGithubBudgetForTests();
});

test("full-pass priority (#1421): a rolled quota window makes the deferred full pass due before any review sweep", async () => {
  const { githubPassDue, scheduleNextGithubPass, fullPassDelayForQuotas, fullPassFundable } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 1800;
  // A measured cost (4,800) above the spendable budget is clamped to 4,750 — a fresh window funds
  // exactly one pass, so a single review-sweep point spent first would leave it unfundable.
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "5000", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "200", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  scheduleNextGithubPass(fullPassDelayForQuotas(60_000, githubQuotaPools(), NOW), NOW);
  assertEquals(githubPassDue(new Date(NOW.getTime() + 60_000)), false);
  // Between the reset and the reset+5s deadline the full pass is ALREADY due, so the poll loop
  // admits it (fundable on the full window) instead of granting a review-only sweep first.
  const afterReset = new Date(reset * 1000 + 1000);
  assertEquals(githubPassDue(afterReset), true);
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "5000", "x-ratelimit-reset": String(reset + 3600) }), afterReset);
  assertEquals(fullPassFundable(githubQuotaPools(), afterReset), true);
  resetGithubBudgetForTests();
});

test("full-pass priority (#1421): an unrelated pool's reset never bypasses another pool's pacing", async () => {
  const { githubPassDue, scheduleNextGithubPass, fullPassDelayForQuotas } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const sec = (d: Date) => Math.floor(d.getTime() / 1000);
  const rec = (resource: string, limit: number, remaining: number, reset: number, at: Date) =>
    recordGithubQuota(hdrs({ "x-ratelimit-resource": resource, "x-ratelimit-limit": String(limit), "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(reset) }), at);
  const coreReset = sec(NOW) + 3600;
  const searchReset = sec(NOW) + 60;
  rec("core", 5000, 1200, coreReset, NOW);
  rec("search", 30, 30, searchReset, NOW);
  beginGithubQuotaPass();
  rec("core", 5000, 1000, coreReset, NOW); // measured core pass cost: 200
  rec("search", 30, 0, searchReset, NOW); // search consumed, resets in a minute
  endGithubQuotaPass();
  const delay = fullPassDelayForQuotas(60_000, githubQuotaPools(), NOW);
  scheduleNextGithubPass(delay, NOW);
  // (1000 - 250 reserve) / 200 = 3 passes over the hour: core paces the full pass ~20 minutes out.
  assert(delay >= 19 * 60_000, `core pacing expected ~20m, got ${delay}`);
  // The search pool resetting after a minute must NOT make the full pass due ahead of core's pacing.
  assertEquals(githubPassDue(new Date(searchReset * 1000 + 1000)), false);
  assertEquals(githubPassDue(new Date(NOW.getTime() + 10 * 60_000)), false);
  // Core's own deadline still holds.
  assertEquals(githubPassDue(new Date(NOW.getTime() + delay)), true);
  // Refill priority is retained: core itself rolling over makes the pass due before its old deadline.
  resetGithubBudgetForTests();
  rec("core", 5000, 5000, sec(NOW) + 600, NOW);
  beginGithubQuotaPass();
  rec("core", 5000, 300, sec(NOW) + 600, NOW);
  endGithubQuotaPass();
  scheduleNextGithubPass(fullPassDelayForQuotas(60_000, githubQuotaPools(), NOW), NOW);
  assertEquals(githubPassDue(new Date(NOW.getTime() + 601_000)), true);
  resetGithubBudgetForTests();
});

test("full-pass admission (#1421): offset core/graphql resets cannot starve the full pass beyond one window", async () => {
  const { admitFullPass, FULL_PASS_MAX_DEFERRAL_MS } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const sec = (d: Date) => Math.floor(d.getTime() / 1000);
  const rec = (resource: string, remaining: number, reset: number, at: Date) =>
    recordGithubQuota(hdrs({ "x-ratelimit-resource": resource, "x-ratelimit-limit": "5000", "x-ratelimit-remaining": String(remaining), "x-ratelimit-reset": String(reset) }), at);
  rec("core", 5000, sec(NOW) + 3600, NOW);
  rec("graphql", 5000, sec(NOW) + 1800, NOW);
  beginGithubQuotaPass();
  rec("core", 200, sec(NOW) + 3600, NOW);
  rec("graphql", 200, sec(NOW) + 1800, NOW);
  endGithubQuotaPass();
  // Staggered windows: whenever one pool has just refilled, review sweeps have spent the other.
  let admitted = false;
  let t = NOW.getTime();
  for (let i = 1; i <= 8 && !admitted; i++) {
    t += 30 * 60_000;
    const at = new Date(t);
    const fresh = i % 2 === 1 ? "graphql" : "core";
    const spent = fresh === "graphql" ? "core" : "graphql";
    rec(fresh, 5000, sec(at) + 3600, at);
    rec(spent, 4000, sec(at) + 1800, at);
    admitted = admitFullPass(githubQuotaPools(), at);
    if (!admitted) assert(t - NOW.getTime() - 30 * 60_000 < FULL_PASS_MAX_DEFERRAL_MS, "deferred beyond the bound");
  }
  assert(admitted, "full pass never admitted under offset resets");
  resetGithubBudgetForTests();
});

test("full-pass admission (#1421): the deferral bound never admits a pass against an exhausted pool", async () => {
  const { admitFullPass, FULL_PASS_MAX_DEFERRAL_MS } = await import("./githubTransient.ts");
  resetGithubBudgetForTests();
  const reset = Math.floor(NOW.getTime() / 1000) + 7200;
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "1000", "x-ratelimit-reset": String(reset) }), NOW);
  beginGithubQuotaPass();
  recordGithubQuota(hdrs({ "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), NOW);
  endGithubQuotaPass();
  assertEquals(admitFullPass(githubQuotaPools(), NOW), false);
  assertEquals(admitFullPass(githubQuotaPools(), new Date(NOW.getTime() + FULL_PASS_MAX_DEFERRAL_MS + 1)), false);
  resetGithubBudgetForTests();
});
