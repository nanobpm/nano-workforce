// Issue #683: per-activation history — activation, timeout and reactivation per job, derived stats,
// and bounded truncation.
import { mock, test } from "node:test";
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
import { trackingTargetFor } from "./instanceTracking.ts";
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
  assertEquals(rows[0].ended_at, "2026-01-01T00:10:00.000Z");
});

test("a same-worker deadline that lapsed between polls is a renewal, not a timeout", () => {
  const { db } = sqlite();
  // Observed at 00:09:30 with deadline 00:10; renewed to 00:20 before the 00:10:30 poll.
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:09:30Z"));
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:20:00Z", "2026-01-01T00:10:30Z"));
  const rows = jobActivationTimeline(db, "J1");
  assertEquals(rows.map((r) => [r.attempt, r.end_reason, r.lease_until]), [[1, null, "2026-01-01T00:20:00Z"]]);
});

test("a worker change compares the old deadline as an instant, not a string", () => {
  const { db } = sqlite();
  // 01:00+02:00 is 23:00Z the day before: already expired at the 00:00Z observation.
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T01:00:00+02:00", "2025-12-31T22:30:00Z"));
  recordJobActivationObservation(db, obs("w-b", "2026-01-01T00:30:00Z", "2026-01-01T00:00:00.000Z"));
  assertEquals(jobActivationTimeline(db, "J1")[0].ended_at, "2025-12-31T23:00:00.000Z");
});

test("pruning keeps the attempt watermark of a timed-out job not yet confirmed gone", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, obs("w-a", "2026-01-01T00:10:00Z", "2026-01-01T00:01:00Z"));
  recordJobActivationObservation(db, obs(null, null, "2026-01-01T00:11:00Z"));
  // Far past retention and over a cap of 0: the queued job's latest row survives.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-06-01T00:00:00Z"), ["J1"], 0), 0);
  recordJobActivationObservation(db, obs("w-b", "2026-06-01T00:10:00Z", "2026-06-01T00:01:00Z"));
  assertEquals(jobActivationTimeline(db, "J1").map((r) => r.attempt), [1, 2]);
  // Once the job is confirmed gone its rows are prunable.
  closeVanishedActivations(db, [], "2026-06-01T00:02:00Z");
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-12-01T00:00:00Z"), [], 0), 2);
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

test("prune drops old closed rows and enforces the row cap, never a live job's open lease", () => {
  const { db } = sqlite();
  for (let i = 0; i < 5; i++) {
    recordJobActivationObservation(db, { ...obs("w", "2026-01-01T01:00:00Z", `2026-01-01T00:0${i}:00Z`), jobKey: `K${i}` });
  }
  closeVanishedActivations(db, ["K4"], "2026-01-01T00:30:00Z");
  // Nothing past retention yet; the cap of 2 keeps the open lease and the newest closed row.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-01-02T00:00:00Z"), ["K4"], 2), 3);
  assertEquals(db.all<{ job_key: string }>("SELECT job_key FROM job_activation_events ORDER BY job_key").map((r) => r.job_key), ["K3", "K4"]);
  // Past retention the closed row goes; the open one stays.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-03-01T00:00:00Z"), ["K4"]), 1);
  assertEquals(db.all<{ job_key: string }>("SELECT job_key FROM job_activation_events").map((r) => r.job_key), ["K4"]);
});

test("prune drops an abandoned job's rows past retention, whether its last lease is open or timed out", () => {
  const { db } = sqlite();
  recordJobActivationObservation(db, { ...obs("w", "2026-01-01T01:00:00Z", "2026-01-01T00:00:00Z"), jobKey: "OPEN" });
  recordJobActivationObservation(db, { ...obs("w", "2026-01-01T01:00:00Z", "2026-01-01T00:00:00Z"), jobKey: "QUEUED" });
  recordJobActivationObservation(db, { ...obs(null, null, "2026-01-01T00:01:00Z"), jobKey: "QUEUED" });
  // Neither job was ever confirmed gone. Inside the retention both stay, even over the row cap.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-01-10T00:00:00Z"), [], 0), 0);
  // Past it, a job the sweep still sees keeps its row; an unseen one does not.
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-02-01T00:00:00Z"), ["OPEN", "QUEUED"], 0), 0);
  assertEquals(pruneJobActivationEvents(db, Date.parse("2026-02-01T00:00:00Z"), []), 2);
});

