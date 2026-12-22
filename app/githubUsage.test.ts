// Tests for GitHub quota observability (issue #1345): site labels, cost extraction, pool sampling,
// agent ingest validation, rollup + retention, and the summary's attribution and coverage.
import { test } from "node:test";
import { assert, assertEquals, assertThrows } from "#test-assert";
import { githubUsageDb } from "../test/githubUsageDb.ts";
import {
  attributedSite,
  drainGithubCalls,
  flushGithubCalls,
  ghCommandClass,
  ghCommandPool,
  githubUsageSummary,
  graphqlCostOf,
  graphqlCostOfText,
  ingestAgentCalls,
  parseGithubUsageRange,
  poolWindow,
  pruneGithubUsage,
  recordGithubCall,
  recordRateLimitSamples,
  requireSite,
  resetGithubUsageForTests,
  rollupGithubUsage,
  usedDelta,
  validateAgentCall,
  withGithubStage,
  withRateLimitCost,
} from "./githubUsage.ts";

const H = 3_600_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

function rateBody(pools: Record<string, { limit: number; used: number; reset: number }>) {
  const resources: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(pools)) resources[k] = { limit: v.limit, used: v.used, remaining: v.limit - v.used, reset: v.reset };
  return { resources };
}

function agent(over: Record<string, unknown> = {}) {
  return {
    ts: iso(T0 + 10 * 60_000),
    host: "merlin",
    worker: "w1",
    jobType: "senior:feature",
    command: "pr view",
    pool: "graphql",
    exitCode: 0,
    rateLimited: false,
    durationMs: 120,
    cost: 1,
    ...over,
  };
}

test("requireSite: a call without a site label throws (no default)", () => {
  assertThrows(() => requireSite(undefined));
  assertThrows(() => requireSite(""));
  assertThrows(() => requireSite("Has Spaces"));
  assertEquals(requireSite("github.fetch-pr-meta"), "github.fetch-pr-meta");
});

test("withGithubStage prefixes the calling stage onto the site", async () => {
  assertEquals(attributedSite("github.x"), "github.x");
  await withGithubStage("poller", () =>
    withGithubStage("reviews", async () => {
      await Promise.resolve();
      assertEquals(attributedSite("github.x"), "poller>reviews:github.x");
    }),
  );
});

test("withRateLimitCost selects rateLimit{cost} in queries, leaves mutations alone, is idempotent", () => {
  const q = "query($o:String!,$r:String!){repository(owner:$o,name:$r){id}}";
  const w = withRateLimitCost(q);
  assertEquals(w, "query($o:String!,$r:String!){rateLimit{cost} repository(owner:$o,name:$r){id}}");
  assertEquals(withRateLimitCost(w), w);
  assertEquals(withRateLimitCost("{viewer{login}}"), "{rateLimit{cost} viewer{login}}");
  const m = "mutation($id:ID!){x(input:{id:$id}){y}}";
  assertEquals(withRateLimitCost(m), m);
});

test("nwf's own GraphQL queries select rateLimit{cost}", async () => {
  const gh = await import("./github.ts");
  assert(gh.CHECK_EVENTS_QUERY.includes("rateLimit{cost}"));
  const src = (await import("node:fs")).readFileSync(new URL("./github.ts", import.meta.url), "utf8");
  // Every `query(` literal in nwf's GraphQL readers is wrapped (mutations excepted).
  for (const file of ["./github.ts", "./unmanagedPrs.ts"]) {
    const src = (await import("node:fs")).readFileSync(new URL(file, import.meta.url), "utf8");
    const hits = [...src.matchAll(/"query\(\$/g)];
    assert(hits.length > 0);
    for (const m of hits) assert(src.slice(Math.max(0, (m.index ?? 0) - 40), m.index).includes("withRateLimitCost("), `${file}: unwrapped query at ${m.index}`);
  }
});

test("shared GraphQL transports wrap every query with withRateLimitCost before branching", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("./github.ts", import.meta.url), "utf8");
  for (const entry of ["export function snapshotGraphqlPost(", "async function strictGraphql("]) {
    const at = src.indexOf(entry);
    assert(at !== -1, entry);
    const body = src.slice(at, at + 1200);
    assert(/const query = withRateLimitCost\(rawQuery\);/.test(body), `${entry} does not cost its queries`);
  }
});

