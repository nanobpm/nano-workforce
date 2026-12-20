// Test economics (issue #1707): deterministic aggregation, coverage, privacy, sparse data and the
// advisory candidate thresholds of the derived read (app/computeTestEconomics.ts).
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { capRepos, computeTestEconomics, type RepoTestEconomics, TEST_ECONOMICS_THRESHOLDS } from "./computeTestEconomics.ts";

type P = (string | number | null)[];
function freshDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  return db as unknown as SqliteDb;
}

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const HOUR = 3_600_000;
let seq = 0;

interface Cmd {
  pi?: string | null;
  family?: string;
  kind?: string;
  scope?: string;
  cpuS?: number;
  measured?: boolean;
  agoMs?: number;
  element?: string;
}
function cmd(db: SqliteDb, c: Cmd = {}): void {
  seq++;
  const at = new Date(NOW - (c.agoMs ?? HOUR)).toISOString();
  const m = c.measured ?? true;
  const cpu = Math.round((c.cpuS ?? 10) * 1e6);
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, process_instance_key, element_id, produced_at, commit_status,
       command_family, command_kind, command_scope, measurement_state, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES ('A', ?, ?, ?, ?, 'COMMITTED', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [`h${seq}`, c.pi === undefined ? "p1" : c.pi, c.element ?? "implement-task", at, c.family ?? "npm", c.kind ?? "test", c.scope ?? "workspace", m ? "measured" : "absent", m ? cpu * 2 : null, m ? cpu : null, m ? 1000 : null, at, at],
  );
}
function pr(db: SqliteDb, key: string, repo: string, process: string, mergedAgoMs: number | null = 2 * HOUR): void {
  const at = new Date(NOW - 3 * HOUR).toISOString();
  db.run(
    "INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, merged_at, created_at, updated_at) VALUES (?, ?, 1, 'https://example.com/pr', 'merged', ?, ?, ?, ?)",
    [key, repo, process, mergedAgoMs === null ? null : new Date(NOW - mergedAgoMs).toISOString(), at, at],
  );
}
function healthy(db: SqliteDb): void {
  const at = new Date(NOW).toISOString();
  db.run("INSERT INTO compute_collect_state (id, watermark, last_pass_at, last_complete_at) VALUES (1, ?, ?, ?)", [at, at, at]);
}

test("empty window: zero counts, null ratios, unavailable dimensions named", () => {
  const db = freshDb();
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW });
  assertEquals(r.repos, []);
  assertEquals(r.coverage.testCommands, 0);
  assertEquals(r.coverage.measurementCoverage, null);
  assertEquals(r.drilldown.perMergedPr.testsPerMergedPr, null);
  assertEquals(r.drilldown.trend.points.length, 24);
  assertEquals(
    r.unavailable.map((u) => u.dimension),
    ["suite", "model"],
  );
  assertEquals(r.thresholds, TEST_ECONOMICS_THRESHOLDS);
});

test("ranks repos by measured test CPU, keeps unknown, and compares scopes side by side", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "pa");
  pr(db, "o/b#2", "o/b", "pb");
  for (let i = 0; i < 3; i++) cmd(db, { pi: "pa", scope: "workspace", cpuS: 100 });
  cmd(db, { pi: "pa", scope: "targeted", cpuS: 5 });
  cmd(db, { pi: "pa", scope: "targeted", measured: false });
  cmd(db, { pi: "pb", scope: "package", cpuS: 20 });
  cmd(db, { pi: null, scope: "unknown", cpuS: 50 });
  // Residual compound CPU in o/a is reported apart, never charged to tests.
  cmd(db, { pi: "pa", family: "compound", kind: "compound", scope: "unknown", cpuS: 7 });
  // A non-test build is ignored entirely.
  cmd(db, { pi: "pa", kind: "build", cpuS: 999 });
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW });
  assertEquals(
    r.repos.map((x) => [x.repo, x.cpuSeconds, x.commands]),
    [
      ["o/a", 305, 5],
      ["unknown", 50, 1],
      ["o/b", 20, 1],
    ],
  );
  const a = r.repos[0];
  assertEquals(
    a?.scopes.map((s) => [s.scope, s.commands, s.measured, s.cpuSeconds]),
    [
      ["workspace", 3, 3, 300],
      ["package", 0, 0, 0],
      ["targeted", 2, 1, 5],
      ["unknown", 0, 0, 0],
    ],
  );
  assertEquals(a?.fullSuiteShare, 0.6);
  assertEquals(a?.p95WallSeconds, 200);
  assertEquals(a?.residual, { commands: 1, measured: 1, cpuSeconds: 7 });
  assertEquals(a?.repeats.runs, 1);
  assertEquals(a?.repeats.runsWithRepeats, 1);
  assertEquals(a?.repeats.fullSuitePerRun, 3);
  assertEquals(r.repos[1]?.attributed, false);
  assertEquals(r.repos[1]?.repeats.unlinked, 1);
  assertEquals(r.coverage.testCommands, 7);
  assertEquals(r.coverage.measured, 6);
  assertEquals(r.coverage.attributed, 6);
  // Tests per merged PR: both merged PRs are the denominator.
  assertEquals(r.drilldown.perMergedPr.mergedPrs, 2);
  assertEquals(r.drilldown.perMergedPr.withTests, 2);
  assertEquals(r.drilldown.perMergedPr.testCommands, 6);
  assertEquals(r.drilldown.perMergedPr.testsPerMergedPr, 3);
  assertEquals(r.drilldown.byRunner[0]?.key, "npm · workspace");
  assertEquals(r.drilldown.byStage[0]?.key, "implement-task");
});

