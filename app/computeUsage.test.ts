// Tests for the canonical compute read (issue #1557): empty and partial data, percentile math,
// boundary timestamps, unknown dimensions, filters, deduplication and collection status.
import { test } from "node:test";
import { computeDb, insertUsage } from "../test/computeFixtures.ts";
import { assert, assertEquals } from "#test-assert";
import {
  computeAuthorized,
  computeBreakdown,
  computeCollectionStatus,
  COMPUTE_AT_SQL,
  computeSummary,
  parseComputeFilters,
  parseComputeRange,
  percentileNearestRank,
} from "./computeUsage.ts";

const NOW = Date.parse("2026-12-19T12:30:00.000Z");

test("parseComputeRange defaults to 24h and rejects unknown ranges", () => {
  assertEquals(parseComputeRange(undefined), "24h");
  assertEquals(parseComputeRange("90d"), "90d");
  assertEquals(parseComputeRange("1y"), null);
});

test("parseComputeFilters validates values and status", () => {
  assertEquals(parseComputeFilters({ family: "cargo", status: "DISCARDED" }), { filters: { family: "cargo", status: "DISCARDED" } });
  assert("error" in parseComputeFilters({ family: "rm -rf /" }), "spaces rejected");
  assert("error" in parseComputeFilters({ status: "DONE" }), "unknown status rejected");
});

test("percentileNearestRank: nearest-rank math", () => {
  assertEquals(percentileNearestRank([], 95), null);
  assertEquals(percentileNearestRank([7], 95), 7);
  assertEquals(percentileNearestRank(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
  assertEquals(percentileNearestRank(Array.from({ length: 21 }, (_, i) => 21 - i), 95), 20);
  assertEquals(percentileNearestRank(Array.from({ length: 100 }, (_, i) => i + 1), 95), 95);
});

test("empty projection: zero calls, null counters, null coverage, a full hourly series", () => {
  const s = computeSummary(computeDb(), { since: "24h", nowMs: NOW, env: {} });
  assertEquals(s.totals.calls, 0);
  assertEquals(s.totals.cpuSeconds, null);
  assertEquals(s.totals.p95RssBytes, null);
  assertEquals(s.coverage.ratio, null);
  assertEquals(s.series.length, 25); // 11:00 yesterday … 12:00 today
  assertEquals(s.series[0]?.t, "2026-12-18T12:00:00.000Z");
  assertEquals(s.series[0]?.cpuSeconds, null);
  assertEquals(s.collection.complete, false); // never ran
  assertEquals(s.collection.enabled, true);
});

test("partial data: unmeasured calls are counted but never charged as zero", () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: "2026-12-19T10:00:00.000Z", cpuUs: 3_000_000, wallUs: 4_000_000, rss: 500 });
  insertUsage(db, { item: "2", at: "2026-12-19T10:10:00.000Z", state: "absent" });
  insertUsage(db, { item: "3", at: "2026-12-19T10:20:00.000Z", state: "malformed" });
  insertUsage(db, { item: "4", at: "2026-12-19T10:30:00.000Z", state: "unknown_version" });
  const s = computeSummary(db, { since: "24h", nowMs: NOW, env: {} });
  assertEquals(s.totals.calls, 4);
  assertEquals(s.totals.measuredCalls, 1);
  assertEquals(s.totals.cpuSeconds, 3);
  assertEquals(s.totals.wallSeconds, 4);
  assertEquals(s.totals.cpuSecondsPerCall, 3);
  assertEquals(s.totals.maxRssBytes, 500);
  assertEquals(s.measurement, { measured: 1, absent: 1, unknownVersion: 1, malformed: 1 });
  assertEquals(s.coverage, { eligible: 4, measured: 1, ratio: 0.25 });
  const h = s.series.find((p) => p.t === "2026-12-19T10:00:00.000Z");
  assertEquals(h?.calls, 4);
  assertEquals(h?.cpuSeconds, 3);
});