test("ghGraphqlCost strips `gh api -i` headers before reading rateLimit.cost", async () => {
  const { ghGraphqlCost } = await import("./github.ts");
  const body = '{"data":{"rateLimit":{"cost":4}}}';
  const included = `HTTP/2.0 200 OK\r\nX-Ratelimit-Used: 9\r\n\r\n${body}`;
  assertEquals(ghGraphqlCost(["api", "graphql", "-i", "-f", "query=q"], included), 4);
  assertEquals(ghGraphqlCost(["api", "graphql", "--include"], included), 4);
  assertEquals(ghGraphqlCost(["api", "graphql", "-f", "query=q"], body), 4);
});

test("graphqlCostOf reads data.rateLimit.cost (one object or a slurped page array)", () => {
  assertEquals(graphqlCostOf({ data: { rateLimit: { cost: 3 } } }), 3);
  assertEquals(graphqlCostOf([{ data: { rateLimit: { cost: 1 } } }, { data: { rateLimit: { cost: 2 } } }]), 3);
  assertEquals(graphqlCostOf({ data: {} }), null);
  assertEquals(graphqlCostOfText("not json rateLimit"), null);
  assertEquals(graphqlCostOfText('{"data":{"rateLimit":{"cost":1}}}'), 1);
});

test("usedDelta: the x-ratelimit-used delta within one reset window; null at a window start", () => {
  resetGithubUsageForTests();
  assertEquals(usedDelta("core", "10", "100"), null);
  assertEquals(usedDelta("core", "12", "100"), 2);
  assertEquals(usedDelta("core", "1", "200"), null);
  assertEquals(usedDelta("core", null, "200"), null);
});

test("command classes are normalised, never raw args", () => {
  assertEquals(ghCommandClass(["pr", "view", "12", "--repo", "o/r"]), "pr view");
  assertEquals(ghCommandClass(["api", "graphql", "-f", "query=..."]), "api graphql");
  assertEquals(ghCommandClass(["api", "repos/o/r/pulls"]), "api rest");
  assertEquals(ghCommandPool("api rest"), "core");
  assertEquals(ghCommandPool("pr view"), "graphql");
});

test("recordGithubCall buffers per call; flush persists one row per call", () => {
  resetGithubUsageForTests();
  const db = githubUsageDb();
  recordGithubCall({ ts: iso(T0), site: "github.a", pool: "graphql", transport: "gh", status: 0, rateLimited: false, cost: 1 });
  recordGithubCall({ ts: iso(T0), site: "poller:github.b", pool: "core", transport: "token", status: 200, rateLimited: false, cost: null });
  assertThrows(() => recordGithubCall({ ts: iso(T0), site: "", pool: "core", transport: "token", status: 200, rateLimited: false, cost: null }));
  assertEquals(flushGithubCalls(db), 2);
  assertEquals(drainGithubCalls().length, 0);
  const rows = db.all<{ key: string; source: string; cost: number | null }>("SELECT key, source, cost FROM github_calls ORDER BY id");
  assertEquals(rows.map((r) => [r.source, r.key, r.cost]), [
    ["nwf", "github.a", 1],
    ["nwf", "poller:github.b", null],
  ]);
});

test("recordRateLimitSamples stores graphql + core change-only", () => {
  const db = githubUsageDb();
  const body = rateBody({ core: { limit: 5000, used: 10, reset: 1000 }, graphql: { limit: 5000, used: 20, reset: 1000 }, search: { limit: 30, used: 0, reset: 1000 } });
  assertEquals(recordRateLimitSamples(db, body, iso(T0)), 2);
  assertEquals(recordRateLimitSamples(db, body, iso(T0 + 60_000)), 0);
  assertEquals(recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 25, reset: 1000 } }), iso(T0 + 120_000)), 1);
  assertEquals(recordRateLimitSamples(db, { nope: 1 }, iso(T0)), 0);
});

test("poolWindow sums used increases, treats a reset as fresh spend, and states coverage", () => {
  const s = (t: number, used: number, reset: string, remaining = 5000 - used) => ({ pool: "graphql", sampled_at: iso(t), rate_limit: 5000, used, remaining, reset_at: reset });
  const w = poolWindow("graphql", [s(T0 - 60_000, 100, "A"), s(T0 + 10 * 60_000, 150, "A"), s(T0 + 40 * 60_000, 30, "B"), s(T0 + 50 * 60_000, 5000, "B", 0)], T0, T0 + H);
  assertEquals(w.used, 50 + 30 + 4970);
  assertEquals(w.coveredMinutes, 60);
  assertEquals(w.exhausted, true);
  // No sample before the window: coverage starts at the first sample, its level is not counted.
  const late = poolWindow("graphql", [s(T0 + 30 * 60_000, 100, "A"), s(T0 + 45 * 60_000, 110, "A")], T0, T0 + H);
  assertEquals(late.used, 10);
  assertEquals(late.coveredMinutes, 30);
  assertEquals(poolWindow("graphql", [], T0, T0 + H).coveredMinutes, 0);
});

