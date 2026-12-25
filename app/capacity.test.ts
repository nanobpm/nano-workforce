// Issue #1262: worker capacity sampling (change-only), the time-weighted hourly rollup (including
// idle-while-queued), retention, idempotent re-runs, and the summary the Velocity tab renders.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import { assert, assertEquals } from "#test-assert";
import { trackingTargetFor } from "./instanceTracking.ts";
import {
  capacitySummary,
  pruneCapacity,
  deriveCapacityState,
  histPercentile,
  mergeWaitHists,
  parseWaitHist,
  waitHist,
  isAgentJobType,
  maxConcurrentQueued,
  parseCapacityRange,
  recordCapacitySamples,
  rollupCapacity,
} from "./capacity.ts";

function memDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(fileURLToPath(new URL("../db/migrations/173_capacity_samples.sql", import.meta.url)), "utf8"));
  raw.exec(readFileSync(fileURLToPath(new URL("../db/migrations/177_capacity_hourly_fleet_max_queued.sql", import.meta.url)), "utf8"));
  raw.exec(readFileSync(fileURLToPath(new URL("../db/migrations/202_capacity_hourly_all.sql", import.meta.url)), "utf8"));
  raw.exec(readFileSync(fileURLToPath(new URL("../db/migrations/203_capacity_hourly_wait_hist.sql", import.meta.url)), "utf8"));
  return {
    exec: (sql: string) => raw.exec(sql),
    // biome-ignore lint/suspicious/noExplicitAny: test shim over node:sqlite
    run: (sql: string, params: unknown[] = []) => raw.prepare(sql).run(...(params as any[])) as never,
    // biome-ignore lint/suspicious/noExplicitAny: test shim over node:sqlite
    all: (sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as any[])) as never,
    close: () => raw.close(),
  };
}