test("P95 RSS in SQL matches nearest-rank; CPU is additive, RSS is never summed", () => {
  const db = computeDb();
  const values = Array.from({ length: 40 }, (_, i) => (i + 1) * 10);
  values.forEach((rss, i) => {
    insertUsage(db, { item: String(i), at: "2026-12-19T11:00:00.000Z", rss, cpuUs: 500_000 });
  });
  const s = computeSummary(db, { since: "24h", nowMs: NOW, env: {} });
  assertEquals(s.totals.p95RssBytes, percentileNearestRank(values, 95));
  assertEquals(s.totals.maxRssBytes, 400);
  assertEquals(s.totals.cpuSeconds, 20);
});

test("window boundaries: from is inclusive, to is exclusive", () => {
  const db = computeDb();
  insertUsage(db, { item: "at-from", at: "2026-12-18T12:30:00.000Z" });
  insertUsage(db, { item: "before-from", at: "2026-12-18T12:29:59.999Z" });
  insertUsage(db, { item: "at-to", at: "2026-12-19T12:30:00.000Z" });
  const s = computeSummary(db, { since: "24h", nowMs: NOW, env: {} });
  assertEquals(s.totals.calls, 1);
  assertEquals(s.series[0]?.calls, 1);
});

test("a null produced time is attributed to the collect time", () => {
  const db = computeDb();
  insertUsage(db, { item: "x", at: null });
  assertEquals(computeSummary(db, { since: "24h", nowMs: NOW, env: {} }).totals.calls, 1);
});

test("deduplication: a re-read and a status change reconcile one row; superseded attempts still count", () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z", status: "PENDING" });
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z", status: "PENDING" });
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z", status: "DISCARDED" });
  insertUsage(db, { item: "2", at: "2026-12-19T11:00:00.000Z", status: "COMMITTED" });
  const s = computeSummary(db, { since: "24h", nowMs: NOW, env: {} });
  assertEquals(s.totals.calls, 2);
  assertEquals(s.totals.cpuSeconds, 2);
  const by = Object.fromEntries(s.statuses.map((x) => [x.status, x.calls]));
  assertEquals(by, { COMMITTED: 1, PENDING: 0, DISCARDED: 1 });
});

test("breakdown keeps unknown values as their own row and sorts by CPU", () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z", family: "cargo", cpuUs: 5_000_000 });
  insertUsage(db, { item: "2", at: "2026-12-19T11:00:00.000Z", family: "unknown", cpuUs: 1_000_000 });
  insertUsage(db, { item: "3", at: "2026-12-19T11:00:00.000Z", family: "npm", state: "absent" });
  insertUsage(db, { item: "4", at: "2026-12-19T11:00:00.000Z", element: null, def: "" });
  const fam = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "family" });
  assertEquals(fam.available, true);
  assertEquals(fam.rows.map((r) => r.key), ["cargo", "unknown", "npm"]);
  assertEquals(fam.rows[2]?.totals.cpuSeconds, null);
  assertEquals(fam.rows[2]?.coverage.ratio, 0);
  const agent = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "agent" });
  assertEquals(agent.rows.map((r) => r.key).sort(), ["implement-task", "unknown"]);
  const stage = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "stage" });
  assert(stage.rows.some((r) => r.key === "unknown"), "blank stage is unknown");
  const cmd = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "command" });
  assertEquals(cmd.rows[0]?.key, "cargo test");
});

test("breakdown by an unrecorded dimension reports available=false with one unknown row", () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z" });
  insertUsage(db, { item: "2", at: "2026-12-19T11:00:00.000Z" });
  const repo = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "repo" });
  assertEquals(repo.available, false);
  assertEquals(repo.rows.map((r) => [r.key, r.totals.calls]), [["unknown", 2]]);
});

test("breakdown P95 per group and limit truncation", () => {
  const db = computeDb();
  for (let i = 1; i <= 20; i++) insertUsage(db, { item: `c${i}`, at: "2026-12-19T11:00:00.000Z", family: "cargo", rss: i });
  insertUsage(db, { item: "n1", at: "2026-12-19T11:00:00.000Z", family: "npm", rss: 7, cpuUs: 1 });
  const b = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "family", limit: 1 });
  assertEquals(b.truncated, true);
  assertEquals(b.rows.length, 1);
  assertEquals(b.rows[0]?.totals.p95RssBytes, 19);
});

