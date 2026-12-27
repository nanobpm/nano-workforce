// Issue #1825: sampled memory-seconds (GiB·s) and memory-sample coverage, end to end from a
// real-shaped Agent History fixture (test/fixtures/agent-history-memory-sample.json, the
// nano.toolResources.v1 `memorySample` contract of nano-coder #601) through the projection, the
// canonical read (summary / breakdown / test economics) and the Velocity Compute Usage render.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AgentHistoryRecord, SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { renderComputeUsage, renderTestEconomics } from "../pages/velocity/compute-usage.js";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { writeRunRecords } from "./computeCollect.ts";
import { computeBreakdown, computeSummary } from "./computeUsage.ts";
import { computeTestEconomics } from "./computeTestEconomics.ts";

const FIXTURE: { items: AgentHistoryRecord[] } = JSON.parse(readFileSync(new URL("../test/fixtures/agent-history-memory-sample.json", import.meta.url), "utf8"));
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const RUN = { agent_instance_key: "AI-1", process_instance_key: "P1", root_process_instance_key: "ROOT1", process_definition_id: "feature", element_id: "implement" };

function freshDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  return db as unknown as SqliteDb;
}

function seeded(): SqliteDb {
  const db = freshDb();
  const at = "2026-12-20T09:00:00.000Z";
  db.run(
    `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at)
     VALUES ('o/r#1', 'o/r', 1, 'https://example.com/o/r/issues/1', 'main', 'running', 'ROOT1', ?, ?)`,
    [at, at],
  );
  db.run("INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, worker, updated_at) VALUES ('J-1', 'P1', 'senior:feature', ?, 'w-1', ?)", [at, at]);
  writeRunRecords(db, RUN, FIXTURE.items, at);
  // A legacy (pre-#1825) measured row: no memory columns at all — counted as `none`, never zero.
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, produced_at, commit_status, command_family, measurement_state, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES ('AI-OLD', '1', '2026-12-20T11:30:00.000Z', 'COMMITTED', 'npm', 'measured', 1000000, 1000000, 1048576, ?, ?)`,
    [at, at],
  );
  return db;
}

test("the fixture's mixed producer versions land with distinct memory states; CPU/RSS survive an invalid sample", () => {
  const db = seeded();
  const rows = db.all<{ k: string; s: string | null; mib: number | null; cpu: number | null; rss: number | null }>(
    "SELECT history_item_key AS k, memory_state AS s, rss_mib_ms AS mib, cpu_us AS cpu, max_rss_bytes AS rss FROM compute_command_usage WHERE agent_instance_key = 'AI-1' ORDER BY k",
  );
  assertEquals(
    rows.map((r) => [r.k, r.s, r.mib]),
    [
      ["102", "sampled", 6_144_000],
      ["104", "partial", 1_024_000],
      ["106", "none", null],
      ["108", "unknown_version", null],
      ["110", "malformed", null],
    ],
  );
  const bad = rows.find((r) => r.k === "110");
  assertEquals([bad?.cpu, bad?.rss], [3_000_000, 134_217_728]);
});

test("totals: GiB·s = Σ rssMiBMs / 1024000 over sampled + partial, partial apart, coverage honest", () => {
  const t = computeSummary(seeded(), { since: "24h", nowMs: NOW }).totals;
  assertEquals(t.commands, 6);
  assertEquals(t.gibSeconds, 7); // 6 (sampled) + 1 (partial) — never peak × duration
  assertEquals(t.partialGibSeconds, 1);
  assertEquals([t.memorySampled, t.memoryPartial], [1, 1]);
  assertEquals(t.memoryCoverage, Math.round((2 / 6) * 1e6) / 1e6);
  assertEquals(t.memoryCoveredSeconds, 13.9);
  assertEquals(t.byMemoryState, { sampled: 1, partial: 1, none: 2, unknown_version: 1, malformed: 1, unmeasured: 0 });
  // CPU still counts every measured command, including the ones with no usable sample.
  assertEquals(t.measured, 6);
  assertEquals(t.cpuSeconds, 24 + 2 + 0.015 + 5 + 3 + 1);
});

test("hourly buckets carry sampled GiB·s; an hour with commands but no sample is null, not zero", () => {
  const s = computeSummary(seeded(), { since: "24h", nowMs: NOW });
  const at = (t: string) => s.series.find((p) => p.t === t);
  assertEquals(at("2026-12-20T10:00:00.000Z")?.gibSeconds, 6);
  assertEquals(at("2026-12-20T11:00:00.000Z")?.gibSeconds, 1);
  assertEquals(at("2026-12-20T09:00:00.000Z")?.gibSeconds, 0);
});

test("breakdowns by repo (incl. unknown), command and worker", () => {
  const db = seeded();
  const by = (d: "repo" | "command" | "worker") =>
    Object.fromEntries(computeBreakdown(db, { since: "24h", nowMs: NOW, by: d }).groups.map((g) => [g.key, [g.gibSeconds, g.memoryCoverage]]));
  assertEquals(by("repo"), { "o/r": [7, 0.4], unknown: [null, 0] });
  assertEquals(by("command"), { npm: [6, 0.25], cargo: [1, 1], git: [null, 0] });
  assertEquals(by("worker"), { "w-1": [7, 0.4], unknown: [null, 0] });
  assertEquals(computeSummary(db, { since: "24h", nowMs: NOW, filters: { repo: "o/r" } }).totals.gibSeconds, 7);
});

test("idempotent replay: re-reading the same history never double-counts GiB·s", () => {
  const db = seeded();
  writeRunRecords(db, RUN, FIXTURE.items, "2026-12-20T09:05:00.000Z");
  writeRunRecords(db, RUN, FIXTURE.items, "2026-12-20T09:06:00.000Z");
  const t = computeSummary(db, { since: "24h", nowMs: NOW }).totals;
  assertEquals([t.commands, t.gibSeconds], [6, 7]);
});

test("test economics carries sampled GiB·s per repository", () => {
  const e = computeTestEconomics(seeded(), { since: "24h", nowMs: NOW });
  const repo = e.repos.find((r) => r.repo === "o/r");
  assert(repo !== undefined, "o/r has test rows");
  assertEquals(repo.gibSeconds, 6);
  assertEquals(repo.memorySampled, 1);
  // Every economics row carries the full memoryOf shape (covered duration + per-state breakdown).
  for (const row of [...e.repos, ...repo.scopes, ...e.drilldown.byRunner]) {
    assert("memoryCoveredSeconds" in row && "byMemoryState" in row, "economics row omits memory fields");
  }
  assert(repo.memoryCoveredSeconds !== null && repo.memoryCoveredSeconds > 0);
  assertEquals(Object.values(repo.byMemoryState).reduce((a, b) => a + b, 0), repo.commands);
});

test("the Velocity render shows GiB·s, partial apart, and unsampled as excluded (not zero)", () => {
  const db = seeded();
  const s = computeSummary(db, { since: "24h", nowMs: NOW });
  const b = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "repo" });
  const html = renderComputeUsage(s, b, { since: "24h", by: "repo" });
  assert(html.includes("7 GiB·s (1 partial)"), "total GiB·s with the partial share");
  assert(html.includes("1 command(s) fully sampled, 1 partially sampled; 4 command(s) without a usable memory sample"), "coverage sentence");
  assert(html.includes("not physical host memory"), "never presented as host memory");
  const tests = renderTestEconomics(computeTestEconomics(db, { since: "24h", nowMs: NOW }), { since: "24h", repo: "", trendOpen: false });
  assert(tests.includes("6 GiB·s"), "test economics column");
});
