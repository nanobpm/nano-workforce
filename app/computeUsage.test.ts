// Tests for the canonical compute-usage read (issue #1557): empty/partial data, percentile math,
// boundary timestamps, unknown dimensions, attribution joins, collection health and deduplication.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AgentHistoryRecord, SqliteDb } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { canonicalProducedAt, writeRunRecords } from "./computeCollect.ts";
import { computeAuthorized, computeBreakdown, computeCollection, computeRows, computeSummary, median, metricsOf, parseComputeDimension, parseComputeFilters, parseComputeRange, percentile } from "./computeUsage.ts";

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

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

interface Ins {
  key: string;
  at: string;
  cpuUs?: number | null;
  wallUs?: number | null;
  rss?: number | null;
  state?: string;
  status?: string;
  family?: string;
  jobKey?: string | null;
  root?: string | null;
  element?: string | null;
  activation?: string | null;
}

function insert(db: SqliteDb, r: Ins): void {
  const measured = (r.state ?? "measured") === "measured";
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, job_key, root_process_instance_key, element_id, produced_at, commit_status,
       command_family, measurement_state, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES ('A', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      r.key,
      r.activation ?? null,
      r.jobKey ?? null,
      r.root ?? null,
      r.element ?? null,
      r.at,
      r.status ?? "COMMITTED",
      r.family ?? "test",
      r.state ?? "measured",
      measured ? (r.wallUs ?? 2_000_000) : null,
      measured ? (r.cpuUs ?? 1_000_000) : null,
      measured ? (r.rss ?? 100) : null,
      r.at,
      r.at,
    ],
  );
}

test("parsers accept the documented ranges, dimensions and filters", () => {
  assertEquals(parseComputeRange(undefined), "24h");
  assertEquals(parseComputeRange("90d"), "90d");
  assertEquals(parseComputeRange("1y"), null);
  assertEquals(parseComputeDimension(undefined), "command");
  assertEquals(parseComputeDimension("worker"), "worker");
  assertEquals(parseComputeDimension("rawCommand"), null);
  assertEquals(parseComputeFilters({ repo: "o/r", agent: " ", since: "7d" }), { repo: "o/r" });
});

test("percentile uses nearest rank and is null when empty", () => {
  assertEquals(percentile([], 95), null);
  assertEquals(percentile([5], 95), 5);
  const hundred = Array.from({ length: 100 }, (_, i) => 100 - i);
  assertEquals(percentile(hundred, 95), 95);
  assertEquals(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 1000], 95), 19);
});

test("empty data: zero counts, null averages and coverage, a full hourly axis, never-ran collection", () => {
  const db = freshDb();
  const s = computeSummary(db, { since: "24h", nowMs: NOW });
  assertEquals(s.totals.commands, 0);
  assertEquals(s.totals.coverage, null);
  assertEquals(s.totals.cpuSecondsPerCommand, null);
  assertEquals(s.totals.maxRssBytes, null);
  assertEquals(s.totals.p95RssBytes, null);
  assertEquals(s.series.length, 24);
  assertEquals(s.collection.neverRan, true);
  assertEquals(s.collection.complete, false);
  assertEquals(computeBreakdown(db, { since: "24h", nowMs: NOW, by: "repo" }).groups, []);
});

test("partial measurement: unmeasured commands are counted but never charged as zero", () => {
  const db = freshDb();
  insert(db, { key: "1", at: iso(60_000), cpuUs: 3_000_000, wallUs: 4_000_000, rss: 500 });
  insert(db, { key: "2", at: iso(60_000), cpuUs: 1_000_000, wallUs: 2_000_000, rss: 300 });
  insert(db, { key: "3", at: iso(60_000), state: "absent" });
  insert(db, { key: "4", at: iso(60_000), state: "malformed", status: "PENDING" });
  const t = computeSummary(db, { since: "24h", nowMs: NOW }).totals;
  assertEquals(t.commands, 4);
  assertEquals(t.measured, 2);
  assertEquals(t.coverage, 0.5);
  assertEquals(t.cpuSeconds, 4);
  assertEquals(t.wallSeconds, 6);
  assertEquals(t.cpuSecondsPerCommand, 2);
  assertEquals(t.wallSecondsPerCommand, 3);
  assertEquals(t.maxRssBytes, 500);
  assertEquals(t.p95RssBytes, 500);
  assertEquals(t.byMeasurementState, { measured: 2, absent: 1, unknown_version: 0, malformed: 1 });
  assertEquals(t.byStatus, { PENDING: 1, COMMITTED: 3, DISCARDED: 0 });
});