const H = 3_600_000;
const T0 = Date.parse("2026-12-15T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const count = (db: SqliteDb, table: string) => db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;

function state(queued: number, running: number, capable: number, idle: number, oldestQueuedAgeS = 0) {
  return {
    types: [{ jobType: "senior:feature", queued, oldestQueuedAgeS, running, capableSlots: capable, idleSlots: idle }],
    hosts: [{ host: "mac", slots: capable, idleSlots: idle }],
  };
}

test("isAgentJobType keeps agent types and drops host jobs like pr.readiness-probe", () => {
  assert(isAgentJobType("senior:feature"));
  assert(!isAgentJobType("pr.readiness-probe"));
});

test("deriveCapacityState counts queued/running per type, capable/idle slots and per-host idle", () => {
  const s = deriveCapacityState(
    [
      { type: "senior:feature", worker: null, firstSeenAt: iso(T0 - 600_000) },
      { type: "senior:feature", worker: null, firstSeenAt: iso(T0 - 60_000) },
      { type: "senior:feature", worker: "w1", firstSeenAt: iso(T0) },
      { type: "pr.readiness-probe", worker: null, firstSeenAt: iso(T0) },
    ],
    [
      { instance: "w1", host: "mac", live: true, busy: true },
      { instance: "w2", host: "mac", live: true, busy: false },
      { instance: "w3", host: "vm", live: true, busy: false },
      { instance: "w4", host: "vm", live: false, busy: false },
    ],
    { now: T0, baseTypes: ["senior:rebase"] },
  );
  assertEquals(s.types, [
    { jobType: "senior:feature", queued: 2, oldestQueuedAgeS: 600, running: 1, capableSlots: 3, idleSlots: 2 },
    { jobType: "senior:rebase", queued: 0, oldestQueuedAgeS: 0, running: 0, capableSlots: 3, idleSlots: 2 },
  ]);
  assertEquals(s.hosts, [
    { host: "mac", slots: 2, idleSlots: 1 },
    { host: "vm", slots: 1, idleSlots: 1 },
  ]);
});

test("sampler writes only on change: no row when nothing changed", () => {
  const db = memDb();
  assertEquals(recordCapacitySamples(db, state(1, 1, 2, 1), iso(T0)), 2);
  assertEquals(recordCapacitySamples(db, state(1, 1, 2, 1, 5), iso(T0 + 5000)), 0, "unchanged (only ageing) → nothing written");
  assertEquals(count(db, "capacity_samples"), 1);
  assertEquals(recordCapacitySamples(db, state(2, 1, 2, 1), iso(T0 + 10_000)), 1, "type changed, host unchanged");
  assertEquals(count(db, "capacity_samples"), 2);
  assertEquals(count(db, "capacity_host_samples"), 1);
});

test("a type that disappears is closed with an all-zero row", () => {
  const db = memDb();
  recordCapacitySamples(db, state(1, 0, 1, 1), iso(T0));
  recordCapacitySamples(db, { types: [], hosts: [] }, iso(T0 + 1000));
  const last = db.all<{ queued: number; capable_slots: number }>("SELECT * FROM capacity_samples ORDER BY id DESC LIMIT 1")[0];
  assertEquals([last.queued, last.capable_slots], [0, 0]);
  assertEquals(recordCapacitySamples(db, { types: [], hosts: [] }, iso(T0 + 2000)), 0);
});

/** Hour 10:00–11:00: 0–15 min queued=2 with 0 idle of 2; 15–45 queued=2 with 1 idle; 45–60 queued=0, 2 idle. */
function seedHour(db: SqliteDb) {
  recordCapacitySamples(db, state(2, 2, 2, 0), iso(T0));
  recordCapacitySamples(db, state(2, 1, 2, 1, 15 * 60), iso(T0 + 15 * 60_000));
  recordCapacitySamples(db, state(0, 0, 2, 2), iso(T0 + 45 * 60_000));
  db.run("INSERT INTO agent_job_attempts VALUES ('k1','p','senior:feature',?,?,'w','x')", [iso(T0 - 600_000), iso(T0 + 60_000)]);
  db.run("INSERT INTO agent_job_attempts VALUES ('k2','p','senior:feature',?,?,'w','x')", [iso(T0), iso(T0 + 120_000)]);
}

test("rollup: time-weighted arithmetic, idle-while-queued and wait percentiles", () => {
  const db = memDb();
  seedHour(db);
  const r = rollupCapacity(db, T0 + H + 60_000);
  assertEquals(r.hours, 1);
  const row = db.all<Record<string, number>>("SELECT * FROM capacity_hourly WHERE job_type = 'senior:feature'")[0];
  assertEquals(row.avg_queued, 1.5); // 2 for 45 of 60 minutes
  assertEquals(row.max_queued, 2);
  assertEquals(row.max_oldest_queued_age_s, 45 * 60);
  assertEquals(row.idle_slot_minutes, 30 + 30); // 1×30 + 2×15
  assertEquals(row.busy_slot_minutes, 2 * 15 + 1 * 30);
  assertEquals(row.capable_slot_minutes, 120);
  assertEquals(row.queued_minutes, 45);
  assertEquals(row.idle_minutes, 45);
  assertEquals(row.idle_while_queued_minutes, 30, "idle capacity on the fleet while senior:feature queued");
  assertEquals([row.wait_p50_s, row.wait_p90_s, row.wait_max_s, row.jobs_started], [120, 660, 660, 2]);
});

test("rollup re-run is idempotent, and a missed hour is caught up", () => {
  const db = memDb();
  seedHour(db);
  rollupCapacity(db, T0 + H + 60_000);
  const before = db.all("SELECT * FROM capacity_hourly ORDER BY id");
  assertEquals(rollupCapacity(db, T0 + H + 120_000).rows, 0);
  assertEquals(db.all("SELECT * FROM capacity_hourly ORDER BY id"), before);
  // App down for two hours: both complete hours are folded on the next run, the state carried in.
  rollupCapacity(db, T0 + 3 * H + 1000);
  const hours = db.all<{ hour: string; idle_slot_minutes: number }>("SELECT hour, idle_slot_minutes FROM capacity_hourly ORDER BY hour");
  assertEquals(hours.map((h) => h.hour), [iso(T0), iso(T0 + H), iso(T0 + 2 * H)]);
  assertEquals(hours[1].idle_slot_minutes, 120);
});

test("retention: raw rows older than 48h are deleted (latest per key kept), hourly rows kept", () => {
  const db = memDb();
  seedHour(db);
  rollupCapacity(db, T0 + H + 1);
  rollupCapacity(db, T0 + 50 * H);
  const raw = db.all<{ sampled_at: string }>("SELECT sampled_at FROM capacity_samples");
  assertEquals(raw.map((r) => r.sampled_at), [iso(T0 + 45 * 60_000)], "only the carried-in state survives");
  assertEquals(count(db, "capacity_host_samples"), 1);
  assert(db.all("SELECT * FROM capacity_hourly WHERE hour = ?", [iso(T0)]).length === 1, "hourly row kept");
  // Hourly rows older than a year go.
  rollupCapacity(db, T0 + 367 * 24 * H);
  assertEquals(db.all("SELECT * FROM capacity_hourly WHERE hour = ?", [iso(T0)]).length, 0);
});

test("capacitySummary: 24h tiles from raw samples, 7d from the hourly rollup", () => {
  const db = memDb();
  seedHour(db);
  const now = T0 + H;
  const day = capacitySummary(db, { since: "24h", nowMs: now });
  assertEquals(day.source, "raw");
  assertEquals(day.jobTypes, ["senior:feature"]);
  assertEquals(day.hosts, ["mac"]);
  assertEquals(day.tiles.deepestQueue, 2);
  assertEquals(day.tiles.waitP90S, 660);
  // The whole range is 24h but data starts at T0: percentages are over the covered hour.
  assertEquals(day.tiles.pctTimeQueued, 75);
  assertEquals(day.tiles.pctTimeIdle, 75);
  assertEquals(day.tiles.pctTimeIdleWhileQueued, 50);
  const hour = day.series.find((p) => p.t === iso(T0));
  assert(hour);
  assertEquals(hour?.utilisationPct, 50);
  rollupCapacity(db, now + 1);
  const week = capacitySummary(db, { since: "7d", nowMs: now + 1 });
  assertEquals(week.source, "hourly");
  assertEquals(week.series.length, 1);
  assertEquals(week.tiles.pctTimeIdleWhileQueued, 50);
  assertEquals(parseCapacityRange("1y"), null);
  assertEquals(parseCapacityRange(undefined), "24h");
});

test("sampleCapacity (poller pass) records the sweep's jobs and is change-only across passes", async () => {
  const { sampleCapacity } = await import("./activationPasses.ts");
  const db = memDb();
  // The pass also records the pipeline sample (migration 240 + the PR tracking view) and prunes the
  // activation ledger (migration 119); without them
  // the swallowed "no such table" error would let this test pass without exercising it.
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/119_agent_job_activations.sql", import.meta.url)), "utf8"));
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/254_pipeline_samples.sql", import.meta.url)), "utf8"));
  // ...and prunes the activation history (migration 294, issue #683).
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/294_job_activation_events.sql", import.meta.url)), "utf8"));
  db.exec(
    `CREATE VIEW "${trackingTargetFor("pull_requests").view}" AS SELECT 'converging' AS status, 'converging' AS derived_status, NULL AS incident_key, NULL AS process_key, NULL AS termination_reason, NULL AS termination_process_key, NULL AS merged_at, NULL AS acknowledged_at`,
  );
  const data = { source: () => ({ db }) } as never;
  const jobs = [{ type: "senior:feature", worker: null, firstSeenAt: iso(T0) }];
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => errors.push(a);
  try {
    assertEquals(sampleCapacity(data, jobs, T0 + 60_000), true, "required writes succeeded");
  } finally {
    console.error = origError;
  }
  assertEquals(errors, [], "the capacity + pipeline pass logs no swallowed error");
  const pipe = db.all<{ ready: number; convergence: number }>("SELECT ready, convergence FROM pipeline_samples");
  assertEquals(pipe.map((r) => [r.ready, r.convergence]), [[1, 1]]);
  const n = count(db, "capacity_samples");
  assert(n >= 1);
  sampleCapacity(data, jobs, T0 + 65_000);
  assertEquals(count(db, "capacity_samples"), n, "an unchanged pass writes nothing");
  const row = db.all<{ queued: number; oldest_queued_age_s: number }>(
    "SELECT * FROM capacity_samples WHERE job_type = 'senior:feature'",
  )[0];
  assertEquals([row.queued, row.oldest_queued_age_s], [1, 60]);
});

test("sampler records a re-anchored oldest queued job even when every count is unchanged", () => {
  const db = memDb();
  recordCapacitySamples(db, state(1, 1, 2, 1, 0), iso(T0));
  // 10 min later the oldest job is a NEW arrival (age 30s), counts identical.
  assertEquals(recordCapacitySamples(db, state(1, 1, 2, 1, 30), iso(T0 + 600_000)) >= 1, true);
});

test("pruneCapacity keeps each key's last pre-cutoff sample as the window's carried-in state", () => {
  const db = memDb();
  const now = T0 + 70 * 3_600_000;
  recordCapacitySamples(db, state(1, 0, 2, 2, 0), iso(now - 60 * 3_600_000));
  recordCapacitySamples(db, state(3, 0, 2, 2, 0), iso(now - 3_600_000));
  pruneCapacity(db, now);
  const rows = db.all<{ queued: number }>("SELECT queued FROM capacity_samples WHERE job_type = 'senior:feature' ORDER BY id");
  assertEquals(rows.map((r) => r.queued), [1, 3]);
});

test("rollupCapacity catches up a long outage from raw data still present (pruning ran after)", () => {
  const db = memDb();
  recordCapacitySamples(db, state(1, 0, 2, 2, 0), iso(T0));
  const now = T0 + 72 * 3_600_000;
  const r = rollupCapacity(db, now);
  assertEquals(r.hours, 72);
});

test("capacitySummary normalises a partial bucket by its real duration", () => {
  const db = memDb();
  recordCapacitySamples(db, state(0, 0, 6, 6, 0), iso(T0));
  const s = capacitySummary(db, { since: "24h", nowMs: T0 + 15 * 60_000 });
  assertEquals(s.series.at(-1)?.idleSlots, 6);
  assertEquals(s.tiles.pctTimeIdle, 100);
});

test("capacitySummary: the first raw bucket averages the queue only over observed time", () => {
  const db = memDb();
  recordCapacitySamples(db, state(4, 0, 2, 2, 0), iso(T0 + 30 * 60_000));
  const s = capacitySummary(db, { since: "24h", nowMs: T0 + H });
  assertEquals(s.series.at(-1)?.queued, 4);
});

test("capacitySummary: an hourly range starts on an hour boundary so whole-hour totals are not mis-scaled", () => {
  const db = memDb();
  recordCapacitySamples(db, state(0, 0, 1, 1, 0), iso(T0 - 2 * H));
  rollupCapacity(db, T0 + H);
  // 7d before 10:45 is 10:45 seven days ago; data hour 08:00 sits well inside, but anchor the range so
  // the FIRST data hour is the clipped one.
  const nowMs = T0 - 2 * H + 7 * 24 * H + 45 * 60_000;
  const s = capacitySummary(db, { since: "7d", nowMs });
  assertEquals(s.from, iso(T0 - 2 * H));
  assertEquals(s.series[0]?.idleSlots, 1);
});

test("rollup defers (no throw, nothing written) while another async transaction holds the shared connection", async () => {
  const db = memDb();
  seedHour(db);
  // An async unit (e.g. answer-escalation's `data.tx`) opens a transaction and yields mid-way.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const foreign = (async () => {
    db.exec("BEGIN");
    await gate;
    db.run("INSERT INTO capacity_host_samples (host, sampled_at, slots, idle_slots) VALUES ('h', ?, 1, 1)", [iso(T0)]);
    db.exec("COMMIT");
  })();
  const r = rollupCapacity(db, T0 + H + 60_000);
  assertEquals([r.deferred, r.rows], [true, 0]);
  release();
  await foreign; // the foreign transaction completes intact
  assertEquals(count(db, "capacity_hourly"), 0);
  const again = rollupCapacity(db, T0 + H + 60_000);
  assertEquals(again.deferred, false);
  assert(count(db, "capacity_hourly") > 0, "the deferred hour rolls on the next pass");
});

