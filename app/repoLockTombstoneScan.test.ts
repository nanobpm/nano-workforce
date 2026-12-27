// Issue #1394: released `repo_locks` rows are retained as tombstones, so any lock read the graph poller,
// graph-run cleanup or a cancel runs every pass must be served by an index that skips them — never a
// full-table scan whose cost grows with retained lock history. This drives the REAL lock-store entry
// points over the shipping schema with a large tombstone set, captures every SQL statement they issue
// against `repo_locks`, and asserts SQLite's query plan for each never scans the whole table.
import type { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { type DataLayer, makeGateway } from "@nanobpm/urban";
import { freshData, sqliteDb } from "../test/reconcileDb.ts";
import {
  assertRepoLocksHeldIn,
  liveRepoLockRows,
  liveRepoLocksForProcess,
  releaseGraphRunLocksConfirmed,
  releaseRepoLocksForProcess,
  RepoLockSetWidenedError,
  releaseRepoLocksOf,
  snapshotLockRowsIn,
} from "./repoLockStore.ts";

const TOMBSTONES = 20_000;

function world() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const ins = raw.prepare(
    `INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, ?, 'shared', ?, 't', NULL, ?)`,
  );
  raw.exec("BEGIN");
  for (let i = 0; i < TOMBSTONES; i++) ins.run(`o/r${i % 50}`, `old-${i}:n:lock`, "released", String(1000 + i));
  ins.run("o/r", "g1:n1:lock", "held", "77");
  ins.run("o/r", "o/r#5", "queued", "78");
  raw.exec("COMMIT");
  raw.exec("ANALYZE");
  return { data, raw };
}

/** A DataLayer over the same raw db whose SQLite seam records every statement touching `repo_locks`
 *  (transactions included — they run through the same seam). */
function capture(raw: DatabaseSync) {
  const seen: { sql: string; params: unknown[] }[] = [];
  const base = sqliteDb(raw);
  const rec = (sql: string, params: unknown[] = []) => {
    if (sql.includes("repo_locks")) seen.push({ sql, params });
  };
  const gw = makeGateway({
    ...base,
    run: (sql, params) => (rec(sql, params), base.run(sql, params)),
    all: (sql, params) => (rec(sql, params), base.all(sql, params)),
  });
  const data: DataLayer = { ...freshData().data, open: () => gw };
  return { data, tx: gw, seen };
}

/** Statements whose plan reads every `repo_locks` row (a bare SCAN, or a SCAN of a non-partial index). */
function fullScans(raw: DatabaseSync, seen: { sql: string; params: unknown[] }[]): string[] {
  const bad: string[] = [];
  for (const { sql, params } of seen) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)/i.test(sql)) continue;
    const plan = raw
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params.map((p) => (p === undefined ? null : p)) as never[])
      .map((r) => String(r.detail));
    const scan = plan.find((d) => /^SCAN (repo_locks|l)\b/.test(d) && !/USING INDEX ix_repo_locks_(live|unreleased_)/.test(d));
    if (scan) bad.push(`${scan} :: ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
  }
  return bad;
}

test("graph polling, cleanup and cancel lock reads never scan retained tombstones (issue #1394)", async () => {
  const { raw } = world();
  const c = capture(raw);
  await liveRepoLockRows(c.data);
  await liveRepoLocksForProcess(c.data, "77");
  await releaseGraphRunLocksConfirmed(c.data, null, "g1");
  await releaseRepoLocksForProcess(c.data, null, "78");
  await releaseRepoLocksOf(c.data, ["old-1:n:lock", "o/r#5"]);
  await snapshotLockRowsIn(c.tx, ["old-2:n:lock", "o/r#5"]);
  // A seeded key so the tombstone lookup really issues SQL; outside any held mutex it must throw the
  // widened-lock-set error (and only that).
  const before = c.seen.length;
  await assertRepoLocksHeldIn(c.tx, ["old-3:n:lock"]).then(
    () => assert.fail("expected RepoLockSetWidenedError"),
    (err: unknown) => assertEquals(err instanceof RepoLockSetWidenedError, true),
  );
  assertEquals(c.seen.length > before, true);
  assertEquals(c.seen.length > 5, true);
  assertEquals(fullScans(raw, c.seen), []);
  // Cleanup really ran: the live graph-node lock is now a tombstone too.
  assertEquals(raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'g1:n1:lock'`).get()?.state, "released");
});