test("filters: dimension filters, unknown filter on unrecorded dimension, other value matches nothing", () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z", family: "cargo" });
  insertUsage(db, { item: "2", at: "2026-12-19T11:00:00.000Z", family: "npm" });
  const f = (filters: Record<string, string>) => computeSummary(db, { since: "24h", nowMs: NOW, filters, env: {} }).totals.calls;
  assertEquals(f({ family: "npm" }), 1);
  assertEquals(f({ repo: "unknown" }), 2);
  assertEquals(f({ repo: "o/r" }), 0);
  assertEquals(f({ status: "PENDING" }), 0);
});

test("collection status keeps lag, truncation and errors apart from coverage", () => {
  const db = computeDb();
  db.run(
    "INSERT INTO compute_collect_state (id, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, last_error, runs_pending) VALUES (1, ?, ?, 120000, 0, 1, NULL, 3)",
    ["2026-12-19T12:29:00.000Z", "2026-12-19T12:00:00.000Z"],
  );
  db.run("INSERT INTO compute_collect_runs (agent_instance_key, partial, last_error, updated_at) VALUES ('a', 1, 'history_read:Error', 'x')");
  const st = computeCollectionStatus(db, { NANO_COMPUTE_COLLECT: "off" });
  assertEquals(st.enabled, false);
  assertEquals(st.lagMs, 120000);
  assertEquals(st.budgetExhausted, true);
  assertEquals(st.runsPending, 3);
  assertEquals(st.runsPartial, 1);
  assertEquals(st.runsWithErrors, 1);
  assertEquals(st.complete, false);
  db.run("UPDATE compute_collect_state SET budget_exhausted = 0");
  db.run("UPDATE compute_collect_runs SET partial = 0, last_error = NULL");
  // Pending (still-active) runs are informational: they do not make a clean collection incomplete.
  assertEquals(computeCollectionStatus(db, {}).complete, true);
  db.run("DELETE FROM compute_collect_runs");
  assertEquals(computeCollectionStatus(db, {}).complete, true);
});

test("computeAuthorized: open when unset, header must match when set", () => {
  assertEquals(computeAuthorized(new Headers(), null), true);
  assertEquals(computeAuthorized(new Headers(), "s"), false);
  assertEquals(computeAuthorized(new Headers({ "x-hook-secret": "s" }), "s"), true);
});

test("window bounds compare normalised timestamps, not raw strings", () => {
  const db = computeDb();
  const now = Date.parse("2026-12-19T12:30:00.500Z");
  // Without fractional seconds this is lexically AFTER the window start yet 500 ms before it.
  insertUsage(db, { item: "1", at: "2026-12-18T12:30:00Z" });
  insertUsage(db, { item: "2", at: "2026-12-19T12:00:00+00:00" });
  const s = computeSummary(db, { since: "24h", nowMs: now, env: {} });
  assertEquals(s.totals.calls, 1);
  assertEquals(s.series.find((p) => p.t === "2026-12-19T12:00:00.000Z")?.calls, 1);
});

test("breakdown ranks by aggregated CPU, not a source row's cpu_us", () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: "2026-12-19T11:00:00.000Z", family: "cargo", cpuUs: 600_000 });
  insertUsage(db, { item: "2", at: "2026-12-19T11:01:00.000Z", family: "cargo", cpuUs: 600_000 });
  insertUsage(db, { item: "3", at: "2026-12-19T11:02:00.000Z", family: "npm", cpuUs: 1_000_000 });
  const b = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "family", limit: 1, env: {} });
  assertEquals(b.rows.map((r) => r.key), ["cargo"]);
  assertEquals(b.truncated, true);
});

test("window bounds on the normalised produced time use the expression index, not a table scan", () => {
  const db = computeDb();
  const plan = db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN SELECT count(*) FROM compute_command_usage WHERE ${COMPUTE_AT_SQL} >= ? AND ${COMPUTE_AT_SQL} < ?`,
    ["2026-12-18T00:00:00.000Z", "2026-12-19T00:00:00.000Z"],
  );
  const details = plan.map((r) => r.detail).join("\n");
  assert(details.includes("ix_compute_command_usage_at"), details);
  assert(!/SCAN compute_command_usage\b/.test(details), details);
});