test("deriveCapacityState keeps a colonless job the poller classified as agent (compiled type, #1263 review)", () => {
  const s = deriveCapacityState(
    [
      { type: "researcher", worker: null, firstSeenAt: null, agent: true },
      { type: "researcher", worker: "w1", firstSeenAt: null, agent: true },
      { type: "pr.readiness-probe", worker: null, firstSeenAt: null },
    ],
    [],
    { now: 0 },
  );
  assertEquals(
    s.types.map((t) => [t.jobType, t.queued, t.running]),
    [["researcher", 1, 1]],
  );
});

// ── Issue #1343: coverage, idle-while-queued and the fleet-wide deepest queue ─────────────────────

function twoTypes(db: SqliteDb) {
  // senior:feature peaks at 3 for 10:00–10:20; senior:rebase peaks at 4 for 10:30–10:50. Never together.
  const at = (ms: number, f: number, r: number) =>
    recordCapacitySamples(
      db,
      {
        types: [
          { jobType: "senior:feature", queued: f, oldestQueuedAgeS: 0, running: 0, capableSlots: 2, idleSlots: 0 },
          { jobType: "senior:rebase", queued: r, oldestQueuedAgeS: 0, running: 0, capableSlots: 2, idleSlots: 0 },
        ],
        hosts: [{ host: "mac", slots: 2, idleSlots: 0 }],
      },
      iso(ms),
    );
  at(T0, 3, 0);
  at(T0 + 20 * 60_000, 0, 0);
  at(T0 + 30 * 60_000, 0, 4);
  at(T0 + 50 * 60_000, 0, 1);
}

