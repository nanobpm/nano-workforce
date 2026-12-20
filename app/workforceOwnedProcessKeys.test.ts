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
  const ins = db.prepare(
    "INSERT INTO feature_runs(feature_key,repo,issue_number,issue_url,base_branch,status,process_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  ins.run("o/r#1", "o/r", 1, "u", "main", "running", "feat-live", NOW, NOW);
  ins.run("o/r#2", "o/r", 2, "u", "main", "failed", "feat-done", NOW, NOW);
  const keys = workforceOwnedProcessKeys(fakeData(db));
  assertEquals(keys.includes("feat-live"), true, "a running feature run's instance is owned");
  assertEquals(keys.includes("feat-done"), false, "a settled feature run is not scanned");
});
