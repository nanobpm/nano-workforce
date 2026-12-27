// Repository ownership of compute usage (issue #1705): deterministic SQLite tests over the ONE
// resolution (app/computeRepo.ts) as consumed by the canonical compute read (app/computeUsage.ts).
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { normalizeRepo, repoEvidence, repoOfPrKey, resolveRepo } from "./computeRepo.ts";
import { computeBreakdown, computeRows, computeSummary } from "./computeUsage.ts";

type P = (string | number | null)[];
function freshDb(): { db: SqliteDb; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  return { db: db as unknown as SqliteDb, raw };
}

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const AT = new Date(NOW - 60_000).toISOString();
let seq = 0;

function cmd(db: SqliteDb, pi: string | null, root: string | null, cpuUs = 1_000_000): void {
  seq++;
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, process_instance_key, root_process_instance_key, produced_at, commit_status,
       command_family, measurement_state, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES ('A', ?, ?, ?, ?, 'COMMITTED', 'test', 'measured', ?, ?, 1, ?, ?)`,
    [`h${seq}`, pi, root, AT, cpuUs, cpuUs, AT, AT],
  );
}
function feature(db: SqliteDb, key: string, repo: string, process: string): void {
  db.run(
    `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at)
     VALUES (?, ?, 1, 'https://example.com/i/1', 'main', 'running', ?, ?, ?)`,
    [key, repo, process, AT, AT],
  );
}
function plan(db: SqliteDb, key: string, repo: string, process: string): void {
  db.run(
    `INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at)
     VALUES (?, ?, 1, 'https://example.com/i/1', 'dispatched', ?, ?, ?)`,
    [key, repo, process, AT, AT],
  );
}
function pr(db: SqliteDb, key: string, repo: string, process: string | null): void {
  db.run(
    "INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, ?, 1, 'https://example.com/pr', 'converging', ?, ?, ?)",
    [key, repo, process, AT, AT],
  );
}
function unit(db: SqliteDb, id: string, repo: string, process: string, parent: string | null = null): void {
  db.run(
    "INSERT INTO delivery_units (unit_id, kind, parent_unit_id, repo, title, process_key, delivery_status, status, updated_at) VALUES (?, 'plan-task', ?, ?, ?, ?, 'running', 'running', ?)",
    [id, parent, repo, id, process, AT],
  );
}
const groups = (db: SqliteDb, by: "repo" | "repoSource") =>
  Object.fromEntries(computeBreakdown(db, { since: "24h", nowMs: NOW, by }).groups.map((g) => [g.key, g.commands]));

test("helpers: repos normalise case-insensitively and PR keys yield their repo", () => {
  assertEquals(normalizeRepo(" O/R "), "o/r");
  assertEquals(normalizeRepo(""), null);
  assertEquals(repoOfPrKey("Owner/Repo#12"), "owner/repo");
  assertEquals(repoOfPrKey("garbage"), null);
});

test("PR-only: a convergence run owned by no feature/plan resolves via pull_requests and via rounds", () => {
  const { db } = freshDb();
  pr(db, "o/pr#1", "o/pr", "CONV1");
  cmd(db, "CONV1", "CONV1");
  // A convergence instance known only through a persisted round (PR row lacks its process key).
  pr(db, "o/rounds#2", "o/rounds", null);
  db.run("INSERT INTO rounds (pr_key, round_no, started_at, ended_at, process_instance_key) VALUES ('o/rounds#2', 1, ?, ?, 'CONV2')", [AT, AT]);
  cmd(db, "CONV2", "CONV2");
  assertEquals(groups(db, "repo"), { "o/pr": 1, "o/rounds": 1 });
  assertEquals(groups(db, "repoSource"), { process: 2 });
});

test("nested: a child process prefers its own exact evidence over the root; an unlinked child falls back to the root", () => {
  const { db } = freshDb();
  plan(db, "o/epic#9", "o/epic", "ROOT");
  unit(db, "task-a", "o/child", "CHILD_A");
  cmd(db, "CHILD_A", "ROOT"); // exact: the plan-task's own repo
  cmd(db, "CHILD_B", "ROOT"); // no evidence for the child: root fallback
  cmd(db, "ROOT", "ROOT");
  assertEquals(groups(db, "repo"), { "o/epic": 2, "o/child": 1 });
  assertEquals(groups(db, "repoSource"), { process: 2, root: 1 });
});

test("overlapping: the same process linked by several tables to ONE repo resolves once (case-insensitive)", () => {
  const { db } = freshDb();
  feature(db, "o/r#1", "O/R", "P1");
  pr(db, "o/r#5", "o/r", "P1");
  cmd(db, "P1", "P1");
  assertEquals(groups(db, "repo"), { "o/r": 1 });
  assertEquals(computeSummary(db, { since: "24h", nowMs: NOW, filters: { repo: "O/R" } }).totals.commands, 1);
});

test("cross-repo: a child in another repo is charged to its own repo, never to the root's sibling", () => {
  const { db } = freshDb();
  plan(db, "o/epic#9", "o/epic", "ROOT");
  unit(db, "task-x", "other/lib", "CHILD_X");
  cmd(db, "CHILD_X", "ROOT", 3_000_000);
  cmd(db, "ROOT", "ROOT", 1_000_000);
  const b = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "repo" }).groups;
  assertEquals(
    b.map((g) => [g.key, g.cpuSeconds]),
    [
      ["other/lib", 3],
      ["o/epic", 1],
    ],
  );
});

test("ambiguous: conflicting evidence stays unknown and never falls through to the root", () => {
  const { db } = freshDb();
  feature(db, "o/root#1", "o/root", "ROOT");
  unit(db, "u1", "o/a", "AMB");
  pr(db, "o/b#2", "o/b", "AMB");
  cmd(db, "AMB", "ROOT");
  assertEquals(groups(db, "repo"), { unknown: 1 });
  assertEquals(groups(db, "repoSource"), { ambiguous: 1 });
});

test("missing linkage: no evidence (or no keys) stays unknown/unlinked", () => {
  const { db } = freshDb();
  cmd(db, "NOPE", "NOPE");
  cmd(db, null, null);
  assertEquals(groups(db, "repo"), { unknown: 2 });
  assertEquals(groups(db, "repoSource"), { unlinked: 2 });
});

test("conservation: one count per invocation and Σ CPU over repo groups (incl. unknown) equals the total", () => {
  const { db } = freshDb();
  feature(db, "o/r#1", "o/r", "F");
  pr(db, "o/r#2", "o/r", "C");
  unit(db, "u1", "o/a", "AMB");
  pr(db, "o/b#3", "o/b", "AMB");
  cmd(db, "F", "F", 1_000_000);
  cmd(db, "C", "C", 2_000_000);
  cmd(db, "AMB", "AMB", 4_000_000);
  cmd(db, "X", "X", 8_000_000);
  const total = computeSummary(db, { since: "24h", nowMs: NOW }).totals;
  const b = computeBreakdown(db, { since: "24h", nowMs: NOW, by: "repo" }).groups;
  assertEquals(
    b.reduce((s, g) => s + g.commands, 0),
    total.commands,
  );
  assertEquals(
    b.reduce((s, g) => s + (g.cpuSeconds ?? 0), 0),
    total.cpuSeconds,
  );
  assertEquals(total.commands, 4);
});

test("coverage comparison: the shared resolution attributes PR convergence and child CPU the old root-only lookup left unknown", () => {
  const { db } = freshDb();
  // A representative mix: a feature run, its PR convergence, an epic with a plan-task child, and an orphan.
  feature(db, "o/r#1", "o/r", "FEAT");
  pr(db, "o/r#2", "o/r", "CONV");
  plan(db, "o/e#3", "o/e", "EPIC");
  unit(db, "t1", "o/e", "CELL");
  cmd(db, "FEAT", "FEAT", 1_000_000);
  cmd(db, "CONV", "CONV", 5_000_000);
  cmd(db, "CELL", "CELL", 3_000_000); // child instance that is its own root
  cmd(db, "ORPHAN", "ORPHAN", 1_000_000);
  // The pre-#1705 lookup: feature_runs, then plans, by (root, own) process key.
  const old = db.all<{ cpu: number; repo: string | null }>(
    `SELECT u.cpu_us AS cpu, COALESCE(
       (SELECT fr.repo FROM feature_runs fr WHERE fr.process_key IN (u.root_process_instance_key, u.process_instance_key) LIMIT 1),
       (SELECT p.repo FROM plans p WHERE p.process_key IN (u.root_process_instance_key, u.process_instance_key) LIMIT 1)) AS repo
     FROM compute_command_usage u`,
  );
  const share = (rows: { cpu: number; known: boolean }[]) => rows.filter((r) => r.known).reduce((s, r) => s + r.cpu, 0) / rows.reduce((s, r) => s + r.cpu, 0);
  const before = share(old.map((r) => ({ cpu: r.cpu, known: r.repo !== null })));
  const after = share(
    computeRows(db, new Date(NOW - 86_400_000).toISOString(), new Date(NOW).toISOString()).map((r) => ({ cpu: r.cpuUs ?? 0, known: r.repo !== "unknown" })),
  );
  assertEquals(before, 0.1);
  assertEquals(after, 0.9);
});

test("lookups are bounded and indexed: only the requested keys, via process-key indexes", () => {
  const { db, raw } = freshDb();
  pr(db, "o/r#1", "o/r", "K1");
  assertEquals([...(repoEvidence(db, ["K1", null, "K1"]).get("K1") ?? [])], ["o/r"]);
  for (const sql of [
    "SELECT process_key, repo FROM pull_requests WHERE process_key IN (?)",
    "SELECT process_key, repo FROM feature_runs WHERE process_key IN (?)",
    "SELECT process_key, repo FROM plans WHERE process_key IN (?)",
    "SELECT process_key, repo FROM delivery_units WHERE process_key IN (?)",
    "SELECT process_instance_key FROM rounds WHERE process_instance_key IN (?)",
  ]) {
    const plan = raw
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all("K1")
      .map((r) => String(r.detail))
      .join(" ");
    assertEquals(/USING (COVERING )?INDEX/.test(plan), true, `${sql} → ${plan}`);
  }
  assertEquals(resolveRepo(new Map(), null, null), { repo: null, source: "unlinked" });
});