test("window boundaries: from is inclusive, now is exclusive; rows land in their hour bucket", () => {
  const db = freshDb();
  insert(db, { key: "edge-from", at: iso(24 * 3_600_000) });
  insert(db, { key: "too-old", at: iso(24 * 3_600_000 + 1) });
  insert(db, { key: "at-now", at: iso(0) });
  insert(db, { key: "last-hour", at: iso(1) });
  const s = computeSummary(db, { since: "24h", nowMs: NOW });
  assertEquals(s.totals.commands, 2);
  assertEquals(s.series[0]?.t, "2026-12-19T12:00:00.000Z");
  assertEquals(s.series[0]?.commands, 1);
  assertEquals(s.series[23]?.t, "2026-12-20T11:00:00.000Z");
  assertEquals(s.series[23]?.commands, 1);
  assertEquals(computeSummary(db, { since: "7d", nowMs: NOW }).totals.commands, 3);
});

test("attribution: repo, agent, worker and stage join in; missing ones are kept as unknown; filters select either", () => {
  const db = freshDb();
  db.run(
    `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at)
     VALUES ('o/r#1', 'o/r', 1, 'https://example.com/o/r/issues/1', 'main', 'running', 'ROOT1', ?, ?)`,
    [iso(0), iso(0)],
  );
  db.run("INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, worker, updated_at) VALUES ('J1', 'P1', 'senior:feature', ?, 'w-1', ?)", [iso(0), iso(0)]);
  insert(db, { key: "1", at: iso(1000), root: "ROOT1", jobKey: "J1", element: "implement", cpuUs: 5_000_000 });
  insert(db, { key: "2", at: iso(1000), cpuUs: 1_000_000 });
  for (const [by, known] of [
    ["repo", "o/r"],
    ["agent", "senior:feature"],
    ["worker", "w-1"],
    ["stage", "implement"],
  ] as const) {
    const b = computeBreakdown(db, { since: "24h", nowMs: NOW, by });
    assertEquals(
      b.groups.map((g) => [g.key, g.cpuSeconds]),
      [
        [known, 5],
        ["unknown", 1],
      ],
    );
  }
  assertEquals(computeBreakdown(db, { since: "24h", nowMs: NOW, by: "model" }).groups.map((g) => g.key), ["unknown"]);
  assertEquals(computeSummary(db, { since: "24h", nowMs: NOW, filters: { repo: "o/r" } }).totals.commands, 1);
  assertEquals(computeSummary(db, { since: "24h", nowMs: NOW, filters: { worker: "unknown" } }).totals.commands, 1);
  assertEquals(computeSummary(db, { since: "24h", nowMs: NOW, filters: { repo: "o/r", worker: "unknown" } }).totals.commands, 0);
});

function rec(key: string, role: "ASSISTANT" | "TOOL_RESULT", status: string): AgentHistoryRecord {
  const base = { historyItemKey: key, agentInstanceKey: "A", loopIteration: 1, commitStatus: status, jobKey: "J1", jobLeaseToken: "L1", producedAt: iso(5_000) };
  return (
    role === "ASSISTANT"
      ? { ...base, role, content: [], toolCalls: [{ toolCallId: "c1", toolName: "Bash", arguments: { command: "npm test" } }] }
      : {
          ...base,
          role,
          content: [{ contentType: "OBJECT", object: { kind: "nano.toolResources.v1", wallUs: 1000, userUs: 2_000_000, systemUs: 0, maxRssBytes: 4096 } }],
          toolCalls: [{ toolCallId: "c1", toolName: "Bash", arguments: {} }],
        }
  ) as unknown as AgentHistoryRecord;
}