test("an open lease whose absence can never be confirmed does not survive the poll pass past retention (issue #1992)", async () => {
  const { db, data } = sqlite([
    "119_agent_job_activations.sql",
    "173_capacity_samples.sql",
    "177_capacity_hourly_fleet_max_queued.sql",
    "202_capacity_hourly_all.sql",
    "203_capacity_hourly_wait_hist.sql",
    "234_agent_job_attempts_worker_changed.sql",
    "254_pipeline_samples.sql",
    ...MIGRATIONS,
  ]);
  db.exec(
    `CREATE VIEW "${trackingTargetFor("pull_requests").view}" AS SELECT 'converging' AS status, 'converging' AS derived_status, NULL AS incident_key, NULL AS process_key, NULL AS termination_reason, NULL AS termination_process_key, NULL AS merged_at, NULL AS acknowledged_at`,
  );
  const lease = (jobKey: string) => ({ type: "senior:feature", processInstanceKey: `PI-${jobKey}`, jobKey, state: "CREATED", worker: "w-a", deadline: "2030-01-01T01:00:00Z" });
  const live = lease("LIVE");
  const skipped = lease("SKIPPED");
  let swept: unknown[] = [live, skipped, lease("GONE")];
  // The sweep answers; the targeted read finds SKIPPED (it shifted pages) and always fails for GONE.
  const engine = (_u: string, init: RequestInit) => {
    const jobKey = JSON.parse(String(init.body)).filter?.jobKey;
    if (jobKey === "GONE") return Promise.resolve(new Response("", { status: 500 }));
    return Promise.resolve(new Response(JSON.stringify({ items: jobKey ? [skipped] : swept }), { status: 200 }));
  };
  const prev = globalThis.fetch;
  const keys = () => db.all<{ job_key: string }>("SELECT job_key FROM job_activation_events ORDER BY job_key").map((r) => r.job_key);
  const pollAt = async (iso: string) => {
    mock.timers.setTime(Date.parse(iso));
    assertEquals(await pollAgentActivationsImpl(data, "http://localhost/v2", { "content-type": "application/json" }), "complete");
  };
  mock.timers.enable({ apis: ["Date"] });
  try {
    globalThis.fetch = engine as unknown as typeof fetch;
    await pollAt("2030-01-01T00:00:00Z");
    swept = [live];
    await pollAt("2030-01-14T00:00:00Z");
    assertEquals(keys(), ["GONE", "LIVE", "SKIPPED"]);
    await pollAt("2030-01-16T00:00:00Z");
    assertEquals(keys(), ["LIVE", "SKIPPED"]);
  } finally {
    globalThis.fetch = prev;
    mock.timers.reset();
  }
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

test("a job missing from a sweep but confirmed live by a targeted read keeps its lease open", async () => {
  const { db, data } = sqlite(["119_agent_job_activations.sql", "173_capacity_samples.sql", "234_agent_job_attempts_worker_changed.sql", ...MIGRATIONS]);
  const prev = globalThis.fetch;
  const job = { type: "senior:feature", processInstanceKey: "PI-9", jobKey: "J9", state: "CREATED", worker: "w-a", deadline: "2999-01-01T00:00:00Z" };
  try {
    globalThis.fetch = (() => Promise.resolve(new Response(JSON.stringify({ items: [job] }), { status: 200 }))) as unknown as typeof fetch;
    await pollAgentActivationsImpl(data, "http://localhost/v2", { "content-type": "application/json" });
    // The paged sweep skips J9 (it shifted pages), but the targeted read by jobKey still finds it.
    globalThis.fetch = ((_u: string, init: RequestInit) => {
      const targeted = JSON.parse(String(init.body)).filter?.jobKey === "J9";
      return Promise.resolve(new Response(JSON.stringify({ items: targeted ? [job] : [] }), { status: 200 }));
    }) as unknown as typeof fetch;
    await pollAgentActivationsImpl(data, "http://localhost/v2", { "content-type": "application/json" });
  } finally {
    globalThis.fetch = prev;
  }
  assertEquals(jobActivationTimeline(db, "J9").map((r) => [r.attempt, r.end_reason]), [[1, null]]);
});