test("#1343 deepest queue: two types peaking at different times are not added together (raw and hourly)", () => {
  const db = memDb();
  twoTypes(db);
  const day = capacitySummary(db, { since: "24h", nowMs: T0 + H });
  assertEquals(day.tiles.deepestQueue, 4);
  assertEquals(day.tiles.deepestQueueApprox, false);
  rollupCapacity(db, T0 + H + 1);
  const week = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1 });
  assertEquals(week.tiles.deepestQueue, 4);
  assertEquals(week.tiles.deepestQueueApprox, false);
  // An hour rolled up before migration 177 has no fleet max → summed per-type peaks, flagged.
  db.run("UPDATE capacity_hourly SET fleet_max_queued = NULL");
  db.run("DELETE FROM capacity_hourly_all"); // ...and no all-types aggregate (before migration 202)
  const legacy = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1 });
  assertEquals(legacy.tiles.deepestQueue, 7);
  assertEquals(legacy.tiles.deepestQueueApprox, true);
});

test("#1343 coverage: a range longer than the sampled history reports its real coverage; waits are clamped", () => {
  const db = memDb();
  seedHour(db);
  // An activation long before sampling started must not leak into the p90 of the covered span.
  db.run("INSERT INTO agent_job_attempts VALUES ('k0','p','senior:feature',?,?,'w','x')", [iso(T0 - 10 * H), iso(T0 - 6 * H)]);
  const day = capacitySummary(db, { since: "24h", nowMs: T0 + 32 * 60_000 });
  assertEquals(day.tiles.coveredFrom, iso(T0));
  assertEquals(day.tiles.coveredMinutes, 32);
  assertEquals(day.tiles.waitP90S, 660);
  const empty = capacitySummary(memDb(), { since: "24h", nowMs: T0 });
  assertEquals([empty.tiles.coveredFrom, empty.tiles.coveredMinutes, empty.tiles.utilisationPct], [null, 0, null]);
});