test("deduplication: a re-read and a PENDING → COMMITTED status change count the command once", () => {
  const db = freshDb();
  const run = { agent_instance_key: "A", process_instance_key: "P1", root_process_instance_key: "ROOT", process_definition_id: "feature", element_id: "implement" };
  writeRunRecords(db, run, [rec("h1", "ASSISTANT", "PENDING"), rec("h2", "TOOL_RESULT", "PENDING")], iso(0));
  writeRunRecords(db, run, [rec("h1", "ASSISTANT", "PENDING"), rec("h2", "TOOL_RESULT", "PENDING")], iso(0));
  writeRunRecords(db, run, [rec("h2", "TOOL_RESULT", "COMMITTED")], iso(0));
  const t = computeSummary(db, { since: "24h", nowMs: NOW }).totals;
  assertEquals(t.commands, 1);
  assertEquals(t.cpuSeconds, 2);
  assertEquals(t.byStatus.COMMITTED, 1);
  assertEquals(t.byStatus.PENDING, 0);
  assertEquals(computeBreakdown(db, { since: "24h", nowMs: NOW, by: "command" }).groups.map((g) => g.key), ["npm"]);
});

test("collection health is distinct from coverage: lag, truncation, errors and completeness", () => {
  const db = freshDb();
  db.run("INSERT INTO compute_collect_state (id, watermark, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, runs_pending) VALUES (1, ?, ?, ?, 1200, 0, 0, 0)", [new Date(NOW - 1200).toISOString(), iso(0), iso(0)]);
  db.run("INSERT INTO compute_collect_runs (agent_instance_key, finalized, updated_at) VALUES ('A', 1, ?)", [iso(0)]);
  let c = computeCollection(db, NOW);
  assertEquals(c.complete, true);
  assertEquals(c.truncated, false);
  assertEquals(c.lagMs, 1200);
  assertEquals(c.runs, { total: 1, finalized: 1, partial: 0, errored: 0 });
  db.run("INSERT INTO compute_collect_runs (agent_instance_key, resume_after, last_error, updated_at) VALUES ('B', '5', 'history_read:timeout', ?)", [iso(0)]);
  db.run("UPDATE compute_collect_runs SET partial = 1 WHERE agent_instance_key = 'B'");
  db.run("UPDATE compute_collect_state SET budget_exhausted = 1");
  c = computeCollection(db, NOW);
  assertEquals(c.complete, false);
  assertEquals(c.truncated, true);
  assertEquals(c.budgetExhausted, true);
  assertEquals(c.runs, { total: 2, finalized: 1, partial: 1, errored: 1 });
});

test("a finalized multi-page run keeps its last-page cursor but is not counted partial", () => {
  const db = freshDb();
  db.run("INSERT INTO compute_collect_state (id, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, runs_pending) VALUES (1, ?, ?, 0, 0, 0, 0)", [iso(0), iso(0)]);
  db.run("INSERT INTO compute_collect_runs (agent_instance_key, resume_after, partial, finalized, updated_at) VALUES ('A', '100', 0, 1, ?)", [iso(0)]);
  const c = computeCollection(db);
  assertEquals(c.truncated, false);
  assertEquals(c.complete, true);
  assertEquals(c.runs.partial, 0);
});

test("metrics over a window larger than the spread-argument limit do not throw", () => {
  const n = 300_000;
  const base = { producedAt: iso(0), command: "npm", kind: "k", scope: "s", repo: "r", model: "m", agent: "a", worker: "w", stage: "x", status: "COMMITTED", measurementState: "measured", cpuUs: 1, wallUs: 1 };
  const rows = Array.from({ length: n }, (_, i) => ({ ...base, maxRssBytes: i }));
  const m = metricsOf(rows);
  assertEquals(m.maxRssBytes, n - 1);
  assertEquals(m.measured, n);
});

test("authorization: open without a secret, otherwise the x-hook-secret header must match", () => {
  const h = (v?: string) => ({ headers: new Headers(v ? { "x-hook-secret": v } : {}) });
  assertEquals(computeAuthorized(h(), {}), true);
  assertEquals(computeAuthorized(h(), { NANO_PR_WEBHOOK_SECRET: "s" }), false);
  assertEquals(computeAuthorized(h("x"), { NANO_PR_WEBHOOK_SECRET: "s" }), false);
  assertEquals(computeAuthorized(h("s"), { NANO_PR_WEBHOOK_SECRET: "s" }), true);
});

