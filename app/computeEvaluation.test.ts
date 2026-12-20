// Issue #1563: comparing baseline, control and advisory guidance cohorts on cost per successful
// delivery and quality. Synthetic rows over the real migration set prove grouping by assignment,
// all-attempt accounting, zero successes, retries, missing credits, incomplete cohorts and the
// exclusion of other experiments.
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assert, assertEquals } from "#test-assert";
import { computeDb } from "../test/computeDb.ts";
import { ACTIVATION_GUIDANCE_VERSION, recordGuidanceAssignment } from "./computeActivationGuidance.ts";
import { assignArm, computeEvaluationReport, EVALUATION_ARMS } from "./computeEvaluation.ts";
import { MAX_LAG_MS } from "./computeGuidance.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
let seq = 0;

function collected(db: SqliteDb): void {
  db.run("INSERT INTO compute_collect_state (id, watermark, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, runs_pending) VALUES (1, ?, ?, ?, 0, 0, 0, 0)", [
    new Date(NOW).toISOString(),
    new Date(NOW).toISOString(),
    new Date(NOW).toISOString(),
  ]);
}

function run(db: SqliteDb, key: string, status: string, opts: { created?: string; updated?: string } = {}): void {
  const created = opts.created ?? "2026-12-19T10:00:00.000Z";
  db.run(
    `INSERT INTO delivery_graph_runs (run_key, process_key, digest, status, title, created_at, updated_at) VALUES (?, ?, 'd', ?, ?, ?, ?)`,
    [key, `PI-${key}`, status, key, created, opts.updated ?? "2026-12-19T12:00:00.000Z"],
  );
  db.run("UPDATE delivery_units SET repo = 'o/r' WHERE unit_id = ?", [`delivery-graph:${key}`]);
  // Dispatch records assignment evidence before launch: guidance disabled unless an exposure says otherwise.
  recordGuidanceAssignment(db, key, false, NOW);
}

function exposure(db: SqliteDb, key: string, cohort: string, opts: { seeded?: boolean; activated?: boolean; version?: string; node?: string; element?: string | null } = {}): void {
  const node = opts.node ?? "implement";
  const element = opts.element === undefined ? "n0" : opts.element;
  // The run's single dispatch had guidance enabled (overrides the fixture's default disabled row).
  db.run("UPDATE compute_guidance_assignments SET guidance_enabled = 1 WHERE run_key = ?", [key]);
  db.run(
    `INSERT INTO compute_guidance_exposures (run_key, process_instance_key, node_id, element_id, repo, cohort, guidance_version, seeded, reason, recorded_at)
     VALUES (?, ?, ?, ?, 'o/r', ?, ?, ?, NULL, '2026-12-19T10:00:00.000Z')`,
    [key, `PI-${key}`, node, element, cohort, opts.version ?? ACTIVATION_GUIDANCE_VERSION, opts.seeded ? 1 : 0],
  );
  if (opts.activated)
    db.run(
      `INSERT INTO agent_job_activations (id, process_instance_key, job_type, first_seen_at, activated_at, worker, updated_at)
       VALUES (?, ?, ?, 'x', '2026-12-19T10:01:00.000Z', 'w', 'x')`,
      [`PI-${key}:senior:feature@${element}_task`, `PI-${key}`, `senior:feature@${element}_task`],
    );
}