test("ingest: a bad record is rejected by index without breaking the batch", () => {
  const db = githubUsageDb();
  const r = ingestAgentCalls(db, [agent(), agent({ command: "pr view 12 --repo o/r" }), "x", agent({ exitCode: 1.5 }), agent({ cost: -1 }), agent({ ts: "nope" }), agent({ host: "" }), agent({ jobKey: 7 })]);
  assertEquals(r.accepted, 1);
  assertEquals(r.rejected.map((x) => x.index), [1, 2, 3, 4, 5, 6, 7]);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_calls WHERE source = 'agent'")[0]?.n, 1);
  assert(validateAgentCall(agent({ cost: undefined })).ok);
});

test("summary: pool burn split into nwf, agents and unattributed, with coverage", () => {
  const db = githubUsageDb();
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 100, reset: 9e9 } }), iso(T0));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 130, reset: 9e9 } }), iso(T0 + 30 * 60_000));
  resetGithubUsageForTests();
  recordGithubCall({ ts: iso(T0 + 5 * 60_000), site: "poller>reviews:github.fetch-review-threads", pool: "graphql", transport: "gh", status: 0, rateLimited: false, cost: 10 });
  recordGithubCall({ ts: iso(T0 + 6 * 60_000), site: "github.fetch-pr-meta", pool: "graphql", transport: "gh", status: 0, rateLimited: false, cost: null });
  flushGithubCalls(db);
  ingestAgentCalls(db, [agent({ cost: 5 }), agent({ command: "api graphql", cost: 3, host: "agents-vm", rateLimited: true })]);
  const s = githubUsageSummary(db, { since: "24h", nowMs: T0 + H });
  assertEquals(s.pool, "graphql");
  assertEquals(s.totals.used, 30);
  assertEquals(s.totals.nwf, 10);
  assertEquals(s.totals.agent, 8);
  assertEquals(s.totals.unattributed, 12);
  assertEquals(s.totals.calls, 4);
  assertEquals(s.totals.uncostedCalls, 1);
  assertEquals(s.coverage.sampledMinutes, 60);
  assertEquals(s.coverage.rangeMinutes, 24 * 60);
  assertEquals(s.coverage.firstSampleAt, iso(T0));
  assertEquals(s.breakdown.nwfBySite[0]?.key, "poller>reviews:github.fetch-review-threads");
  assertEquals(s.breakdown.agentByCommand.map((k) => k.key), ["pr view", "api graphql"]);
  assertEquals(s.breakdown.agentByHost.map((k) => k.key).sort(), ["agents-vm", "merlin"]);
  assertEquals(s.topSpenders[0]?.key, "nwf: poller>reviews:github.fetch-review-threads");
  assertEquals(s.alerts.length, 1);
  assertEquals(s.alerts[0]?.rateLimitedCalls, 1);
  assertEquals(parseGithubUsageRange("1y"), null);
});

test("rollup folds complete hours idempotently; the hourly summary matches the raw one", () => {
  const db = githubUsageDb();
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 100, reset: 9e9 } }), iso(T0));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 160, reset: 9e9 } }), iso(T0 + H + 60_000));
  ingestAgentCalls(db, [agent({ cost: 7 }), agent({ ts: iso(T0 + H + 30_000), cost: 2 })]);
  const now = T0 + 2 * H + 5 * 60_000;
  const r1 = rollupGithubUsage(db, now);
  assertEquals(r1.hours, 2);
  assertEquals(r1.deferred, false);
  // A repeat pass re-folds the recent window (late records) without double counting.
  assertEquals(rollupGithubUsage(db, now).hours, 2);
  const hourly = githubUsageSummary(db, { since: "7d", nowMs: now });
  assertEquals(hourly.source, "hourly");
  assertEquals(hourly.totals.used, 60);
  assertEquals(hourly.totals.agent, 9);
  assertEquals(hourly.series.length, 2);
  // Catch-up after downtime: a later run folds only the newly complete hours.
  assertEquals(rollupGithubUsage(db, now + 3 * H).hours, 3);
});

