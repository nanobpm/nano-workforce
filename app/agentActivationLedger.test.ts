// Issue #879: the activation ledger upsert must capture the FIRST activation only, be idempotent on a
// steady state, and never move/clear an earlier activation timestamp — so the SLA escalation reads a
// stable never-started-vs-activated signal regardless of how many poll passes observe the job.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import {
  agentJobAttempts,
  getAgentJobActivation,
  pruneAgentActivationLedger,
  recordAgentJobObservation,
} from "./agentActivationLedger.ts";
import { DELIVERY_GRAPH_PROCESS_ID } from "./deliveryGraphCompiler.ts";
import { agentActivationLedgerKey } from "./activationPasses.ts";
import { memDataFor } from "../test/worldDb.ts";

function ledger() {
  return memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql", "234_agent_job_attempts_worker_changed.sql"]).data;
}

test("first observation of a queued job records first_seen_at, no activation", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, {
    processInstanceKey: "PI-1",
    jobType: "senior:feature",
    worker: null,
    now: "t0",
  });
  const row = await getAgentJobActivation(data, "PI-1", "senior:feature");
  assertEquals(row?.first_seen_at, "t0");
  assertEquals(row?.activated_at, null);
  assertEquals(row?.worker, null);
});

test("a later observation with a worker records the activation", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-2", jobType: "senior:feature", worker: null, now: "t0" });
  await recordAgentJobObservation(data, {
    processInstanceKey: "PI-2",
    jobType: "senior:feature",
    worker: "agent-a",
    now: "t1",
  });
  const row = await getAgentJobActivation(data, "PI-2", "senior:feature");
  assertEquals(row?.first_seen_at, "t0");
  assertEquals(row?.activated_at, "t1");
  assertEquals(row?.worker, "agent-a");
});

test("the FIRST activation is sticky — a later re-observation never moves it", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-3", jobType: "senior:feature", worker: "agent-a", now: "t1" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI-3", jobType: "senior:feature", worker: "agent-b", now: "t2" });
  const row = await getAgentJobActivation(data, "PI-3", "senior:feature");
  assertEquals(row?.activated_at, "t1");
  assertEquals(row?.worker, "agent-a");
});

test("observations are keyed by (instance, jobType) — distinct jobs do not collide", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-4", jobType: "senior:conformance", worker: null, now: "t0" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI-4", jobType: "senior:retro", worker: "agent-c", now: "t0" });
  const conf = await getAgentJobActivation(data, "PI-4", "senior:conformance");
  const retro = await getAgentJobActivation(data, "PI-4", "senior:retro");
  assertEquals(conf?.activated_at, null);
  assertEquals(retro?.worker, "agent-c");
});

test("an empty-string worker is treated as not-yet-activated", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-5", jobType: "senior:feature", worker: "", now: "t0" });
  const row = await getAgentJobActivation(data, "PI-5", "senior:feature");
  assertEquals(row?.activated_at, null);
  assertEquals(row?.worker, null);
});

test("a new job key (a retry) RESETS the row — an activated attempt followed by an unactivated retry reads never-activated", async () => {
  // Issue #879 review: implement-cell/merge-cell/merge-loop retry the SAME (instance, jobType), so a
  // sticky first-activation would make a queued retry read the EARLIER attempt's worker and misdiagnose
  // it as started/hung. The attempt's engine jobKey discriminates them.
  const data = ledger();
  // Attempt 1: activated by agent-a.
  await recordAgentJobObservation(data, { processInstanceKey: "PI-6", jobType: "senior:feature", worker: "agent-a", jobKey: "J1", now: "t1" });
  // A steady re-observation of the SAME attempt never moves the first activation.
  await recordAgentJobObservation(data, { processInstanceKey: "PI-6", jobType: "senior:feature", worker: "agent-a", jobKey: "J1", now: "t2" });
  let row = await getAgentJobActivation(data, "PI-6", "senior:feature");
  assertEquals(row?.activated_at, "t1");
  assertEquals(row?.worker, "agent-a");
  // Attempt 2 (retry): a DIFFERENT jobKey, still queued → the row resets to the current attempt.
  await recordAgentJobObservation(data, { processInstanceKey: "PI-6", jobType: "senior:feature", worker: null, jobKey: "J2", now: "t3" });
  row = await getAgentJobActivation(data, "PI-6", "senior:feature");
  assertEquals(row?.first_seen_at, "t3");
  assertEquals(row?.activated_at, null);
  assertEquals(row?.worker, null);
  assertEquals(row?.job_key, "J2");
});