test("lag is computed at read time from the watermark, so a stalled collector's lag grows", () => {
  const db = freshDb();
  db.run("INSERT INTO compute_collect_state (id, watermark, last_pass_at, lag_ms, partial, budget_exhausted, runs_pending) VALUES (1, ?, ?, 0, 0, 0, 0)", [new Date(NOW).toISOString(), iso(0)]);
  assertEquals(computeCollection(db, NOW).lagMs, 0);
  assertEquals(computeCollection(db, NOW + 3_600_000).lagMs, 3_600_000);
  db.run("UPDATE compute_collect_state SET watermark = NULL");
  assertEquals(computeCollection(db, NOW).lagMs, null);
});

test("a nonempty bucket with no measured command reports unknown (null) CPU/wall, an empty one zero", () => {
  const unmeasured = (state: string) => ({ producedAt: new Date(NOW).toISOString(), command: "npm", kind: "k", scope: "s", repo: "r", model: "unknown", agent: "a", worker: "w", stage: "st", status: "COMMITTED", measurementState: state, cpuUs: null, wallUs: null, maxRssBytes: null });
  for (const state of ["absent", "unknown_version", "malformed"]) {
    const m = metricsOf([unmeasured(state)]);
    assertEquals(m.measured, 0);
    assertEquals(m.cpuSeconds, null);
    assertEquals(m.wallSeconds, null);
  }
  const empty = metricsOf([]);
  assertEquals(empty.cpuSeconds, 0);
  assertEquals(empty.wallSeconds, 0);
});

test("produced_at is canonicalised so mixed-precision timestamps compare correctly at window bounds", () => {
  assertEquals(canonicalProducedAt("2026-12-19T15:29:09Z"), "2026-12-19T15:29:09.000Z");
  assertEquals(canonicalProducedAt("2026-12-19T15:29:09.374Z"), "2026-12-19T15:29:09.374Z");
  assertEquals(canonicalProducedAt(null), null);
  assertEquals(canonicalProducedAt("not-a-date"), "not-a-date");
  const db = freshDb();
  const run = { agent_instance_key: "A", process_instance_key: "P1", root_process_instance_key: "ROOT", process_definition_id: "feature", element_id: "implement" };
  const at = (key: string, role: "ASSISTANT" | "TOOL_RESULT", producedAt: string) => ({ ...rec(key, role, "COMMITTED"), producedAt }) as AgentHistoryRecord;
  // Inside the window: whole-second timestamp before a millisecond upper bound in the same second.
  writeRunRecords(db, run, [at("h1", "ASSISTANT", "2026-12-19T15:29:09Z"), at("h2", "TOOL_RESULT", "2026-12-19T15:29:09Z")], iso(0));
  assertEquals(computeRows(db, "2026-12-19T15:29:08.500Z", "2026-12-19T15:29:09.374Z").length, 1);
  // Outside the window: a whole-second lower bound must not admit a millisecond-earlier row, and vice versa.
  assertEquals(computeRows(db, "2026-12-19T15:29:09.001Z", "2026-12-19T15:29:10Z").length, 0);
  assertEquals(computeRows(db, "2026-12-19T15:29:09Z", "2026-12-19T15:29:10Z").length, 1);
});

test("migration 232 backfills produced_at with ingestion's precision (truncate, never round)", () => {
  const all = readMigrationSetFromDisk();
  const backfill = all.filter((m) => m.name.startsWith("232_"));
  assertEquals(backfill.length, 1);
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, all.filter((m) => m.name < "232_"));
  const legacy = [
    "2026-12-19T15:29:09.1239Z",
    "2026-12-19T15:29:09.9999Z",
    "2026-12-19T15:29:09Z",
    "2026-12-19T15:29:09.5Z",
    "2026-12-19T15:29:09.374Z",
    "2026-12-19T17:29:09.1239+02:00",
    "2026-12-19T17:29:09.5+02:00",
    "2026-12-19T17:29:09.9999+02:00",
    "2026-12-19T17:29:09.12-05:30",
    "2026-12-19T17:29:09+02:00",
    "2026-12-19T15:29:09.9999999Z",
    "not-a-date",
  ];
  legacy.forEach((at, i) => {
    raw
      .prepare(
        `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, produced_at, commit_status, command_family, measurement_state, collected_at, updated_at)
         VALUES ('A', ?, ?, 'COMMITTED', 'test', 'unmeasured', ?, ?)`,
      )
      .run(`h${i}`, at, at, at);
  });
  applyMigrationSet(raw, backfill);
  const rows = raw.prepare("SELECT history_item_key k, produced_at p FROM compute_command_usage ORDER BY k").all();
  for (const r of rows) {
    const i = Number(String(r.k).slice(1));
    assertEquals(r.p, canonicalProducedAt(legacy[i]), `row ${legacy[i]}`);
  }
});