test("#1343 idle-while-queued is 0 when nothing was queued; utilisation is reported", () => {
  const db = memDb();
  recordCapacitySamples(db, state(0, 1, 4, 3), iso(T0));
  const day = capacitySummary(db, { since: "24h", nowMs: T0 + H });
  assertEquals(day.tiles.pctTimeIdleWhileQueued, 0);
  assertEquals(day.tiles.pctTimeIdle, 100);
  assertEquals(day.tiles.utilisationPct, 25);
});

test("#1343 acceptance: 16 busy slots and 50 queued → high utilisation and the queue at that moment", () => {
  const db = memDb();
  recordCapacitySamples(db, state(50, 16, 16, 0), iso(T0));
  const day = capacitySummary(db, { since: "24h", nowMs: T0 + 30 * 60_000 });
  assertEquals(day.tiles.utilisationPct, 100);
  assertEquals(day.tiles.deepestQueue, 50);
  assertEquals(day.tiles.pctTimeIdleWhileQueued, 0);
  assertEquals(day.tiles.coveredMinutes, 30);
});

test("#1343 hourly coverage starts at the first sample and stops at the last rolled hour; waits clamp to it", () => {
  const db = memDb();
  recordCapacitySamples(db, state(1, 1, 2, 1), iso(T0 + 30 * 60_000));
  // Before sampling started, inside the first (partial) hour, and after the last rolled hour.
  db.run("INSERT INTO agent_job_attempts VALUES ('pre','p','senior:feature',?,?,'w','x')", [iso(T0), iso(T0 + 10 * 60_000)]);
  db.run("INSERT INTO agent_job_attempts VALUES ('in','p','senior:feature',?,?,'w','x')", [iso(T0 + 40 * 60_000), iso(T0 + 41 * 60_000)]);
  db.run("INSERT INTO agent_job_attempts VALUES ('post','p','senior:feature',?,?,'w','x')", [iso(T0 + 2 * H), iso(T0 + 2 * H + 5 * 60_000 + 3_000)]);
  rollupCapacity(db, T0 + 2 * H);
  const week = capacitySummary(db, { since: "7d", nowMs: T0 + 2 * H + 15 * 60_000 });
  assertEquals(week.tiles.coveredFrom, iso(T0 + 30 * 60_000));
  assertEquals(week.tiles.coveredMinutes, 90);
  assertEquals(week.tiles.waitP90S, 60);
  assertEquals(week.tiles.waitP90Approx, false);
});

