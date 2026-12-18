// Issue #1345: the Velocity tab carries a GitHub quota section — attributed (nwf / agents) vs
// unattributed spend with its stated coverage — drawn by the shared line-chart module from the ONE
// canonical `getGithubUsage` read.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { flushGithubCalls, githubUsageSummary, ingestAgentCalls, recordGithubCall, recordRateLimitSamples, resetGithubUsageForTests } from "../app/githubUsage.ts";
import { coverageText, githubQuotaUrl, renderGithubQuota } from "../pages/velocity/github-quota.js";
import { githubUsageDb } from "./githubUsageDb.ts";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));
const JS = readFileSync(`${ROOT}pages/velocity/github-quota.js`, "utf8");

const T0 = Date.parse("2026-12-15T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function seededSummary() {
  const db = githubUsageDb();
  const rl = (used: number) => ({ resources: { graphql: { limit: 5000, used, remaining: 5000 - used, reset: 9e9 } } });
  recordRateLimitSamples(db, rl(100), iso(T0));
  recordRateLimitSamples(db, rl(5000), iso(T0 + 40 * 60_000));
  resetGithubUsageForTests();
  recordGithubCall({ ts: iso(T0 + 60_000), site: "poller>reviews:github.fetch-review-threads", pool: "graphql", transport: "gh", status: 0, rateLimited: false, cost: 40 });
  flushGithubCalls(db);
  ingestAgentCalls(db, [
    { ts: iso(T0 + 120_000), host: "merlin", worker: "w", jobType: "senior:feature", command: "pr view", pool: "graphql", exitCode: 1, rateLimited: true, durationMs: 5, cost: 60 },
  ]);
  return githubUsageSummary(db, { since: "24h", nowMs: T0 + 2 * 3_600_000 });
}

test("the Velocity tab adds the GitHub quota App View after capacity", () => {
  const ids = PAGE.nodes.map((n: { id: string }) => n.id);
  assert(ids.indexOf("capacity") < ids.indexOf("github-quota"));
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "github-quota");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/github-quota.html");
});

test("the quota section shares the one line-chart module and reads the module-anchored door", () => {
  assert(JS.includes('from "./chart.js"'));
  assert(!/<polyline/.test(JS));
  const m = JS.match(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/);
  assert(m);
  assertEquals(new URL(m[1] ?? "", "http://studio:8080/console/app-view/Workforce/velocity/github-quota.js").href, "http://studio:8080/console/app-view/Workforce/app/api/github-usage");
  assertEquals(githubQuotaUrl("http://x/app/api/github-usage", { since: "7d", pool: "core" }), "http://x/app/api/github-usage?since=7d&pool=core");
});

test("renderGithubQuota shows attributed vs unattributed spend with its stated coverage", () => {
  const s = seededSummary();
  const html = renderGithubQuota(s);
  for (const label of ["pool points used", "nwf (", "agents (", "unattributed (", "uncosted calls"]) assert(html.includes(label), `tile ${label}`);
  assert(html.includes("Pool samples cover"), "coverage is stated");
  assert(html.includes("Unsampled time is unknown, not zero."));
  assert(html.includes("poller&gt;reviews:github.fetch-review-threads"), "nwf by site");
  assert(html.includes("Agents by command") && html.includes("pr view"));
  assert(html.includes("hit 0 remaining"), "exhausted hour alert");
  assert(html.includes("<svg"), "chart drawn");
  assertEquals(s.totals.unattributed, 4900 - 100);
});

test("coverageText states partial coverage and an empty range", () => {
  assertEquals(coverageText({ sampledMinutes: 30, rangeMinutes: 60, firstSampleAt: "2026-12-15T10:30:00.000Z" }), "Pool samples cover 50% of this range since 2026-12-15 10:30 UTC. Unsampled time is unknown, not zero.");
  assertEquals(coverageText(null), "No coverage.");
});

test("renderGithubQuota with no samples says so", () => {
  const html = renderGithubQuota({ since: "24h", pool: "graphql", pools: ["core", "graphql"], totals: {}, coverage: { sampledMinutes: 0, rangeMinutes: 1440, firstSampleAt: null }, series: [] });
  assert(html.includes("No GitHub quota samples recorded"));
});

test("renderGithubQuota draws the pool limit as its own series, even without point markers", () => {
  const series = Array.from({ length: 72 }, (_, i) => ({ t: new Date(Date.UTC(2026, 11, 1, i)).toISOString(), coveredMinutes: 60, used: 10, limit: 5000, nwf: 1, agent: 1, unattributed: 8, calls: 1, uncostedCalls: 0 }));
  const html = renderGithubQuota({ since: "7d", source: "hourly", pool: "graphql", pools: ["graphql"], totals: {}, coverage: { sampledMinutes: 0, rangeMinutes: 1, firstSampleAt: null }, series });
  assert(html.includes('<polyline class="line limit" data-series="limit"'));
  assert(!html.includes("<circle"));
});