test("attribution: an epic-child command whose root is a plan run takes the plan's repo", () => {
  const db = freshDb();
  db.run(
    `INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at)
     VALUES ('o/epic#9', 'o/epic', 9, 'https://example.com/o/epic/issues/9', 'dispatched', 'PLANROOT', ?, ?)`,
    [iso(0), iso(0)],
  );
  insert(db, { key: "1", at: iso(1000), root: "PLANROOT", cpuUs: 1_000_000 });
  const s = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "repo" });
  assertEquals(s.groups.map((b) => b.key), ["o/epic"]);
});

test("attribution: commands from before a job was re-leased are not charged to the latest worker", () => {
  const db = freshDb();
  db.run(
    "INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, activated_at, worker, updated_at) VALUES ('J1', 'P1', 'senior:feature', ?, ?, 'w-latest', ?)",
    [iso(5000), iso(5000), iso(5000)],
  );
  insert(db, { key: "old", at: iso(1000), jobKey: "J1", cpuUs: 1_000_000 });
  insert(db, { key: "new", at: iso(6000), jobKey: "J1", cpuUs: 2_000_000 });
  const s = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "worker" });
  const byKey = Object.fromEntries(s.groups.map((b) => [b.key, b.commands]));
  assertEquals(byKey, { "w-latest": 1, unknown: 1 });
});

test("attribution: a job leased to more than one worker charges none of its commands to the recorded (first) worker", () => {
  const db = freshDb();
  // recordAgentJobAttempt keeps the FIRST leasing worker; a later lease by w-B never updates the row.
  db.run(
    "INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, activated_at, worker, updated_at) VALUES ('J1', 'P1', 'senior:feature', ?, ?, 'w-A', ?)",
    [iso(9000), iso(9000), iso(9000)],
  );
  insert(db, { key: "a", at: iso(8000), jobKey: "J1", activation: "L1" });
  insert(db, { key: "b", at: iso(2000), jobKey: "J1", activation: "L2" });
  const s = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "worker" });
  assertEquals(s.groups.map((g) => [g.key, g.commands]), [["unknown", 2]]);
});

test("attribution: a single-lease job's commands are charged to its worker", () => {
  const db = freshDb();
  db.run(
    "INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, activated_at, worker, updated_at) VALUES ('J1', 'P1', 'senior:feature', ?, ?, 'w-A', ?)",
    [iso(9000), iso(9000), iso(9000)],
  );
  insert(db, { key: "a", at: iso(8000), jobKey: "J1", activation: "L1" });
  insert(db, { key: "b", at: iso(2000), jobKey: "J1", activation: "L1" });
  const s = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "worker" });
  assertEquals(s.groups.map((g) => [g.key, g.commands]), [["w-A", 2]]);
});

test("attribution: a job seen leased by a different worker charges none of its commands to the first worker", () => {
  const db = freshDb();
  // Lease L1 (w-A) ran no command; the poller then saw w-B lease the job. All commands share L2.
  db.run(
    "INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, activated_at, worker, worker_changed_at, updated_at) VALUES ('J1', 'P1', 'senior:feature', ?, ?, 'w-A', ?, ?)",
    [iso(9000), iso(9000), iso(5000), iso(5000)],
  );
  insert(db, { key: "a", at: iso(4000), jobKey: "J1", activation: "L2" });
  insert(db, { key: "b", at: iso(3000), jobKey: "J1", activation: "L2" });
  const s = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "worker" });
  assertEquals(s.groups.map((g) => [g.key, g.commands]), [["unknown", 2]]);
});

test("median is the midpoint for even samples (not the lower middle), null when empty", () => {
  assertEquals(median([1, 1, 1, 119, 119, 119]), 60);
  assertEquals(median([3, 1, 2]), 2);
  assertEquals(median([]), null);
});
