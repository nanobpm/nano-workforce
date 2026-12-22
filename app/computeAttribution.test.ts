// Issue #1558: attributing compute executions to deliveries, stages, rounds, hosts and agents.
// Synthetic projection rows over the real migration set prove each execution counts once per
// delivery, stage and purpose are separate breakdowns of one total (verification is never counted
// twice), unknown is not zero, and the cohorts state their denominators.
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { computeDb } from "../test/computeDb.ts";
import { AttributionIndex, computeAgentReport, computeDeliveriesReport, computeDeliveryReport, computeStage, parseComputeRange } from "./computeAttribution.ts";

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

/** Record an engine lifecycle state in urban's canonical instance-state sidecar. */
function engine(db: SqliteDb, processKey: string, state: "ACTIVE" | "COMPLETED" | "TERMINATED", at: string): void {
  db.run(
    "CREATE TABLE IF NOT EXISTS _urban_instance_state (process_instance_key TEXT NOT NULL PRIMARY KEY, state TEXT NOT NULL, waiting_on_human INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)",
  );
  db.run("INSERT OR REPLACE INTO _urban_instance_state (process_instance_key, state, updated_at) VALUES (?, ?, ?)", [processKey, state, at]);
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
  // An explicit merge task is merge work even inside a non-merge process (plan-fanout's trial-merge).
  assertEquals(computeStage("plan-fanout", "trial-merge"), "merge");
  assertEquals(computeStage("feature", "merge_pr"), "merge");
  assertEquals(computeStage("plan-fanout", "plan"), "plan");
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

test("rounds persist at their end: commands before persistence keep their round, later ones are unknown", () => {
  const db = freshDb();
  pr(db, "o/r#15", { process: "C15" });
  // persist-round writes started_at = ended_at = persistence time, at the END of each round.
  db.run(
    "INSERT INTO rounds (pr_key, round_no, started_at, ended_at, process_instance_key) VALUES ('o/r#15', 1, '2026-12-20T09:30:00.000Z', '2026-12-20T09:30:00.000Z', 'C15'), ('o/r#15', 2, '2026-12-20T10:30:00.000Z', '2026-12-20T10:30:00.000Z', 'C15')",
  );
  exec(db, { pi: "C15", root: "C15", def: "convergence-loop", element: "review", activation: "R1", cpu: 3, at: "2026-12-20T09:10:00.000Z" });
  exec(db, { pi: "C15", root: "C15", def: "convergence-loop", element: "review", activation: "R2", cpu: 4, at: "2026-12-20T10:10:00.000Z" });
  exec(db, { pi: "C15", root: "C15", def: "convergence-loop", element: "review", activation: "R3", cpu: 5, at: "2026-12-20T11:10:00.000Z" });
  const r = computeDeliveryReport(db, "pr:o/r#15");
  assert(r);
  assertEquals(Object.fromEntries(r.byRound.map((b) => [b.key, b.cpuUs])), { "o/r#15 round 1": 3, "o/r#15 round 2": 4, "o/r#15 round unknown": 5 });
});

test("engine termination completes a delivery; cohorts use the terminal transition, not updated_at", () => {
  const db = freshDb();
  // Terminated out-of-band while its base status still reads running: completed (cancelled).
  unit(db, "feature:o/r#20", "feature", { process: "F20", status: "running" });
  engine(db, "F20", "TERMINATED", "2026-12-19T00:00:00.000Z");
  // Finished a month ago, dismissed today (updated_at bumped): NOT in this week's cohort.
  unit(db, "feature:o/r#21", "feature", { process: "F21", status: "done", updated: "2026-12-20T11:00:00.000Z" });
  engine(db, "F21", "COMPLETED", "2026-11-15T00:00:00.000Z");
  // Closed / failed PRs and a terminated PR loop are completed too.
  pr(db, "o/r#22", { process: "C22", status: "closed" });
  pr(db, "o/r#23", { process: "C23", status: "failed" });
  pr(db, "o/r#24", { process: "C24", status: "converging" });
  engine(db, "C24", "TERMINATED", "2026-12-19T00:00:00.000Z");
  for (const pi of ["F20", "F21", "C22", "C23", "C24"]) exec(db, { pi, root: pi, cpu: 1 });
  const r = computeDeliveriesReport(db, { since: "7d", nowMs: NOW });
  const state = Object.fromEntries(r.deliveries.map((d) => [d.deliveryId, d.state]));
  assertEquals(state, { "feature:o/r#20": "completed", "feature:o/r#21": "completed", "pr:o/r#22": "completed", "pr:o/r#23": "completed", "pr:o/r#24": "completed" });
  assertEquals(r.perCompletedFeature.completed, 1);
});

test("in-flight vs completed, and cohorts with explicit denominators and windows", () => {
  const db = freshDb();
  unit(db, "feature:o/r#6", "feature", { process: "F6", pr: "o/r#60", status: "merged", updated: "2026-12-19T00:00:00.000Z" });
  unit(db, "feature:o/r#7", "feature", { process: "F7", status: "done", updated: "2026-12-19T00:00:00.000Z" });
  unit(db, "feature:o/r#8", "feature", { process: "F8", status: "running" });
  unit(db, "feature:o/r#9", "feature", { process: "F9", status: "done", updated: "2026-10-01T00:00:00.000Z" });
  engine(db, "F6", "COMPLETED", "2026-12-19T00:00:00.000Z");
  engine(db, "F7", "COMPLETED", "2026-12-19T00:00:00.000Z");
  engine(db, "F9", "COMPLETED", "2026-10-01T00:00:00.000Z");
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

test("executions sharing every column but spanning a round boundary keep their own rounds", () => {
  const db = freshDb();
  pr(db, "o/r#16", { process: "C16" });
  db.run("INSERT INTO rounds (pr_key, round_no, started_at, ended_at, process_instance_key) VALUES ('o/r#16', 1, '2026-12-20T09:30:00.000Z', '2026-12-20T09:30:00.000Z', 'C16')");
  exec(db, { pi: "C16", root: "C16", def: "convergence-loop", element: "review", cpu: 3, at: "2026-12-20T09:10:00.000Z" });
  exec(db, { pi: "C16", root: "C16", def: "convergence-loop", element: "review", cpu: 5, at: "2026-12-20T10:10:00.000Z" });
  const r = computeDeliveryReport(db, "pr:o/r#16");
  assert(r);
  assertEquals(Object.fromEntries(r.byRound.map((b) => [b.key, b.cpuUs])), { "o/r#16 round 1": 3, "o/r#16 round unknown": 5 });
});

test("a known PR with no persisted round yet keeps its executions in an explicit unknown-round bucket", () => {
  const db = freshDb();
  pr(db, "o/r#17", { process: "C17" });
  exec(db, { pi: "C17", root: "C17", def: "convergence-loop", element: "review", cpu: 7 });
  const r = computeDeliveryReport(db, "pr:o/r#17");
  assert(r);
  assertEquals(Object.fromEntries(r.byRound.map((b) => [b.key, b.cpuUs])), { "o/r#17 round unknown": 7 });
});

test("a nested slice keeps its own PR attribution while rolling up to the outer delivery", () => {
  const db = freshDb();
  unit(db, "epic:o/r#3", "epic", { process: "ROOT3" });
  unit(db, "plan-task:o/r#3#0", "plan-task", { process: "CELL3", parent: "epic:o/r#3", pr: "o/r#30" });
  pr(db, "o/r#30", { process: "CONV30" });
  exec(db, { pi: "CELL3", root: "ROOT3", cpu: 100 });
  const index = new AttributionIndex(db);
  assertEquals(index.resolve({ process_instance_key: "CELL3", root_process_instance_key: "ROOT3" }), { deliveryId: "epic:o/r#3", prKey: "o/r#30" });
});

test("the per-delivery read is index-backed on both process-key arms", () => {
  const db = freshDb();
  const plan = db.all<{ detail: string }>(
    "EXPLAIN QUERY PLAN SELECT * FROM compute_command_usage WHERE process_instance_key IN (?) OR root_process_instance_key IN (?)",
    ["a", "a"],
  );
  assert(!plan.some((p) => /SCAN compute_command_usage/.test(p.detail)), JSON.stringify(plan));
});

test("a job re-leased across hosts reports its host as unknown, never the latest lease's host", () => {
  const db = freshDb();
  unit(db, "feature:o/r#30", "feature", { process: "P1" });
  // J1 ran two activations (L1 then L2 after a re-lease); the job-level record names only the last host.
  exec(db, { job: "J1", activation: "L1", cpu: 10 });
  exec(db, { job: "J1", activation: "L2", cpu: 20 });
  exec(db, { job: "J2", activation: "L3", cpu: 5 });
  db.run("INSERT INTO agentic_correlation (job_key, stream, instance, host, completed_at) VALUES ('J1', 's', 'w1', 'host-b', 'x'), ('J2', 's', 'w2', 'host-a', 'x')");
  const index = new AttributionIndex(db);
  assertEquals(index.host("J1"), null);
  assertEquals(index.host("J2"), "host-a");
  const r = computeDeliveryReport(db, "feature:o/r#30");
  assert(r);
  assertEquals(Object.fromEntries(r.byHost.map((b) => [b.key, b.cpuUs])), { unknown: 30, "host-a": 5 });
});

test("host ambiguity is checked only for the requested jobs, via the (job_key, activation_key) index", () => {
  const db = freshDb();
  const plan = db
    .all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT job_key FROM compute_command_usage WHERE job_key IN (?, ?) GROUP BY job_key HAVING COUNT(DISTINCT COALESCE(activation_key, '')) > 1",
      ["J1", "J2"],
    )
    .map((r) => r.detail)
    .join("\n");
  assert(plan.includes("ix_compute_command_usage_job_activation"), plan);
  // Constructing the index resolves no host: only the requested jobs are ever looked up.
  exec(db, { job: "J9", activation: "L9", cpu: 1 });
  db.run("INSERT INTO agentic_correlation (job_key, stream, instance, host, completed_at) VALUES ('J9', 's', 'w9', 'host-z', 'x')");
  const index = new AttributionIndex(db);
  assertEquals(index.host("J9"), "host-z");
  assertEquals(index.host("J-missing"), null);
});

test("a feature completes into the cohort at its PR's merge, not its process's convergence handoff", () => {
  const db = freshDb();
  // Feature process settled 8 days ago (convergence handoff); its PR merged today.
  unit(db, "feature:o/r#31", "feature", { process: "F31", pr: "o/r#31", status: "done" });
  engine(db, "F31", "COMPLETED", "2026-12-12T10:00:00.000Z");
  pr(db, "o/r#31", { status: "merged", merged: "2026-12-20T09:00:00.000Z" });
  exec(db, { pi: "F31", root: "F31", cpu: 40 });
  const index = new AttributionIndex(db);
  const u = index.units.get("feature:o/r#31");
  assert(u);
  assertEquals(index.unitCompletedAt(u), "2026-12-20T09:00:00.000Z");
  const r = computeDeliveriesReport(db, { since: "7d", nowMs: NOW });
  assertEquals(r.perCompletedFeature.completed, 1);
  assertEquals(r.perCompletedFeature.cpuUs, 40);
});

test("issue #1624: an implement-cell child links to its plan task via pr.slice-branch, so its CPU joins the merged-PR cohort", async () => {
  const db = freshDb();
  const ts = "2026-12-20T08:00:00.000Z";
  // Production writes: the plan + plan-task rows (their delivery units come from the 089 triggers,
  // which carry NO process_key for a plan task).
  db.run("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#5', 'o/r', 5, 'https://example.com/i/5', 'dispatched', 'ROOT5', ?, ?)", [ts, ts]);
  db.run("INSERT INTO plan_tasks (plan_key, task_index, task_id, status, wave, created_at, updated_at) VALUES ('o/r#5', 0, 't1', 'pending', 0, ?, ?)", [ts, ts]);
  db.run("UPDATE plan_tasks SET status = 'opened', pr_key = 'o/r#50' WHERE plan_key = 'o/r#5' AND task_id = 't1'");
  pr(db, "o/r#50", { status: "merged", merged: "2026-12-20T09:00:00.000Z" });
  exec(db, { pi: "CELL5", root: "ROOT5", cpu: 70 });

  // Before the link: the child resolves to the epic root with no PR (the defect).
  assertEquals(new AttributionIndex(db).resolve({ process_instance_key: "CELL5", root_process_instance_key: "ROOT5" }), { deliveryId: "epic:o/r#5", prKey: null });
  assertEquals(computeDeliveriesReport(db, { since: "7d", nowMs: NOW }).perMergedPr.cpuUs, null);

  // The production writer: pr.slice-branch, the first step of the implement-cell instance.
  const { makeHandler } = await import("../workers/slice-branch/worker.ts");
  const data = { source: () => ({ db }) };
  const job = { processInstanceKey: "CELL5", variables: { task: { id: "t1" }, subjectKey: "o/r#5" } };
  await makeHandler(async () => null)(job as never, { data, log: { warn() {} } } as never);
  // Idempotent on a retry, and a feature-run subject (no plan task) links nothing.
  await makeHandler(async () => null)(job as never, { data, log: { warn() {} } } as never);
  await makeHandler(async () => null)({ processInstanceKey: "F9", variables: { task: { id: "t1" }, subjectKey: "o/r#9" } } as never, { data, log: { warn() {} } } as never);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM plan_task_processes")[0].n, 1);

  assertEquals(new AttributionIndex(db).resolve({ process_instance_key: "CELL5", root_process_instance_key: "ROOT5" }), { deliveryId: "epic:o/r#5", prKey: "o/r#50" });
  const r = computeDeliveriesReport(db, { since: "7d", nowMs: NOW });
  assertEquals(r.perMergedPr.completed, 1);
  assertEquals(r.perMergedPr.cpuUs, 70);
});

test("PR 1906 review: a prior run's implement-cell link never matches a re-planned task reusing its id", () => {
  const db = freshDb();
  const old = "2026-12-20T07:00:00.000Z";
  const ts = "2026-12-20T08:00:00.000Z";
  db.run("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#6', 'o/r', 6, 'https://example.com/i/6', 'dispatched', 'ROOT6', ?, ?)", [ts, ts]);
  // The replacement task (created by the re-plan) reuses id `t1` and gets a new PR.
  db.run("INSERT INTO plan_tasks (plan_key, task_index, task_id, status, wave, created_at, updated_at) VALUES ('o/r#6', 0, 't1', 'pending', 0, ?, ?)", [ts, ts]);
  db.run("UPDATE plan_tasks SET status = 'opened', pr_key = 'o/r#60' WHERE plan_key = 'o/r#6' AND task_id = 't1'");
  pr(db, "o/r#60", { status: "merged", merged: "2026-12-20T09:00:00.000Z" });
  // A link left by the prior run's cell (written before the replacement task existed).
  db.run("INSERT INTO plan_task_processes (process_key, plan_key, task_id, created_at) VALUES ('OLDCELL', 'o/r#6', 't1', ?)", [old]);
  exec(db, { pi: "OLDCELL", root: "ROOT6", cpu: 90 });
  assertEquals(new AttributionIndex(db).resolve({ process_instance_key: "OLDCELL", root_process_instance_key: "ROOT6" }), { deliveryId: "epic:o/r#6", prKey: null });
  assertEquals(computeDeliveriesReport(db, { since: "7d", nowMs: NOW }).perMergedPr.cpuUs, null);
});

test("PR 1906 review: the slice link write is queued, so another handler's rolled-back transaction cannot take it", async () => {
  const db = freshDb();
  const ts = "2026-12-20T08:00:00.000Z";
  db.run("INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', 'o/r', 7, 'https://example.com/i/7', 'dispatched', 'ROOT7', ?, ?)", [ts, ts]);
  db.run("INSERT INTO plan_tasks (plan_key, task_index, task_id, status, wave, created_at, updated_at) VALUES ('o/r#7', 0, 't1', 'pending', 0, ?, ?)", [ts, ts]);
  const { serialTx } = await import("./serialTx.ts");
  const { recordSliceProcess } = await import("../workers/slice-branch/worker.ts");
  const data = { source: () => ({ db }) };
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const src = {
    async tx<T>(fn: (t: unknown) => Promise<T>): Promise<T> {
      db.run("BEGIN");
      try {
        return await fn(db);
      } finally {
        db.run("ROLLBACK");
      }
    },
  };
  let started: () => void = () => {};
  const begun = new Promise<void>((r) => {
    started = r;
  });
  const held = serialTx(src, async () => {
    started();
    await gate;
  });
  // Invoke the writer only once the transaction is OPEN, so an unqueued insert would join it and be
  // rolled back with it — removing the queue makes this test fail.
  await begun;
  const write = recordSliceProcess(data as never, "CELL7", "o/r#7", "t1");
  await new Promise((r) => setTimeout(r, 10));
  release();
  await held;
  await write;
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM plan_task_processes")[0].n, 1);
});
