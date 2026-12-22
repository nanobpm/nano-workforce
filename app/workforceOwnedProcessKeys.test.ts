// Issue #1252: the incident-revival ownership set must cover every live Workforce run, not only PR
// loops — a GitHub-transient incident in a feature / epic / delivery-graph run must stay revivable.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "#test-migrations";
import { workforceOwnedProcessKeys } from "./prProjection.ts";

const NOW = "2026-01-01T00:00:00Z";

function fakeData(db: DatabaseSync): DataLayer {
  const source = {
    db: {
      all: (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[])),
    },
  };
  return { source: () => source } as unknown as DataLayer;
}

test("workforceOwnedProcessKeys: includes live feature runs and excludes settled ones", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  applyMigrationSet(db, readMigrationSetFromDisk());
  // Stand-in for the managed `release_gates__tracking` derived VIEW urban provisions at mount.
  db.exec("CREATE VIEW IF NOT EXISTS release_gates__tracking AS SELECT g.*, g.status AS derived_status FROM release_gates g;");
  const ins = db.prepare(
    "INSERT INTO feature_runs(feature_key,repo,issue_number,issue_url,base_branch,status,process_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  ins.run("o/r#1", "o/r", 1, "u", "main", "running", "feat-live", NOW, NOW);
  ins.run("o/r#2", "o/r", 2, "u", "main", "failed", "feat-done", NOW, NOW);
  const keys = workforceOwnedProcessKeys(fakeData(db));
  assertEquals(keys.includes("feat-live"), true, "a running feature run's instance is owned");
  assertEquals(keys.includes("feat-done"), false, "a settled feature run is not scanned");
});

test("workforceOwnedProcessKeys: includes unsettled issue-settle instances, never settled rows, claims or the sentinel (#1511)", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  applyMigrationSet(db, readMigrationSetFromDisk());
  db.exec("CREATE VIEW IF NOT EXISTS release_gates__tracking AS SELECT g.*, g.status AS derived_status FROM release_gates g;");
  const ins = db.prepare("INSERT INTO feature_issue_settles(feature_key,run_process_key,settle_key,created_at,settled_at) VALUES(?,?,?,?,?)");
  ins.run("o/r#1", "run-1", "settle-live", NOW, null);
  ins.run("o/r#2", "run-2", "settle-done", NOW, NOW);
  ins.run("o/r#3", "run-3", "starting", NOW, null);
  ins.run("o/r#4", "run-4", "starting:tok", NOW, null);
  ins.run("o/r#5", "run-5", "pre-1511", NOW, null);
  const keys = workforceOwnedProcessKeys(fakeData(db));
  assertEquals(keys.includes("settle-live"), true, "an unsettled settle instance is owned (revivable)");
  for (const k of ["settle-done", "starting", "starting:tok", "pre-1511"]) assertEquals(keys.includes(k), false, `${k} is not owned`);
});

test("workforceOwnedProcessKeys: includes live release gates (by derived status) so a collect incident is revivable", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  applyMigrationSet(db, readMigrationSetFromDisk());
  // Stand-in for the managed `release_gates__tracking` derived VIEW urban provisions at mount.
  db.exec("CREATE VIEW IF NOT EXISTS release_gates__tracking AS SELECT g.*, g.status AS derived_status FROM release_gates g;");
  const ins = db.prepare("INSERT INTO release_gates(gate_key,repo,mode,status,process_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?)");
  ins.run("o/r@1", "o/r", "approval", "collecting", "gate-collecting", NOW, NOW);
  ins.run("o/r@2", "o/r", "approval", "awaiting_approval", "gate-awaiting", NOW, NOW);
  ins.run("o/r@3", "o/r", "approval", "clear", "gate-clear", NOW, NOW);
  const keys = workforceOwnedProcessKeys(fakeData(db));
  assertEquals(keys.includes("gate-collecting"), true, "a gate stuck at collecting is owned (revivable)");
  assertEquals(keys.includes("gate-awaiting"), true);
  assertEquals(keys.includes("gate-clear"), false, "a settled gate is not scanned");
});