function exec(db: SqliteDb, pi: string, cpu: number | null, opts: { element?: string; status?: string; activation?: string } = {}): void {
  seq += 1;
  const measured = cpu !== null;
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, tool_call_id, job_key, element_instance_key,
       process_instance_key, root_process_instance_key, process_definition_id, element_id, produced_at, commit_status, command_family,
       command_kind, command_scope, measurement_state, wall_us, user_us, system_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 'implement-cell', ?, '2026-12-19T11:00:00.000Z', ?, 'npm', 'test', 'workspace', ?, ?, ?, 0, ?, NULL, 'x', 'x')`,
    [`A${seq}`, `H${seq}`, opts.activation ?? `L${seq}`, `c${seq}`, `J${seq}`, pi, pi, opts.element ?? "implement", opts.status ?? "COMMITTED", measured ? "measured" : "absent", measured ? 1 : null, cpu, cpu],
  );
}

const arm = (r: ReturnType<typeof computeEvaluationReport>, a: string) => {
  const x = r.arms.find((y) => y.arm === a);
  assert(x, `arm ${a}`);
  return x;
};

test("assignArm groups by assignment and excludes other experiments and mixed rows", () => {
  assertEquals(assignArm([], false), "baseline");
  assertEquals(assignArm([], true), "unassigned");
  assertEquals(assignArm([], null), "unassigned");
  assertEquals(assignArm([], "mixed"), "mixed-assignment");
  assertEquals(assignArm([{ cohort: "treatment", guidance_version: ACTIVATION_GUIDANCE_VERSION }], "mixed"), "mixed-assignment");
  assertEquals(assignArm([{ cohort: "control", guidance_version: ACTIVATION_GUIDANCE_VERSION }], true), "control");
  assertEquals(assignArm([{ cohort: "treatment", guidance_version: ACTIVATION_GUIDANCE_VERSION }], true), "advisory");
  assertEquals(assignArm([{ cohort: "control", guidance_version: ACTIVATION_GUIDANCE_VERSION }], false), "mixed-assignment");
  assertEquals(assignArm([{ cohort: "treatment", guidance_version: ACTIVATION_GUIDANCE_VERSION }], false), "mixed-assignment");
  assertEquals(assignArm([{ cohort: "treatment", guidance_version: "compiler.v1" }], true), "other-experiment");
  assertEquals(
    assignArm([
      { cohort: "control", guidance_version: ACTIVATION_GUIDANCE_VERSION },
      { cohort: "treatment", guidance_version: ACTIVATION_GUIDANCE_VERSION },
    ], true),
    "mixed-assignment",
  );
  // One arm but two guidance versions (a relaunch after a template/profile update) is mixed too.
  assertEquals(
    assignArm([
      { cohort: "treatment", guidance_version: "activation.v1+profile.v1" },
      { cohort: "treatment", guidance_version: "activation.v1+profile.v2" },
    ], true),
    "mixed-assignment",
  );
});

test("exposure joins activations by the compiled element, literally, and legacy rows are unknown", () => {
  const db = computeDb();
  // Authored id `implement` compiles to element `n0`: the activation is typed `@n0_task`.
  run(db, "t1", "done");
  exposure(db, "t1", "treatment", { seeded: true, activated: true, node: "implement", element: "n0" });
  // `_` must not act as a LIKE wildcard: an activation of `n1x` must not match element `n1_`.
  run(db, "t2", "done");
  exposure(db, "t2", "treatment", { seeded: true, node: "a", element: "n1_" });
  db.run(
    `INSERT INTO agent_job_activations (id, process_instance_key, job_type, first_seen_at, activated_at, worker, updated_at)
     VALUES ('x', 'PI-t2', 'senior:feature@n1x_task', 'x', '2026-12-19T10:01:00.000Z', 'w', 'x')`,
  );
  // A row recorded before the element was stored: activation unknown, not "not exposed".
  run(db, "t3", "done");
  exposure(db, "t3", "treatment", { seeded: true, activated: true, element: null });
  const t = arm(computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 }), "advisory");
  assertEquals(t.exposure, { recordedNodes: 3, seededNodes: 3, exposedNodes: 1, unknownActivationNodes: 1, seededRuns: 3, exposedRuns: 1 });
});

test("a member PR with status merged but no merged_at counts as merged", () => {
  const db = computeDb();
  run(db, "b1", "done");
  db.run(
    `INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at, merged_at, root_request_key)
     VALUES ('o/r#1', 'o/r', 1, 'https://example.com/1', 'merged', 'PR-PI', 'x', 'x', NULL, 'b1')`,
  );
  const b = arm(computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 }), "baseline");
  assertEquals(b.memberPrs, { total: 1, merged: 1, mergeRate: 1 });
});

test("remediation rounds are counted per convergence instance, not collapsed by round number", () => {
  const db = computeDb();
  run(db, "b1", "done");
  db.run(
    `INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at, merged_at, root_request_key)
     VALUES ('o/r#1', 'o/r', 1, 'https://example.com/1', 'merged', 'PR-PI', 'x', 'x', NULL, 'b1')`,
  );
  db.run(
    "INSERT INTO rounds (pr_key, process_instance_key, round_no, status, started_at, ended_at) VALUES ('o/r#1', 'P1', 1, 'addressed', 'x', 'x'), ('o/r#1', 'P2', 1, 'addressed', 'x', 'x')",
  );
  assertEquals(arm(computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 }), "baseline").remediationRounds, 2);
});

test("all three arms are reported, with failures, unfinished runs, exposure and cost per success", () => {
  const db = computeDb();
  run(db, "b1", "done");
  run(db, "b2", "failed");
  run(db, "c1", "done");
  exposure(db, "c1", "control");
  run(db, "t1", "done");
  exposure(db, "t1", "treatment", { seeded: true, activated: true });
  run(db, "t2", "running");
  exposure(db, "t2", "treatment", { seeded: true, activated: false });
  exec(db, "PI-b1", 100);
  exec(db, "PI-b2", 300); // a failed run's CPU still counts against the arm
  exec(db, "PI-c1", 50);
  exec(db, "PI-t1", 40);
  exec(db, "PI-t1", 20, { status: "DISCARDED" }); // a superseded retry still counts
  exec(db, "PI-t2", 60);
  collected(db);
  const r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.arms.map((a) => a.arm), [...EVALUATION_ARMS]);
  const b = arm(r, "baseline");
  assertEquals(b.outcomes, { succeeded: 1, failed: 1, unfinished: 0 });
  assertEquals(b.cpuUs, 400);
  assertEquals(b.cpuUsPerSuccess, 400);
  const t = arm(r, "advisory");
  assertEquals(t.outcomes, { succeeded: 1, failed: 0, unfinished: 1 });
  assertEquals(t.cpuUs, 120);
  assertEquals(t.cpuUsPerSuccess, 120);
  assertEquals(t.exposure, { recordedNodes: 2, seededNodes: 2, exposedNodes: 1, unknownActivationNodes: 0, seededRuns: 2, exposedRuns: 1 });
  assertEquals(t.guidanceVersions, [ACTIVATION_GUIDANCE_VERSION]);
  assert(t.flags.includes("unfinished-runs"));
  assertEquals(t.aiCredits, { value: null, reason: "not-recorded" });
  assertEquals(arm(r, "control").exposure.exposedRuns, 0);
  const rand = r.comparisons.find((c) => c.a === "control" && c.b === "advisory");
  assertEquals(rand?.design, "randomized");
  assertEquals(rand?.cpuPerSuccessDelta, (120 - 50) / 50);
  for (const c of r.comparisons) assertEquals(c.causal, false);
  assertEquals(r.comparisons.filter((c) => c.design === "observational").length, 2);
});

test("zero successes yield null cost per success and a withheld comparison", () => {
  const db = computeDb();
  run(db, "c1", "failed");
  exposure(db, "c1", "control");
  run(db, "t1", "done");
  exposure(db, "t1", "treatment");
  exec(db, "PI-c1", 10);
  exec(db, "PI-t1", 10);
  const r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  const c = arm(r, "control");
  assertEquals(c.cpuUs, 10);
  assertEquals(c.cpuUsPerSuccess, null);
  assert(c.flags.includes("zero-successes"));
  assertEquals(r.comparisons[0].withheld, "zero-successes");
  assertEquals(r.comparisons[0].cpuPerSuccessDelta, null);
});

test("incomplete cohorts are flagged insufficient and comparisons are withheld; unmeasured is not zero", () => {
  const db = computeDb();
  run(db, "c1", "done");
  exposure(db, "c1", "control");
  exec(db, "PI-c1", null);
  const r = computeEvaluationReport(db, { since: "7d", nowMs: NOW });
  const c = arm(r, "control");
  assertEquals(c.cpuUs, null);
  assert(c.flags.includes("insufficient-sample"));
  assert(c.flags.includes("no-measurement"));
  assertEquals(arm(r, "advisory").runs, 0);
  for (const cmp of r.comparisons) assertEquals(cmp.withheld, "insufficient-sample");
  const repo = r.segments.find((s) => s.dimension === "repo");
  assertEquals(repo?.arms.control.insufficient, true);
  assertEquals(repo?.arms.control.cpuUs, null);
  assertEquals(r.model, { value: null, reason: "not-recorded" });
});

test("other experiments are excluded, runs outside the window are ignored, member PRs count", () => {
  const db = computeDb();
  run(db, "x1", "done");
  exposure(db, "x1", "treatment", { version: "caching.v1" });
  run(db, "old", "done", { created: "2026-11-01T00:00:00.000Z" });
  run(db, "b1", "done");
  db.run(
    `INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at, merged_at, root_request_key)
     VALUES ('o/r#1', 'o/r', 1, 'https://example.com/1', 'merged', 'PR-PI', 'x', 'x', '2026-12-19T11:30:00.000Z', 'b1')`,
  );
  db.run("INSERT INTO rounds (pr_key, round_no, status, started_at, ended_at) VALUES ('o/r#1', 1, 'addressed', 'x', 'x'), ('o/r#1', 2, 'converged', 'x', 'x')");
  db.run("INSERT INTO escalations (pr_key, round_no, kind, question, status, asked_at) VALUES ('o/r#1', 1, 'question', 'q', 'answered', 'x')");
  exec(db, "PR-PI", 70, { element: "fix-ci" });
  const r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.population, { runs: 1, excluded: { otherExperiment: 1, mixedAssignment: 0, unassigned: 0 } });
  const b = arm(r, "baseline");
  assertEquals(b.runs, 1);
  assertEquals(b.cpuUs, 70);
  assertEquals(b.verificationFailures, 1);
  assertEquals(b.remediationRounds, 1);
  assertEquals(b.escalations, { count: 1, runs: 1, rate: 1 });
  assertEquals(b.memberPrs, { total: 1, merged: 1, mergeRate: 1 });
  assert(r.segments.some((s) => s.dimension === "stage" && s.key === "fix-ci"));
});

test("an incomplete collection withholds every comparison and reports the canonical health", () => {
  const db = computeDb();
  run(db, "c1", "done");
  exposure(db, "c1", "control");
  run(db, "t1", "done");
  exposure(db, "t1", "treatment");
  exec(db, "PI-c1", 50);
  exec(db, "PI-t1", 60);
  // Never ran: not complete.
  let r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.collection.complete, false);
  assertEquals(r.comparisons[0].withheld, "incomplete-collection");
  assertEquals(r.comparisons[0].cpuPerSuccessDelta, null);
  collected(db);
  r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.collection.complete, true);
  assertEquals(r.comparisons[0].withheld, null);
  // A truncated history read (partial) makes collection incomplete again.
  db.run("UPDATE compute_collect_state SET partial = 1");
  r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.collection.truncated, true);
  assertEquals(r.comparisons[0].withheld, "incomplete-collection");
});

test("a guidance-enabled run whose exposure write failed, or with no assignment evidence, is excluded, never baseline", () => {
  const db = computeDb();
  collected(db);
  run(db, "b1", "done");
  // Dispatched with guidance enabled, but the launch or exposure write failed: no exposure rows.
  run(db, "lost", "done");
  db.run("UPDATE compute_guidance_assignments SET guidance_enabled = 1 WHERE run_key = 'lost'");
  // No assignment row at all (pre-dating the evidence table, or its write failed).
  run(db, "legacy", "done");
  db.run("DELETE FROM compute_guidance_assignments WHERE run_key = 'legacy'");
  exec(db, "PI-lost", 999);
  exec(db, "PI-legacy", 999);
  const r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.population, { runs: 1, excluded: { otherExperiment: 0, mixedAssignment: 0, unassigned: 2 } });
  assertEquals(arm(r, "baseline").runs, 1);
});

test("a stalled collector (lag unknown or over MAX_LAG_MS) withholds every comparison", () => {
  const db = computeDb();
  run(db, "c1", "done");
  exposure(db, "c1", "control");
  run(db, "t1", "done");
  exposure(db, "t1", "treatment");
  exec(db, "PI-c1", 50);
  exec(db, "PI-t1", 60);
  collected(db);
  const stale = new Date(NOW - MAX_LAG_MS - 3_600_000).toISOString();
  db.run("UPDATE compute_collect_state SET watermark = ?", [stale]);
  let r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assert(r.collection.lagMs === null || r.collection.lagMs > MAX_LAG_MS);
  assertEquals(r.comparisons[0].withheld, "stale-collection");
  assertEquals(r.comparisons[0].cpuPerSuccessDelta, null);
  db.run("UPDATE compute_collect_state SET watermark = NULL");
  r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.collection.complete, true);
  assertEquals(r.comparisons[0].withheld, "stale-collection");
});

test("a run held running over an engine mismatch is unfinished, not failed", () => {
  const db = computeDb();
  run(db, "c1", "running");
  exposure(db, "c1", "control");
  db.run("UPDATE delivery_graph_runs SET engine_mismatch = 'TERMINATED: n1' WHERE run_key = 'c1'");
  db.run("UPDATE delivery_units SET status = 'running', delivery_status = NULL WHERE unit_id = 'delivery-graph:c1'");
  db.run(
    "CREATE TABLE IF NOT EXISTS _urban_instance_state (process_instance_key TEXT PRIMARY KEY, state TEXT, updated_at TEXT)",
  );
  db.run("INSERT INTO _urban_instance_state (process_instance_key, state, updated_at) VALUES ('PI-c1', 'TERMINATED', '2026-12-19T11:00:00.000Z')");
  const c = arm(computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 }), "control");
  assertEquals(c.outcomes, { succeeded: 0, failed: 0, unfinished: 1 });
});

test("a run without member PRs is segmented by its exposure repository", () => {
  const db = computeDb();
  run(db, "c1", "failed");
  exposure(db, "c1", "control");
  db.run("UPDATE delivery_units SET repo = NULL WHERE unit_id = 'delivery-graph:c1'");
  const r = computeEvaluationReport(db, { since: "7d", nowMs: NOW, minSample: 1 });
  assertEquals(r.segments.filter((s) => s.dimension === "repo").map((s) => s.key), ["o/r"]);
});

test("reads command history only for the selected runs, and not at all with no runs selected", () => {
  const db = computeDb();
  collected(db);
  const queries: string[] = [];
  const all = db.all.bind(db);
  db.all = <T>(sql: string, params?: unknown[]): T[] => {
    queries.push(sql);
    return all<T>(sql, params);
  };
  computeEvaluationReport(db, { since: "24h", nowMs: Date.now() });
  const usageReads = queries.filter((q) => /FROM compute_command_usage/.test(q) && /GROUP BY/.test(q) && !/HAVING/.test(q));
  assertEquals(usageReads.length, 0);
});

test("a same-key relaunch that flips the guidance flag marks the run mixed, never baseline", () => {
  const db = computeDb();
  run(db, "flip", "done");
  recordGuidanceAssignment(db, "flip", true, NOW);
  recordGuidanceAssignment(db, "flip", false, NOW);
  const row = db.all<{ guidance_enabled: number }>("SELECT guidance_enabled FROM compute_guidance_assignments WHERE run_key = 'flip'")[0];
  assertEquals(row.guidance_enabled, 2);
  const report = computeEvaluationReport(db, { since: "30d", nowMs: NOW });
  assertEquals(report.population.excluded.mixedAssignment, 1);
});

test("a repeated identical dispatch flag stays a single arm", () => {
  const db = computeDb();
  run(db, "same", "done");
  recordGuidanceAssignment(db, "same", false, NOW);
  const row = db.all<{ guidance_enabled: number }>("SELECT guidance_enabled FROM compute_guidance_assignments WHERE run_key = 'same'")[0];
  assertEquals(row.guidance_enabled, 0);
});