test("a new job key that is itself activated reflects the CURRENT attempt's worker, not the prior one", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-7", jobType: "senior:trial-merge", worker: "agent-a", jobKey: "J1", now: "t1" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI-7", jobType: "senior:trial-merge", worker: "agent-b", jobKey: "J2", now: "t2" });
  const row = await getAgentJobActivation(data, "PI-7", "senior:trial-merge");
  assertEquals(row?.activated_at, "t2");
  assertEquals(row?.worker, "agent-b");
  assertEquals(row?.job_key, "J2");
});

test("the SAME job key keeps the first-activation sticky across re-observations", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-8", jobType: "senior:feature", worker: null, jobKey: "J1", now: "t0" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI-8", jobType: "senior:feature", worker: "agent-a", jobKey: "J1", now: "t1" });
  await recordAgentJobObservation(data, { processInstanceKey: "PI-8", jobType: "senior:feature", worker: "agent-b", jobKey: "J1", now: "t2" });
  const row = await getAgentJobActivation(data, "PI-8", "senior:feature");
  assertEquals(row?.first_seen_at, "t0");
  assertEquals(row?.activated_at, "t1");
  assertEquals(row?.worker, "agent-a");
});

// ── Issue #1262: per-attempt history, non-agent exclusion, bounded pruning ──────────────────────────

test("a retry keeps the earlier attempt's queue wait in agent_job_attempts", async () => {
  const data = ledger();
  const obs = (jobKey: string, worker: string | null, now: string) =>
    recordAgentJobObservation(data, { processInstanceKey: "PI-R", jobType: "senior:feature", worker, jobKey, now });
  await obs("J1", null, "2026-12-15T10:00:00.000Z");
  await obs("J1", "w1", "2026-12-15T10:30:00.000Z");
  await obs("J2", null, "2026-12-15T11:00:00.000Z"); // retry: the 119 row resets…
  const attempts = await agentJobAttempts(data).find({});
  const byKey = new Map(attempts.map((a) => [a.job_key, a]));
  // …but the first attempt's 30-minute wait survives.
  assertEquals(byKey.get("J1")?.first_seen_at, "2026-12-15T10:00:00.000Z");
  assertEquals(byKey.get("J1")?.activated_at, "2026-12-15T10:30:00.000Z");
  assertEquals(byKey.get("J2")?.activated_at, null);
  assertEquals((await getAgentJobActivation(data, "PI-R", "senior:feature"))?.job_key, "J2");
});

test("a delivery-graph attempt is stored under its plain job type", async () => {
  const data = ledger();
  await recordAgentJobObservation(data, { processInstanceKey: "PI-D", jobType: "senior:feature@n1_task", worker: null, jobKey: "J9", now: "t0" });
  assertEquals((await agentJobAttempts(data).get("J9"))?.job_type, "senior:feature");
});

test("readiness probes are excluded from the ledger; agent delivery-graph leaves are kept", () => {
  const dg = `${DELIVERY_GRAPH_PROCESS_ID}-abc`;
  assertEquals(agentActivationLedgerKey({ type: "pr.readiness-probe", elementId: "w1_task", processDefinitionId: dg }), null);
  assertEquals(agentActivationLedgerKey({ type: "senior:feature", elementId: "n1_task", processDefinitionId: dg }), "senior:feature@n1_task");
  assertEquals(agentActivationLedgerKey({ type: "pr.readiness-probe" }), null);
});

test("pruning deletes ledger rows unchanged for 30 days and keeps recent ones", async () => {
  const { data, db } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const now = Date.parse("2026-12-16T00:00:00.000Z");
  const old = new Date(now - 31 * 86_400_000).toISOString();
  const recent = new Date(now - 86_400_000).toISOString();
  await recordAgentJobObservation(data, { processInstanceKey: "OLD", jobType: "senior:feature", worker: null, jobKey: "O1", now: old });
  await recordAgentJobObservation(data, { processInstanceKey: "NEW", jobType: "senior:feature", worker: null, jobKey: "N1", now: recent });
  const sqlite = {
    run: (sql: string, params: unknown[] = []) => {
      const r = db.prepare(sql).run(...(params as string[]));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
  };
  assertEquals(pruneAgentActivationLedger(sqlite as never, now), 2);
  assertEquals(await getAgentJobActivation(data, "OLD", "senior:feature"), undefined);
  assert((await getAgentJobActivation(data, "NEW", "senior:feature")) !== undefined);
  assertEquals((await agentJobAttempts(data).find({})).map((a) => a.job_key), ["N1"]);
});

test("pruning keeps a still-open job's rows even when unchanged for 30 days", async () => {
  const { data, db } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const now = Date.parse("2026-12-16T00:00:00.000Z");
  const old = new Date(now - 31 * 86_400_000).toISOString();
  await recordAgentJobObservation(data, { processInstanceKey: "LIVE", jobType: "senior:feature", worker: null, jobKey: "L1", now: old });
  const sqlite = {
    run: (sql: string, params: unknown[] = []) => {
      const r = db.prepare(sql).run(...(params as string[]));
      return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid };
    },
  };
  assertEquals(pruneAgentActivationLedger(sqlite as never, now, ["L1"]), 0);
  assert((await getAgentJobActivation(data, "LIVE", "senior:feature")) !== undefined);
});

