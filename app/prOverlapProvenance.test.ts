// Issue #1134 / PR #1137 review: dependency PROVENANCE against real SQLite. An automatic overlap edge
// is `source = 'overlap'` (waivable); an explicit declaration is NULL and always wins — whether it
// existed first or is added later — so a closed/cancelled leader can never waive an explicit dep.
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { addOverlapDependency, unionDependencies, withOverlapLock } from "./service.ts";

function realDeps() {
  const db = new DatabaseSync(":memory:");
  // The base table exactly as 004_merge.sql declares it, then migration 159 (adds `source`).
  db.exec(`CREATE TABLE IF NOT EXISTS pr_dependencies (
    pr_key TEXT NOT NULL, depends_on_key TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (pr_key, depends_on_key))`);
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/159_pr_overlaps.sql", import.meta.url)), "utf8"));
  const q = {
    async exec(sql: string, params: unknown[] = []) {
      db.prepare(sql).run(...params.map((p) => (p ?? null) as SQLInputValue));
    },
  };
  const data = { open: () => ({ ...q, tx: async (fn: (t: typeof q) => Promise<unknown>) => fn(q) }) } as unknown as DataLayer;
  const source = (pr: string, dep: string) =>
    (db.prepare(`SELECT source FROM pr_dependencies WHERE pr_key = ? AND depends_on_key = ?`).get(pr, dep) as { source: string | null } | undefined)?.source;
  return { data, source, db };
}

test("provenance: an overlap edge is tagged 'overlap'", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#1");
  assertEquals(source("o/r#2", "o/r#1"), "overlap");
  db.close();
});

test("provenance: an explicit dep declared FIRST is never downgraded by an overlap edge", async () => {
  const { data, source, db } = realDeps();
  await unionDependencies(data, "o/r#2", ["o/r#1"]);
  await addOverlapDependency(data, "o/r#2", "o/r#1");
  assertEquals(source("o/r#2", "o/r#1"), null);
  db.close();
});

test("provenance: an explicit dep declared LATER clears the overlap source", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#1");
  await unionDependencies(data, "o/r#2", ["o/r#1"]);
  assertEquals(source("o/r#2", "o/r#1"), null);
  db.close();
});

test("provenance: an overlap edge never makes a PR wait on itself", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#2");
  assertEquals(source("o/r#2", "o/r#2"), undefined);
  db.close();
});

test("concurrent enrollments in one repo run their overlap passes strictly one after another", async () => {
  const events: string[] = [];
  const pass = (id: string) => async () => {
    events.push(`${id}:start`);
    await new Promise((r) => setTimeout(r, 5));
    events.push(`${id}:end`);
  };
  await Promise.all([withOverlapLock("o/r", pass("a")), withOverlapLock("o/r", pass("b")), withOverlapLock("o/other", pass("c"))]);
  const r = events.filter((e) => !e.startsWith("c"));
  assertEquals(r, ["a:start", "a:end", "b:start", "b:end"]);
});