test("#1343 90d waits: hours older than the activation ledger keep their hourly p90, flagged approximate", () => {
  const db = memDb();
  seedHour(db);
  rollupCapacity(db, T0 + H + 1);
  db.run("DELETE FROM agent_job_attempts"); // pruned by the 30-day ledger retention
  db.run("UPDATE capacity_hourly SET wait_hist = NULL"); // rolled before migration 203...
  db.run("DELETE FROM capacity_hourly_all"); // ...and 202
  const later = capacitySummary(db, { since: "90d", nowMs: T0 + 40 * 24 * H });
  assertEquals(later.tiles.waitP90S, 660);
  assertEquals(later.tiles.waitP90Approx, true);
});

test("#1343 90d waits: the hour straddling the ledger cutoff keeps its hourly p90 (approximate)", () => {
  const db = memDb();
  seedHour(db);
  rollupCapacity(db, T0 + H + 1);
  db.run("DELETE FROM agent_job_attempts"); // the straddling hour's activations were pruned
  db.run("UPDATE capacity_hourly SET wait_hist = NULL"); // legacy hour (before migrations 202/203)
  db.run("DELETE FROM capacity_hourly_all");
  // Cutoff lands 15 min into the seeded hour [T0, T0+H).
  const later = capacitySummary(db, { since: "90d", nowMs: T0 + 30 * 24 * H + 15 * 60_000 });
  assertEquals(later.tiles.waitP90S, 660);
  assertEquals(later.tiles.waitP90Approx, true);
});