test("a compiled agent node whose job type has no colon still records its activation (issue #1262)", () => {
  const dg = `${DELIVERY_GRAPH_PROCESS_ID}-abc`;
  assertEquals(agentActivationLedgerKey({ type: "researcher", elementId: "n2_task", processDefinitionId: dg }), "researcher@n2_task");
  assertEquals(agentActivationLedgerKey({ type: "pr.delivery-connector", elementId: "c1_task", processDefinitionId: dg }), null);
});

test("migration 174 backfills agent_job_attempts from the activation ledger on upgrade (issue #1262)", async () => {
  const { readFileSync } = await import("node:fs");
  const { data, db } = memDataFor(["119_agent_job_activations.sql", "173_capacity_samples.sql"]);
  const ins = db.prepare(
    "INSERT INTO agent_job_activations (id, process_instance_key, job_type, first_seen_at, activated_at, worker, job_key, updated_at) VALUES (?,?,?,?,?,?,?,?)",
  );
  ins.run("PI-Q:senior:feature", "PI-Q", "senior:feature", "t-queued", null, null, "JQ", "t-queued");
  ins.run("PI-R:senior:feature@n1_task", "PI-R", "senior:feature@n1_task", "t-seen", "t-act", "agent-a", "JR", "t-act");
  ins.run("PI-N:senior:feature", "PI-N", "senior:feature", "t0", null, null, null, "t0");
  db.prepare("INSERT INTO agent_job_attempts (job_key, process_instance_key, job_type, first_seen_at, updated_at) VALUES ('JX','PI-X','senior:feature','keep','keep')").run();
  const sql = readFileSync(new URL("../db/migrations/174_backfill_agent_job_attempts.sql", import.meta.url), "utf8");
  db.exec(sql);
  db.exec(sql); // idempotent
  const q = await agentJobAttempts(data).get("JQ");
  assertEquals([q?.first_seen_at, q?.activated_at, q?.worker], ["t-queued", null, null]);
  const r = await agentJobAttempts(data).get("JR");
  assertEquals([r?.job_type, r?.first_seen_at, r?.activated_at, r?.worker], ["senior:feature", "t-seen", "t-act", "agent-a"]);
  assertEquals((await agentJobAttempts(data).get("JX"))?.first_seen_at, "keep");
  assertEquals(db.prepare("SELECT COUNT(*) AS n FROM agent_job_attempts").get()?.n, 3);
  // A live job then observed by the poller keeps its backfilled age.
  await recordAgentJobObservation(data, { processInstanceKey: "PI-Q", jobType: "senior:feature", worker: "agent-b", jobKey: "JQ", now: "t-later" });
  assertEquals((await agentJobAttempts(data).get("JQ"))?.first_seen_at, "t-queued");
});

test("a job re-leased to a different worker keeps the first worker and records the change", async () => {
  const data = ledger();
  const base = { processInstanceKey: "PI-RL", jobType: "senior:feature", jobKey: "JK-RL" };
  await recordAgentJobObservation(data, { ...base, worker: "agent-a", now: "t1" });
  await recordAgentJobObservation(data, { ...base, worker: "agent-a", now: "t2" });
  assertEquals((await agentJobAttempts(data).get("JK-RL"))?.worker_changed_at ?? null, null);
  await recordAgentJobObservation(data, { ...base, worker: "agent-b", now: "t3" });
  await recordAgentJobObservation(data, { ...base, worker: "agent-c", now: "t4" });
  const row = await agentJobAttempts(data).get("JK-RL");
  assertEquals(row?.worker, "agent-a");
  assertEquals(row?.worker_changed_at, "t3");
});
