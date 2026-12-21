// PR #1780 review: every reopen path re-runs ONE owner/marker/liveness guard immediately before
// `gh pr reopen`, so a run cancelled or replaced while closer evidence was being read never reopens.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { reopenOwnershipGuard } from "./mergeStage.ts";

function sqliteData(): { db: DatabaseSync; data: DataLayer } {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT, process_key TEXT, fresh_head_run_head TEXT);
    CREATE TABLE pull_requests__tracking (pr_key TEXT, derived_status TEXT);
    INSERT INTO pull_requests VALUES ('o/r#1', 'p1', 'm1');
    INSERT INTO pull_requests__tracking VALUES ('o/r#1', 'waiting_merge');`);
  const open = () => ({
    // biome-ignore lint/suspicious/noExplicitAny: sqlite binding params
    query: async (sql: string, params: any[]) => db.prepare(sql).all(...params),
  });
  // biome-ignore lint/plugin: minimal DataLayer test double
  return { db, data: { open } as unknown as DataLayer };
}

test("reopenOwnershipGuard: a live owner still holding the marker may reopen", async () => {
  const { data } = sqliteData();
  assertEquals(await reopenOwnershipGuard(data, "o/r#1", "p1", "m1")(), true);
});

test("reopenOwnershipGuard: a cancelled (terminal) run vetoes the reopen", async () => {
  const { db, data } = sqliteData();
  db.exec(`UPDATE pull_requests__tracking SET derived_status = 'abandoned'`);
  assertEquals(await reopenOwnershipGuard(data, "o/r#1", "p1", "m1")(), false);
});

test("reopenOwnershipGuard: a replaced owner or a changed marker vetoes the reopen", async () => {
  const { data } = sqliteData();
  assertEquals(await reopenOwnershipGuard(data, "o/r#1", "p2", "m1")(), false);
  assertEquals(await reopenOwnershipGuard(data, "o/r#1", "p1", "m2")(), false);
});