test("rollup defers while another transaction is open on the connection", () => {
  const db = githubUsageDb();
  ingestAgentCalls(db, [agent()]);
  db.run("BEGIN");
  assertEquals(rollupGithubUsage(db, T0 + 2 * H).deferred, true);
  db.run("ROLLBACK");
});

test("retention: raw rows go after 48h (keeping each pool's carried-in sample), hourly after a year", () => {
  const db = githubUsageDb();
  const now = T0 + 400 * 24 * H;
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 1, reset: 1 } }), iso(now - 72 * H));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 2, reset: 1 } }), iso(now - 60 * H));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 3, reset: 1 } }), iso(now - H));
  ingestAgentCalls(db, [agent({ ts: iso(now - 72 * H) }), agent({ ts: iso(now - H) })]);
  db.run("INSERT INTO github_usage_hourly (id, pool, source, key, host, job_type, hour, calls, costed_calls, cost, rate_limited_calls, updated_at) VALUES ('old', 'graphql', 'agent', 'pr view', '', '', ?, 1, 1, 1, 0, ?)", [iso(T0), iso(T0)]);
  pruneGithubUsage(db, now);
  assertEquals(db.all<{ used: number }>("SELECT used FROM github_rate_samples ORDER BY id").map((r) => r.used), [2, 3]);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_calls")[0]?.n, 1);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_usage_hourly")[0]?.n, 0);
});

test("poolWindow: a carried-in sample covers nothing past its reset (downtime stays unknown)", () => {
  const s = (t: number, used: number, reset: number) => ({ pool: "graphql", sampled_at: iso(t), rate_limit: 5000, used, remaining: 5000 - used, reset_at: iso(reset) });
  // Sampled exhausted at 10:59 (window resets 11:00); the app was down for the next hour.
  const w = poolWindow("graphql", [s(T0 - 60_000, 5000, T0)], T0, T0 + H);
  assertEquals(w.coveredMinutes, 0);
  assertEquals(w.exhausted, false);
  // Within one window, coverage runs only until the sample's reset.
  assertEquals(poolWindow("graphql", [s(T0 + 10 * 60_000, 5, T0 + 30 * 60_000)], T0, T0 + H).coveredMinutes, 20);
});

test("rollup re-folds recent hours so late records are counted", () => {
  const db = githubUsageDb();
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 100, reset: (T0 + 10 * H) / 1000 } }), iso(T0));
  rollupGithubUsage(db, T0 + H + 60_000);
  ingestAgentCalls(db, [agent({ ts: iso(T0 + 59 * 60_000), cost: 7 })]);
  rollupGithubUsage(db, T0 + H + 2 * 60_000);
  const s = githubUsageSummary(db, { since: "7d", nowMs: T0 + 2 * H });
  assertEquals(s.totals.agent, 7);
});

test("summary: hourly alerts cover a rate-limited pool absent from the sampled pools; first coverage from rollups", () => {
  const db = githubUsageDb();
  recordRateLimitSamples(db, rateBody({ core: { limit: 5000, used: 10, reset: (T0 + 10 * H) / 1000 } }), iso(T0));
  ingestAgentCalls(db, [agent({ pool: "search", rateLimited: true })]);
  rollupGithubUsage(db, T0 + 2 * H);
  // Raw samples pruned (only the carried-in core row stays), the rollup keeps the history.
  db.run("DELETE FROM github_rate_samples");
  recordRateLimitSamples(db, rateBody({ core: { limit: 5000, used: 10, reset: (T0 + 99 * H) / 1000 } }), iso(T0 + 50 * H));
  const s = githubUsageSummary(db, { since: "7d", nowMs: T0 + 51 * H, pool: "core" });
  assertEquals(s.alerts.map((a) => a.pool), ["search"]);
  assertEquals(s.coverage.firstSampleAt, iso(T0));
});