test("maxConcurrentQueued applies simultaneous changes together and scales to many samples", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  // Type A drops 5→0 at the same instant type B rises 0→5: the true peak stays 5, never 10 or 0-mid-step.
  const a = [{ sampled_at: iso(0), queued: 5 }, { sampled_at: iso(1000), queued: 0 }];
  const b = [{ sampled_at: iso(0), queued: 0 }, { sampled_at: iso(1000), queued: 5 }];
  assertEquals(maxConcurrentQueued([a, b], 0, 2000), 5);
  const many = Array.from({ length: 20_000 }, (_, i) => ({ sampled_at: iso(i * 1000), queued: i % 7 }));
  const started = Date.now();
  assertEquals(maxConcurrentQueued([many, many], 0, 20_000_000), 12);
  assert(Date.now() - started < 2000, "peak sweep must be sub-quadratic");
});

// ── Issue #1265: true all-types aggregation, mergeable waits, host-filtered idle-while-queued ─────

function twoTypesStaggered(db: SqliteDb) {
  // senior:feature queues 0:00–0:20, senior:rebase queues 0:30–0:50: never at the same time.
  const at = (ms: number, f: number, r: number, idle: number, hostIdle: { mac: number; vm: number }) =>
    recordCapacitySamples(
      db,
      {
        types: [
          { jobType: "senior:feature", queued: f, oldestQueuedAgeS: 0, running: 0, capableSlots: 2, idleSlots: idle },
          { jobType: "senior:rebase", queued: r, oldestQueuedAgeS: 0, running: 0, capableSlots: 2, idleSlots: idle },
        ],
        hosts: [
          { host: "mac", slots: 1, idleSlots: hostIdle.mac },
          { host: "vm", slots: 1, idleSlots: hostIdle.vm },
        ],
      },
      iso(ms),
    );
  // Idle capacity only on "vm", the whole hour.
  at(T0, 1, 0, 1, { mac: 0, vm: 1 });
  at(T0 + 20 * 60_000, 0, 0, 1, { mac: 0, vm: 1 });
  at(T0 + 30 * 60_000, 0, 1, 1, { mac: 0, vm: 1 });
  at(T0 + 50 * 60_000, 0, 0, 1, { mac: 0, vm: 1 });
}

test("#1265 all-types: queued and idle-while-queued minutes come from the simultaneous state (raw and hourly)", () => {
  const db = memDb();
  twoTypesStaggered(db);
  // Each type queued 20 min; together the fleet had a queue for 40 of 60 minutes (a fold took max = 20).
  const day = capacitySummary(db, { since: "24h", nowMs: T0 + H });
  assertEquals(day.tiles.pctTimeQueued, round(40 / 60));
  assertEquals(day.tiles.pctTimeIdleWhileQueued, round(40 / 60));
  rollupCapacity(db, T0 + H + 1);
  const all = db.all<Record<string, number>>("SELECT * FROM capacity_hourly_all")[0];
  assertEquals([all.queued_minutes, all.idle_while_queued_minutes, all.max_queued], [40, 40, 1]);
  const week = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1 });
  assertEquals(week.tiles.pctTimeQueued, round(40 / 60));
  assertEquals(week.tiles.pctTimeIdleWhileQueued, round(40 / 60));
  assertEquals(week.tiles.deepestQueueApprox, false);
  // A single type still reads its own row.
  const one = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1, jobType: "senior:rebase" });
  assertEquals(one.tiles.pctTimeQueued, round(20 / 60));
});

function round(f: number) {
  return Math.round(f * 100 * 100) / 100;
}

test("#1265 host filter: hourly idle-while-queued is recomputed against the host's idle capacity", () => {
  const db = memDb();
  twoTypesStaggered(db);
  rollupCapacity(db, T0 + H + 1);
  const mac = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1, host: "mac" });
  assertEquals(mac.tiles.pctTimeIdleWhileQueued, 0, "mac never had an idle slot");
  const vm = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1, host: "vm" });
  assertEquals(vm.tiles.pctTimeIdleWhileQueued, round(40 / 60));
  const macType = capacitySummary(db, { since: "7d", nowMs: T0 + H + 1, host: "mac", jobType: "senior:feature" });
  assertEquals(macType.tiles.pctTimeIdleWhileQueued, 0);
});

