// Issue #1558: attributing compute executions to deliveries, stages, rounds, hosts and agents.
// Synthetic projection rows over the real migration set prove each execution counts once per
// delivery, stage and purpose are separate breakdowns of one total (verification is never counted
// twice), unknown is not zero, and the cohorts state their denominators.
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { computeDb } from "../test/computeDb.ts";
import { computeAgentReport, computeDeliveriesReport, computeDeliveryReport, computeStage, parseComputeRange } from "./computeAttribution.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");

const freshDb = computeDb;

let seq = 0;
interface Exec {
  agent?: string;
  activation?: string;
  job?: string;
  pi?: string | null;
  root?: string | null;
  def?: string | null;
  element?: string | null;
  status?: string;
  kind?: string;
  family?: string;
  cpu?: number | null;
  state?: string;
  at?: string;
}
function exec(db: SqliteDb, e: Exec): void {
  seq += 1;
  const measured = e.cpu !== null && e.cpu !== undefined;
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, tool_call_id, job_key, element_instance_key,
       process_instance_key, root_process_instance_key, process_definition_id, element_id, produced_at, commit_status, command_family,
       command_kind, command_scope, measurement_state, wall_us, user_us, system_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'workspace', ?, ?, ?, 0, ?, ?, ?, ?)`,
    [
      e.agent ?? "A1",
      `H${seq}`,
      e.activation ?? "L1",
      `c${seq}`,
      e.job ?? "J1",
      e.pi === undefined ? "P1" : e.pi,
      e.root === undefined ? "P1" : e.root,
      e.def === undefined ? "implement-cell" : e.def,
      e.element === undefined ? "implement" : e.element,
      e.at ?? "2026-12-20T10:00:00.000Z",
      e.status ?? "COMMITTED",
      e.family ?? "npm",
      e.kind ?? "test",
      measured ? "measured" : (e.state ?? "absent"),
      measured ? 10 : null,
      measured ? e.cpu : null,
      measured ? e.cpu : null,
      measured ? 1000 * (e.cpu ?? 0) : null,
      "2026-12-20T11:00:00.000Z",
      "2026-12-20T11:00:00.000Z",
    ],
  );
}

function unit(db: SqliteDb, id: string, kind: string, opts: { process?: string; pr?: string; parent?: string; status?: string; updated?: string } = {}): void {
  db.run(
    "INSERT INTO delivery_units (unit_id, kind, parent_unit_id, repo, title, pr_key, process_key, delivery_status, status, updated_at) VALUES (?, ?, ?, 'o/r', ?, ?, ?, ?, ?, ?)",
    [id, kind, opts.parent ?? null, id, opts.pr ?? null, opts.process ?? null, opts.status ?? "running", opts.status ?? "running", opts.updated ?? "2026-12-20T11:00:00.000Z"],
  );
}

function pr(db: SqliteDb, key: string, opts: { process?: string; status?: string; merged?: string } = {}): void {
  db.run(
    "INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, merged_at, created_at, updated_at) VALUES (?, 'o/r', 1, 'https://example.com/pr', ?, ?, ?, '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')",
    [key, opts.status ?? "converging", opts.process ?? null, opts.merged ?? null],
  );
}

test("computeStage: separate from purpose, derived from the process definition and element", () => {
  assertEquals(computeStage("implement-cell", "implement"), "implement");
  assertEquals(computeStage("convergence-loop", "review-round"), "review");
  assertEquals(computeStage("merge-loop", "fixci_cell"), "fix-ci");
  assertEquals(computeStage("merge-loop", "be_rebase"), "rebase");
  assertEquals(computeStage("merge-loop", "trial"), "merge");
  assertEquals(computeStage(null, null), "unknown");
  assertEquals(computeStage("dg-7f722f9dca6e", "n6_task"), "other");
  assertEquals(parseComputeRange(undefined), "7d");
  assertEquals(parseComputeRange("1y"), null);
});

test("nested processes and a PR roll up to ONE delivery; each execution counts once", () => {
  const db = freshDb();
  unit(db, "epic:o/r#1", "epic", { process: "ROOT" });
  unit(db, "plan-task:o/r#1#0", "plan-task", { process: "CELL", parent: "epic:o/r#1", pr: "o/r#10" });
  pr(db, "o/r#10", { process: "CONV" });
  // A nested implement-cell (its own pi, rooted in the epic) and the PR's convergence instance.
  exec(db, { pi: "CELL", root: "ROOT", cpu: 100, kind: "build" });
  exec(db, { pi: "CONV", root: "CONV", def: "convergence-loop", element: "review", cpu: 50, kind: "test", agent: "A2", activation: "L9", job: "J9" });
  exec(db, { pi: "ROOT", root: "ROOT", def: "plan-fanout", element: "plan", cpu: 5, kind: "query", agent: "A3" });

  const r = computeDeliveryReport(db, "epic:o/r#1");
  assert(r);
  assertEquals(r.totals.executions, 3);
  assertEquals(r.totals.cpuUs, 155);
  const sum = (b: { cpuUs: number | null }[]) => b.reduce((s, x) => s + (x.cpuUs ?? 0), 0);
  // Stage and purpose partition the SAME total — nothing (incl. verification) is counted twice.
  assertEquals(sum(r.byStage), 155);
  assertEquals(sum(r.byPurpose), 155);
  assertEquals(r.byStage.map((b) => b.key).sort(), ["implement", "plan", "review"]);
  assertEquals(r.activations, 3);
  assertEquals(r.model, null);

  const list = computeDeliveriesReport(db, { since: "7d", nowMs: NOW });
  assertEquals(list.deliveries.length, 1);
  assertEquals(list.deliveries[0].cpuUs, 155);
  assertEquals(list.unattributed.executions, 0);
  // The PR itself has no separate delivery (it rolls up to the epic).
  assertEquals(computeDeliveryReport(db, "pr:o/r#10")?.totals.executions, 0);
});

test("retries, superseded attempts and changed hosts are attributed by attempt status and host", () => {
  const db = freshDb();
  unit(db, "feature:o/r#2", "feature", { process: "F" });
  db.run("INSERT INTO agentic_correlation (job_key, stream, instance, host, completed_at) VALUES ('J1', 's', 'w1', 'host-a', 'x'), ('J2', 's', 'w2', 'host-b', 'x')");
  exec(db, { pi: "F", root: "F", activation: "L1", job: "J1", status: "DISCARDED", cpu: 70 });
  exec(db, { pi: "F", root: "F", activation: "L2", job: "J2", status: "COMMITTED", cpu: 30 });
  exec(db, { pi: "F", root: "F", activation: "L2", job: "J2", status: "PENDING", cpu: 5 });
  const r = computeDeliveryReport(db, "feature:o/r#2");
  assert(r);
  assertEquals(r.totals.cpuUs, 105);
  assertEquals(r.activations, 2);
  assertEquals(Object.fromEntries(r.byAttemptStatus.map((b) => [b.key, b.cpuUs])), { DISCARDED: 70, COMMITTED: 30, PENDING: 5 });
  assertEquals(Object.fromEntries(r.byHost.map((b) => [b.key, b.cpuUs])), { "host-a": 70, "host-b": 35 });
  assertEquals(r.topCommands[0].key, "npm / test / workspace");
});

test("missing linkage is unattributed, and unmeasured is unknown — not zero", () => {
  const db = freshDb();
  unit(db, "feature:o/r#3", "feature", { process: "F3" });
  exec(db, { pi: "F3", root: "F3", cpu: null, state: "absent" });
  exec(db, { pi: "F3", root: "F3", cpu: null, state: "malformed" });
  exec(db, { pi: "ORPHAN", root: "ORPHAN", cpu: 40, agent: "A9" });
  exec(db, { pi: null, root: null, def: null, element: null, cpu: 1, agent: "A9" });
  const r = computeDeliveryReport(db, "feature:o/r#3");
  assert(r);
  assertEquals(r.totals.cpuUs, null);
  assertEquals(r.totals.coverage, { executions: 2, measured: 0, unmeasured: { absent: 1, unknown_version: 0, malformed: 1 } });
  const list = computeDeliveriesReport(db, { since: "7d", nowMs: NOW });
  assertEquals(list.unattributed.executions, 2);
  assertEquals(list.unattributed.cpuUs, 41);
  const agent = computeAgentReport(db, "A9");
  assert(agent);
  assertEquals(agent.deliveries.length, 0);
  assertEquals(agent.unattributed.cpuUs, 41);
  assertEquals(agent.byStage.find((b) => b.key === "unknown")?.cpuUs, 1);
  assertEquals(computeAgentReport(db, "nope"), null);
  assertEquals(computeDeliveryReport(db, "feature:missing"), null);
});

test("review rounds are attributed by the round's process instance and time window", () => {
  const db = freshDb();
  pr(db, "o/r#5", { process: "C5" });
  db.run(
    "INSERT INTO rounds (pr_key, round_no, started_at, ended_at, process_instance_key) VALUES ('o/r#5', 1, '2026-12-20T09:00:00.000Z', '2026-12-20T09:30:00.000Z', 'C5'), ('o/r#5', 2, '2026-12-20T09:31:00.000Z', NULL, 'C5')",
  );
  exec(db, { pi: "C5", root: "C5", def: "convergence-loop", element: "review", activation: "R1", cpu: 3, at: "2026-12-20T09:10:00.000Z" });
  exec(db, { pi: "C5", root: "C5", def: "convergence-loop", element: "review", activation: "R2", cpu: 4, at: "2026-12-20T10:00:00.000Z" });
  const r = computeDeliveryReport(db, "pr:o/r#5");
  assert(r);
  assertEquals(r.kind, "pr");
  assertEquals(Object.fromEntries(r.byRound.map((b) => [b.key, b.cpuUs])), { "o/r#5 round 1": 3, "o/r#5 round 2": 4 });
});

test("in-flight vs completed, and cohorts with explicit denominators and windows", () => {
  const db = freshDb();
  unit(db, "feature:o/r#6", "feature", { process: "F6", pr: "o/r#60", status: "merged", updated: "2026-12-19T00:00:00.000Z" });
  unit(db, "feature:o/r#7", "feature", { process: "F7", status: "done", updated: "2026-12-19T00:00:00.000Z" });
  unit(db, "feature:o/r#8", "feature", { process: "F8", status: "running" });
  unit(db, "feature:o/r#9", "feature", { process: "F9", status: "done", updated: "2026-10-01T00:00:00.000Z" });
  pr(db, "o/r#60", { process: "C60", status: "merged", merged: "2026-12-19T00:00:00.000Z" });
  pr(db, "o/r#61", { status: "merged", merged: "2026-12-19T00:00:00.000Z" });
  exec(db, { pi: "F6", root: "F6", cpu: 100 });
  exec(db, { pi: "C60", root: "C60", cpu: 20 });
  exec(db, { pi: "F7", root: "F7", cpu: null });
  exec(db, { pi: "F8", root: "F8", cpu: 999 });
  exec(db, { pi: "F9", root: "F9", cpu: 7 });
  const r = computeDeliveriesReport(db, { since: "7d", nowMs: NOW });
  const state = Object.fromEntries(r.deliveries.map((d) => [d.deliveryId, d.state]));
  assertEquals(state["feature:o/r#6"], "completed");
  assertEquals(state["feature:o/r#8"], "in_flight");
  // Merged PRs in window: #60 (measured, 120 via its feature + convergence) and #61 (no executions).
  assertEquals(r.perMergedPr, { completed: 2, withExecutions: 1, measured: 1, cpuUs: 120, cpuUsPer: 120, coverage: { executions: 2, measured: 2, unmeasured: { absent: 0, unknown_version: 0, malformed: 0 } } });
  // Completed features in window: #6 and #7 (#9 completed outside it; #8 is in flight).
  assertEquals(r.perCompletedFeature.completed, 2);
  assertEquals(r.perCompletedFeature.withExecutions, 2);
  assertEquals(r.perCompletedFeature.measured, 1);
  assertEquals(r.perCompletedFeature.cpuUs, 120);
  assertEquals(r.perCompletedFeature.cpuUsPer, 120);
  assertEquals(r.window.to, new Date(NOW).toISOString());
});
