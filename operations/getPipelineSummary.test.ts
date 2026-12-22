import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { deriveCapacityState } from "../app/capacity.ts";
import { pipelineSummary, recordPipeline } from "../app/pipeline.ts";
import { type CollectorTimers, createActivationCollector, setCurrentActivationCollector } from "../app/activationCollector.ts";
import handler from "./getPipelineSummary.ts";

function fixture() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(new URL("../db/migrations/254_pipeline_samples.sql", import.meta.url), "utf8"));
  raw.exec(`CREATE TABLE pull_requests__tracking(status TEXT,derived_status TEXT,incident_key TEXT,process_key TEXT,
 termination_reason TEXT,termination_process_key TEXT,merged_at TEXT,acknowledged_at TEXT);
 INSERT INTO pull_requests__tracking(status,derived_status,incident_key) VALUES ('merged','merged',NULL),('abandoned','abandoned',NULL),
 ('waiting_review','waiting_review',NULL),('waiting_review','waiting_review','parked'),('waiting_deps','waiting_deps',NULL),
 ('waiting_merge','waiting_merge',NULL),('queued','queued',NULL),('merging','merging',NULL);
 -- An unresolved orphan needs attention; a dismissed orphan and an own-reason termination are settled.
 INSERT INTO pull_requests__tracking(status,derived_status,process_key,termination_reason,termination_process_key,acknowledged_at) VALUES
 ('waiting_review','abandoned','k1',NULL,NULL,NULL),('waiting_review','abandoned','k2',NULL,NULL,'t'),
 ('waiting_review','abandoned','k3','handed back','k3',NULL)`);
  return {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as string[])),
    all: <T>(sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as string[])) as T[],
  };
}

test("sample PR stages separately from ready jobs; count slots once; missing minutes stay missing", () => {
  const db = fixture();
  const now = Date.UTC(2026, 1, 1);
  const sample = (time: number, busy: boolean, queued: boolean) =>
    recordPipeline(
      db,
      deriveCapacityState(queued ? [{ type: "senior:feature", worker: null, firstSeenAt: null }] : [], [{
        instance: "one",
        busy,
        live: true,
      }], { now: time, baseTypes: ["senior:feature", "senior:review"] }),
      time,
    );
  sample(now, false, false);
  sample(now + 1, true, true);
  const p = pipelineSummary(db, "24h", now + 1);
  assertEquals({ ...p.latest }, {
    observed: now,
    idle: 1,
    busy: 0,
    ready: 0,
    convergence: 0,
    review: 1,
    dependencies: 1,
    merge_wait: 2,
    merging: 1,
    attention: 2,
    other: 0,
  });
  assertEquals(p.ageMs, 1, "age derives from the sample's own observation time");
  sample(now + 60000, false, true);
  sample(now + 120000, true, true);
  const [hour] = pipelineSummary(db, "7d", now + 3600000).series;
  assertEquals([hour.samples, hour.spare, hour.unclaimed, hour.contended, hour.idle], [3, 1, 1, 1, 0.67]);
  sample(now + 90 * 86400000, false, false);
  assertEquals(db.all("SELECT minute FROM pipeline_samples").length, 3);
});

test("read-only pipeline handler: empty history and invalid range", async () => {
  const db = fixture();
  const app = { data: { source: () => ({ db }) } } as unknown as AppApi;
  const read = (since: string) => handler({ req: { headers: new Headers() }, query: { since } } as never, app);
  const res = await read("30d") as { status: number; body: { latest: unknown; series: unknown[]; ageMs: unknown; collector: unknown } };
  assertEquals([res.status, res.body.latest, res.body.series, res.body.ageMs, res.body.collector], [200, null, [], null, null]);
  assertEquals((await read("junk") as { status: number }).status, 400);
});

test("pipeline handler projects a non-null sample age and the full collector health (issue #1729)", async () => {
  const db = fixture();
  const observed = Date.now() - 5_000;
  recordPipeline(db, deriveCapacityState([], [{ instance: "one", busy: false, live: true }], { now: observed, baseTypes: ["senior:feature"] }), observed);
  let now = 1_000;
  const timers: CollectorTimers = { now: () => now, setTimeout: () => () => {} };
  const c = createActivationCollector({ timers, intervalMs: 60_000, scan: () => Promise.resolve("complete") });
  setCurrentActivationCollector(c);
  try {
    c.start();
    await new Promise((r) => setImmediate(r));
    now = 2_000;
    const app = { data: { source: () => ({ db }) } } as unknown as AppApi;
    const res = await handler({ req: { headers: new Headers() }, query: { since: "24h" } } as never, app) as {
      status: number;
      body: { ageMs: number | null; collector: Record<string, unknown> | null };
    };
    assertEquals(res.status, 200);
    assertEquals(typeof res.body.ageMs === "number" && res.body.ageMs >= 0, true, "non-null sample age");
    assertEquals(res.body.collector, {
      phase: "healthy",
      intervalMs: 60_000,
      startedAt: 1_000,
      lastAttemptAt: 1_000,
      lastSuccessAt: 1_000,
      lastDurationMs: 0,
      consecutiveFailures: 0,
      skippedTicks: 0,
    }, "exactly the allow-listed health fields");
    await c.stop();
  } finally {
    setCurrentActivationCollector(null);
  }
});