test("#1265 waits: all-types p90 pools every type; >30d hours merge stored distributions exactly", () => {
  const db = memDb();
  twoTypesStaggered(db);
  // 9 fast feature waits (10s) and 1 slow rebase wait (600s): pooled p90 = 10, not max(per-type p90) = 600.
  for (let i = 0; i < 9; i++) {
    db.run("INSERT INTO agent_job_attempts VALUES (?,'p','senior:feature',?,?,'w','x')", [`f${i}`, iso(T0 + 60_000), iso(T0 + 70_000)]);
  }
  db.run("INSERT INTO agent_job_attempts VALUES ('r','p','senior:rebase',?,?,'w','x')", [iso(T0), iso(T0 + 600_000)]);
  rollupCapacity(db, T0 + H + 1);
  const all = db.all<{ wait_p90_s: number; wait_hist: string }>("SELECT wait_p90_s, wait_hist FROM capacity_hourly_all")[0];
  assertEquals(all.wait_p90_s, 10);
  assertEquals(JSON.parse(all.wait_hist), [[10, 9], [600, 1]]);
  db.run("DELETE FROM agent_job_attempts"); // pruned by the 30-day ledger retention
  const later = capacitySummary(db, { since: "90d", nowMs: T0 + 40 * 24 * H });
  assertEquals(later.tiles.waitP90S, 10);
  assertEquals(later.tiles.waitP90Approx, false);
  const rebase = capacitySummary(db, { since: "90d", nowMs: T0 + 40 * 24 * H, jobType: "senior:rebase" });
  assertEquals([rebase.tiles.waitP90S, rebase.tiles.waitP90Approx], [600, false]);
});

test("#1265 waits: a mid-hour ledger cutoff never counts the straddling hour's activations twice", () => {
  const db = memDb();
  twoTypesStaggered(db);
  for (let i = 0; i < 9; i++) {
    db.run("INSERT INTO agent_job_attempts VALUES (?,'p','senior:feature',?,?,'w','x')", [`f${i}`, iso(T0 + 60_000), iso(T0 + 70_000)]);
  }
  db.run("INSERT INTO agent_job_attempts VALUES ('r','p','senior:rebase',?,?,'w','x')", [iso(T0), iso(T0 + 600_000)]);
  rollupCapacity(db, T0 + H + 1);
  // Cutoff 5 min into [T0, T0+H): the 600s wait (activated at T0+10m) is still in the ledger AND in the hour's histogram.
  const later = capacitySummary(db, { since: "90d", nowMs: T0 + 30 * 24 * H + 5 * 60_000 });
  assertEquals([later.tiles.waitP90S, later.tiles.waitP90Approx], [10, false]);
});

test("#1265 wait histograms merge and yield nearest-rank percentiles", () => {
  const h = mergeWaitHists([waitHist([1, 2, 2]), waitHist([2, 9])]);
  assertEquals(h, [[1, 1], [2, 3], [9, 1]]);
  assertEquals([histPercentile(h, 50), histPercentile(h, 90), histPercentile([], 90)], [2, 9, null]);
  assertEquals(parseWaitHist("nope"), null);
  assertEquals(parseWaitHist(null), null);
});

test("sampleCapacity reports failure when a required pipeline write fails (issue #1717)", async () => {
  const { sampleCapacity } = await import("./activationPasses.ts");
  const db = memDb();
  const data = { source: () => ({ db }) } as never;
  const origError = console.error;
  console.error = () => {};
  try {
    assertEquals(sampleCapacity(data, [{ type: "senior:feature", worker: null, firstSeenAt: iso(T0) }], T0 + 60_000), false);
  } finally {
    console.error = origError;
  }
});