test("repo filter scopes leaderboard, drill-down and merged-PR denominator; kind filter is forced to test", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "pa");
  pr(db, "o/b#2", "o/b", "pb");
  pr(db, "o/b#3", "o/b", "pc");
  cmd(db, { pi: "pa" });
  cmd(db, { pi: "pb" });
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW, filters: { repo: "O/B", kind: "build" } });
  assertEquals(
    r.repos.map((x) => x.repo),
    ["o/b"],
  );
  assertEquals(r.filters, { repo: "O/B" });
  assertEquals(r.drilldown.repo, "o/b");
  assertEquals(r.drilldown.perMergedPr.mergedPrs, 2);
  assertEquals(r.drilldown.perMergedPr.withTests, 1);
  assertEquals(r.drilldown.perMergedPr.testsPerMergedPr, 0.5);
});

test("candidate flags respect sample thresholds and never compare populations as savings", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "pa", null);
  pr(db, "o/b#1", "o/b", "pb", null);
  pr(db, "o/c#1", "o/c", "pc", null);
  const min = TEST_ECONOMICS_THRESHOLDS.minSamples;
  // o/a: full suite only → missing light path.
  for (let i = 0; i < min; i++) cmd(db, { pi: "pa", family: "cargo" });
  // o/b: a light path exists but the full suite dominates → targeted guidance.
  for (let i = 0; i < min; i++) cmd(db, { pi: "pb" });
  cmd(db, { pi: "pb", scope: "targeted", cpuS: 1 });
  // o/c: targeted runs are expensive; one sample short of the threshold on the full suite → no ws flag.
  for (let i = 0; i < min; i++) cmd(db, { pi: "pc", scope: "targeted", cpuS: 120 });
  for (let i = 0; i < min - 1; i++) cmd(db, { pi: "pc" });
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW });
  const flags = Object.fromEntries(r.repos.map((x) => [x.repo, x.candidates.map((c) => `${c.runner}:${c.kind}`)]));
  assertEquals(flags, { "o/a": ["cargo:missing-light-path"], "o/b": ["npm:targeted-guidance"], "o/c": ["npm:expensive-targeted"] });
  assertEquals(r.drilldown.perMergedPr.mergedPrs, 0);
  for (const c of r.repos.flatMap((x) => x.candidates)) assertEquals(/sav(e|ing)/i.test(c.text), false);
});

test("sparse data: unmeasured scopes are null, not zero, and are never flagged", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "pa", null);
  for (let i = 0; i < 10; i++) cmd(db, { pi: "pa", measured: false });
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW });
  const a = r.repos[0];
  assertEquals(a?.cpuSeconds, null);
  assertEquals(a?.coverage, 0);
  assertEquals(a?.medianCpuSeconds, null);
  assertEquals(a?.candidates, []);
  const hour = r.drilldown.trend.points.find((p) => p.commands > 0);
  assertEquals(hour?.state, "unmeasured");
  assertEquals(hour?.cpuSeconds, null);
});