test("summary: unattributed is attributed per snapshot — calls offset only their own interval's burn (#1410)", () => {
  const db = githubUsageDb();
  const reset = (T0 + 10 * H) / 1000;
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 100, reset } }), iso(T0));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 120, reset } }), iso(T0 + 20 * 60_000));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 121, reset } }), iso(T0 + 40 * 60_000));
  // 20 points burnt in (00:00, 00:20] with no call; a 20-point call stamped in (00:20, 00:40] that
  // burnt 1. Merged per hour, the call would "explain" the earlier burn (unattributed 1).
  ingestAgentCalls(db, [agent({ ts: iso(T0 + 30 * 60_000), cost: 20 })]);
  const s = githubUsageSummary(db, { since: "24h", nowMs: T0 + H });
  assertEquals(s.totals.used, 21);
  assertEquals(s.totals.agent, 20);
  assertEquals(s.totals.unattributed, 20);
  assertEquals(s.series[0]?.unattributed, 20);
  // The rollup stores the same per-snapshot figure, so the hourly read agrees.
  rollupGithubUsage(db, T0 + H + 60_000);
  assertEquals(githubUsageSummary(db, { since: "7d", nowMs: T0 + H + 60_000 }).totals.unattributed, 20);
});

test("poolWindow: per-snapshot unattributed clamps each interval at 0", () => {
  const s = (t: number, used: number) => ({ pool: "graphql", sampled_at: iso(t), rate_limit: 5000, used, remaining: 5000 - used, reset_at: "A" });
  const calls = [
    { ts: iso(T0 + 5 * 60_000), cost: 50 },
    { ts: iso(T0 + 15 * 60_000), cost: 2 },
  ];
  const w = poolWindow("graphql", [s(T0, 0), s(T0 + 10 * 60_000, 10), s(T0 + 20 * 60_000, 20)], T0, T0 + H, calls);
  assertEquals(w.used, 20);
  assertEquals(w.unattributed, 8);
  assertEquals(poolWindow("graphql", [s(T0, 0), s(T0 + 10 * 60_000, 10)], T0, T0 + H).unattributed, 10);
});

test("hourly summary: an hour missing from the rollup is an empty gap point, not dropped (#1377)", () => {
  const db = githubUsageDb();
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 100, reset: (T0 + 30 * 60_000) / 1000 } }), iso(T0));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 5, reset: (T0 + 4 * H) / 1000 } }), iso(T0 + 3 * H));
  rollupGithubUsage(db, T0 + 4 * H + 60_000);
  // Hours 1 and 2 have no samples (the sampler was down): no rollup row, yet they stay on the axis.
  db.run("DELETE FROM github_pool_hourly WHERE hour IN (?, ?)", [iso(T0 + H), iso(T0 + 2 * H)]);
  const s = githubUsageSummary(db, { since: "7d", nowMs: T0 + 4 * H + 60_000 });
  assertEquals(s.series.map((p) => p.t), [iso(T0), iso(T0 + H), iso(T0 + 2 * H), iso(T0 + 3 * H)]);
  assertEquals(s.series[1]?.used, null);
  assertEquals(s.series[1]?.coveredMinutes, 0);
});

test("hour-boundary sample: its increase lands in the hour it opens, not lost from both", () => {
  const db = githubUsageDb();
  const reset = (T0 + 10 * H) / 1000;
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 100, reset } }), iso(T0 + 50 * 60_000));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 130, reset } }), iso(T0 + H));
  rollupGithubUsage(db, T0 + 2 * H + 60_000);
  const rows = db.all<{ hour: string; used: number }>("SELECT hour, used FROM github_pool_hourly WHERE pool = 'graphql' ORDER BY hour");
  assertEquals(rows.reduce((a, r) => a + r.used, 0), 30);
});

test("github-usage writes defer (store nothing, keep the buffer) while another transaction is open", () => {
  resetGithubUsageForTests();
  const db = githubUsageDb();
  recordGithubCall({ ts: iso(T0), site: "github.a", pool: "graphql", transport: "gh", status: 0, rateLimited: false, cost: 1 });
  db.run("BEGIN"); // a foreign unit's open transaction on the shared connection
  assertEquals(flushGithubCalls(db), 0);
  assertEquals(recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 1, reset: 9e9 } }), iso(T0)), 0);
  const ing = ingestAgentCalls(db, [agent()]);
  assertEquals(ing.deferred, true);
  assertEquals(ing.accepted, 0);
  db.run("ROLLBACK"); // the foreign unit rolls back: nothing of ours was in it
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_calls")[0]?.n, 0);
  assertEquals(flushGithubCalls(db), 1); // the buffered call survived the deferral
  assertEquals(ingestAgentCalls(db, [agent()]).accepted, 1);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_calls")[0]?.n, 2);
});

