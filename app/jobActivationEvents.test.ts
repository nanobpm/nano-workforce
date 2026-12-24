// Issue #683: per-activation history — activation, timeout and reactivation per job, derived stats,
// and bounded truncation.
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import { assertEquals } from "#test-assert";
import { pollAgentActivationsImpl } from "./activationPasses.ts";
import {
  closeVanishedActivations,
  jobActivationStats,
  jobActivationTimeline,
  pruneJobActivationEvents,
  recordJobActivationObservation,
} from "./jobActivationEvents.ts";
import { memDataFor } from "../test/worldDb.ts";

const MIGRATIONS = ["294_job_activation_events.sql", "295_job_activation_stats_view.sql"];

function sqlite(files: readonly string[] = MIGRATIONS): { db: SqliteDb; data: ReturnType<typeof memDataFor>["data"] } {
  const { data: base, db: raw } = memDataFor(files);
  const db: SqliteDb = {
    exec: (sql) => raw.exec(sql),
    run: (sql, params = []) => {
      const r = raw.prepare(sql).run(...(params as never[]));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
    all: <T,>(sql: string, params: unknown[] = []) => raw.prepare(sql).all(...(params as never[])) as T[],
  };
  const data = new Proxy(base, { get: (t, k) => (k === "source" ? () => ({ db }) : Reflect.get(t, k)) });
  return { db, data };
}

const obs = (worker: string | null, deadline: string | null, now: string) => ({
  jobKey: "J1",
  processInstanceKey: "PI-1",
  jobType: "senior:feature@n1_task",
  elementId: "n1_task",
  worker,
  deadline,
  now,
});

test("a steady lease is one activation; a lease extension does not open a new attempt", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, obs(null, null, "2026-01-01T00:00:00Z"));
  assertEquals(jobActivationTimeline(db, "J1").length, 0);
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:01:00Z"));
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:20:00Z", "2026-01-01T00:05:00Z"));
  const rows = jobActivationTimeline(db, "J1");
  assertEquals(rows.length, 1);
  assertEquals(rows[0].attempt, 1);
  assertEquals(rows[0].job_type, "senior:feature");
  assertEquals(rows[0].lease_until, "2026-01-01T00:20:00Z");
  assertEquals(rows[0].ended_at, null);
});

test("a lease taken by another worker closes the first as timed_out and opens attempt 2", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:01:00Z"));
  recordJobActivationObservation(db, obs("w-b", "2026-01-01T00:30:00Z", "2026-01-01T00:12:00Z"));
  const rows = jobActivationTimeline(db, "J1");
  assertEquals(rows.map((r) => [r.attempt, r.worker, r.end_reason]), [
    [1, "w-a", "timed_out"],
    [2, "w-b", null],
  ]);
  assertEquals(rows[0].ended_at, "2026-01-01T00:10:00Z");
});

test("a lapsed lease re-taken by the same worker is a reactivation", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:01:00Z"));
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:40:00Z", "2026-01-01T00:20:00Z"));
  assertEquals(jobActivationTimeline(db, "J1").map((r) => r.end_reason), ["timed_out", null]);
});

test("a job seen queued again times out its lease; reactivation then opens attempt 2", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:01:00Z"));
  recordJobActivationObservation(db, obs(null, null, "2026-01-01T00:11:00Z"));
  recordJobActivationObservation(db, obs(null, null, "2026-01-01T00:12:00Z"));
  recordJobActivationObservation(db, obs("w-b", "2026-01-01T00:30:00Z", "2026-01-01T00:13:00Z"));
  const rows = jobActivationTimeline(db, "J1");
  assertEquals(rows.map((r) => [r.attempt, r.end_reason]), [
    [1, "timed_out"],
    [2, null],
  ]);
});

test("a job vanished from a complete sweep is ended; stats derive from the history", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:00:00Z"));
  recordJobActivationObservation(db, obs("w-b", "2026-01-01T00:30:00Z", "2026-01-01T00:12:00Z"));
  assertEquals(closeVanishedActivations(db, ["other"], "2026-01-01T00:22:00Z"), 1);
  const [s] = jobActivationStats(db);
  assertEquals(s.job_type, "senior:feature");
  assertEquals([s.activations, s.jobs, s.reactivations, s.timeouts, s.open_leases], [2, 1, 1, 1, 0]);
  assertEquals(s.avg_held_s, 600);
  assertEquals(jobActivationTimeline(db, "J1")[1].end_reason, "ended");
});

test("prune drops old closed rows and enforces the row cap, never an open lease", () => {
  const { db } = sqlite();
  for (let i = 0; i < 5; i++) {
    recordJobActivationObservation(db, { ...obs("w", "2026-01-01T01:00:00Z", `2026-01-01T00:0${i}:00Z`), jobKey: `K${i}` });
  }
  closeVanishedActivations(db, ["K4"], "2026-01-01T00:30:00Z");
  // Nothing past retention yet; the cap of 2 keeps the open lease and the newest closed row.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-01-02T00:00:00Z"), 2), 3);
  assertEquals(db.all<{ job_key: string }>("SELECT job_key FROM job_activation_events ORDER BY job_key").map((r) => r.job_key), ["K3", "K4"]);
  // Past retention the closed row goes; the open one stays.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-03-01T00:00:00Z")), 1);
  assertEquals(db.all<{ job_key: string }>("SELECT job_key FROM job_activation_events").map((r) => r.job_key), ["K4"]);
});

test("the activation poll pass records reactivation history across passes", async () => {
  const { db, data } = sqlite(["119_agent_job_activations.sql", "173_capacity_samples.sql", "234_agent_job_attempts_worker_changed.sql", ...MIGRATIONS]);
  const prev = globalThis.fetch;
  const serve = (items: unknown[]) =>
    (() => Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }))) as unknown as typeof fetch;
  const job = { type: "senior:feature", processInstanceKey: "PI-9", jobKey: "J9", state: "CREATED" };
  try {
    globalThis.fetch = serve([{ ...job, worker: "w-a", deadline: "2000-01-01T00:00:00Z" }]);
    await pollAgentActivationsImpl(data, "http://localhost/v2", { "content-type": "application/json" });
    globalThis.fetch = serve([{ ...job, worker: "w-b", deadline: "2999-01-01T00:00:00Z" }]);
    await pollAgentActivationsImpl(data, "http://localhost/v2", { "content-type": "application/json" });
    globalThis.fetch = serve([]);
    await pollAgentActivationsImpl(data, "http://localhost/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals(jobActivationTimeline(db, "J9").map((r) => [r.attempt, r.worker, r.end_reason]), [
    [1, "w-a", "timed_out"],
    [2, "w-b", "ended"],
  ]);
});