test("trend distinguishes no-data from not-yet-collected intervals", () => {
  const db = freshDb();
  const at = new Date(NOW).toISOString();
  // The collector's watermark is 3h behind now.
  db.run("INSERT INTO compute_collect_state (id, watermark, last_pass_at) VALUES (1, ?, ?)", [new Date(NOW - 3 * HOUR).toISOString(), at]);
  cmd(db, { agoMs: 10 * HOUR });
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW });
  const states = r.drilldown.trend.points.map((p) => p.state);
  assertEquals(states.filter((s) => s === "measured").length, 1);
  assertEquals(states.slice(-3), ["not-collected", "not-collected", "not-collected"]);
  assertEquals(states[0], "no-data");
  assertEquals(computeTestEconomics(db, { since: "7d", nowMs: NOW }).drilldown.trend.bucket, "day");
});

test("privacy: the response carries only enums and counters, never raw commands or keys", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "secret-process-key");
  cmd(db, { pi: "secret-process-key" });
  const text = JSON.stringify(computeTestEconomics(db, { since: "24h", nowMs: NOW }));
  assertEquals(text.includes("secret-process-key"), false);
  assertEquals(text.includes("h1"), false);
});

test("deterministic: the same rows yield the same report", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "pa");
  for (let i = 0; i < 20; i++) cmd(db, { pi: i % 2 ? "pa" : null, scope: ["workspace", "targeted", "package"][i % 3], cpuS: i });
  assertEquals(JSON.stringify(computeTestEconomics(db, { since: "30d", nowMs: NOW })), JSON.stringify(computeTestEconomics(db, { since: "30d", nowMs: NOW })));
});

test("trend: an incomplete or failed collection never reports no-data (watermark alone is not proof)", () => {
  for (const state of [
    "INSERT INTO compute_collect_state (id, watermark, last_pass_at, budget_exhausted) VALUES (1, ?, ?, 1)",
    "INSERT INTO compute_collect_state (id, watermark, last_pass_at, last_error) VALUES (1, ?, ?, 'boom')",
    "INSERT INTO compute_collect_state (id, watermark, last_pass_at) VALUES (1, NULL, ?)",
  ]) {
    const db = freshDb();
    const at = new Date(NOW).toISOString();
    db.run(state, state.includes("NULL, ?") ? [at] : [at, at]);
    const states = computeTestEconomics(db, { since: "24h", nowMs: NOW }).drilldown.trend.points.map((p) => p.state);
    assertEquals(states.includes("no-data"), false);
  }
});

test("leaderboard includes repositories with only residual (compound/unknown) commands", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/r#1", "o/r", "pr", null);
  cmd(db, { pi: "pr", kind: "compound", family: "compound" });
  const r = computeTestEconomics(db, { since: "24h", nowMs: NOW });
  const row = r.repos.find((x) => x.repo === "o/r");
  assertEquals(row?.commands, 0);
  assertEquals(row?.residual.commands, 1);
});

test("a scope filter suppresses absence/share candidates but keeps the targeted-cost flag", () => {
  const db = freshDb();
  healthy(db);
  pr(db, "o/a#1", "o/a", "pa", null);
  const min = TEST_ECONOMICS_THRESHOLDS.minSamples;
  for (let i = 0; i < min; i++) cmd(db, { pi: "pa" });
  for (let i = 0; i < min; i++) cmd(db, { pi: "pa", scope: "targeted", cpuS: 120 });
  const ws = computeTestEconomics(db, { since: "24h", nowMs: NOW, filters: { scope: "workspace" } });
  assertEquals(ws.repos.flatMap((x) => x.candidates), []);
  const tg = computeTestEconomics(db, { since: "24h", nowMs: NOW, filters: { scope: "targeted" } });
  assertEquals(tg.repos.flatMap((x) => x.candidates.map((c) => c.kind)), ["expensive-targeted"]);
});

test("capRepos reserves a slot for the unknown row and keeps CPU order", () => {
  const mk = (repo: string): RepoTestEconomics => ({ repo }) as unknown as RepoTestEconomics;
  const all = ["a", "b", "c", "unknown"].map(mk);
  assertEquals(capRepos(all, 3).map((r) => r.repo), ["a", "b", "unknown"]);
  assertEquals(capRepos(["a", "unknown", "b", "c"].map(mk), 3).map((r) => r.repo), ["a", "unknown", "b"]);
  assertEquals(capRepos(["a", "b", "c", "d"].map(mk), 3).map((r) => r.repo), ["a", "b", "c"]);
});