test("24h summary keeps unsampled interior hours as null points so the chart shows the gap", () => {
  const db = githubUsageDb();
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 10, reset: (T0 + H) / 1000 } }), iso(T0));
  recordRateLimitSamples(db, rateBody({ graphql: { limit: 5000, used: 5, reset: (T0 + 4 * H) / 1000 } }), iso(T0 + 3 * H));
  const s = githubUsageSummary(db, { since: "24h", nowMs: T0 + 4 * H });
  assertEquals(s.series.map((p) => p.t), [iso(T0), iso(T0 + H), iso(T0 + 2 * H), iso(T0 + 3 * H)]);
  assertEquals(s.series[1]?.used, null);
  assertEquals(s.series[2]?.used, null);
});

test("snapshotGraphqlPost forwards the caller's site label on both transports (no hard-coded label)", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("./github.ts", import.meta.url), "utf8");
  const at = src.indexOf("export function snapshotGraphqlPost(");
  const body = src.slice(at, src.indexOf("\n}\n", at));
  assert(/const site = ctx\?\.site \|\| "github\.pr-snapshot";/.test(body), "site not derived from ctx");
  assert(!/site: "github\.pr-snapshot"/.test(body), "a transport branch hard-codes the snapshot label");
  assertEquals((body.match(/\{ site[,\s}]/g) ?? []).length, 2);
});

test("porcelain gh commands map to the pool they actually spend (issue #1429)", () => {
  for (const c of ["run list", "run view", "workflow run", "release create", "release view", "pr diff", "gist create", "secret set", "variable set", "cache list", "ruleset view"]) {
    assertEquals(ghCommandPool(c), "core", c);
  }
  for (const c of ["pr view", "pr checks", "issue comment", "pr list", "repo view", "api graphql", "release list", "gist list", "ruleset list"]) {
    assertEquals(ghCommandPool(c), "graphql", c);
  }
  assertEquals(ghCommandPool("run"), "core");
  assertEquals(ghCommandPool("version"), "none");
});

test("poolWindow: across a reset, calls spent against the OLD window don't explain the new window's usage", () => {
  const s = (t: number, used: number, reset: number) => ({ pool: "graphql", sampled_at: iso(t), rate_limit: 5000, used, remaining: 5000 - used, reset_at: iso(reset) });
  const samples = [s(T0 + 50 * 60_000, 0, T0 + H), s(T0 + 65 * 60_000, 10, T0 + 2 * H)];
  // A 100-point call at 00:55 hit the old window; only calls after the reset (01:00) explain the new 10.
  assertEquals(poolWindow("graphql", samples, T0, T0 + 2 * H, [{ ts: iso(T0 + 55 * 60_000), cost: 100 }]).unattributed, 10);
  // A missed reset: prev.reset_at still bounds the old window's calls.
  const missed = [s(T0 + 50 * 60_000, 0, T0 + H), s(T0 + 150 * 60_000, 10, T0 + 3 * H)];
  assertEquals(poolWindow("graphql", missed, T0, T0 + 3 * H, [{ ts: iso(T0 + 55 * 60_000), cost: 100 }, { ts: iso(T0 + 140 * 60_000), cost: 4 }]).unattributed, 6);
  // …and only the LATEST window (opened at 02:00) explains it: a call in the expired 01:00–02:00 window doesn't.
  assertEquals(poolWindow("graphql", missed, T0, T0 + 3 * H, [{ ts: iso(T0 + 90 * 60_000), cost: 100 }]).unattributed, 10);
  assertEquals(poolWindow("graphql", missed, T0, T0 + 3 * H, [{ ts: iso(T0 + 2 * H), cost: 10 }]).unattributed, 0);
  // A call stamped exactly at the reset (01:00) belongs to the NEW window (reset bound inclusive).
  assertEquals(poolWindow("graphql", samples, T0, T0 + 2 * H, [{ ts: iso(T0 + H), cost: 10 }]).unattributed, 0);
  // …but a call stamped exactly at the previous sample stays excluded (previous-sample bound exclusive).
  const same = [s(T0 + 50 * 60_000, 0, T0 + H), s(T0 + 60 * 60_000, 10, T0 + 2 * H)];
  assertEquals(poolWindow("graphql", same, T0, T0 + 2 * H, [{ ts: iso(T0 + 50 * 60_000), cost: 10 }]).unattributed, 10);
});
