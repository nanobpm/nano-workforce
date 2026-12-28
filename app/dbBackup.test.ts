// Online backup and restore of the app database (issue #2041).
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import { backupDatabase, fileUrlToDbPath, onlineBackup, restoreDatabase, verifyDatabase } from "./dbBackup.ts";
import { restorePending } from "./restoreSwitch.ts";

let dir = "";
let live: DatabaseSync;
const at = (name: string) => join(dir, name);
const values = (path: string): unknown[] => {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare("SELECT v FROM t ORDER BY v").all().map((r) => r.v);
  } finally {
    db.close();
  }
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nwf-backup-"));
  live = new DatabaseSync(at("app.db"));
  // The live shape: WAL mode, and commits that are not in the main file yet.
  live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
  live.exec("CREATE TABLE _urban_migrations (name TEXT PRIMARY KEY); INSERT INTO _urban_migrations VALUES ('001_init.sql')");
  live.exec("CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1), (2)");
});
afterEach(() => {
  live.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a backup of an open database holds the commits that are still in the WAL", async () => {
  copyFileSync(at("app.db"), at("naive.db"));
  assert.throws(() => values(at("naive.db")), /no such table/, "a copy of the main file misses them");

  const r = await backupDatabase(at("app.db"), at("deep/er/backup.db"), new Date("2026-01-02T03:04:05Z"));
  assert.deepEqual(values(r.path), [1, 2]);
  assert.deepEqual(verifyDatabase(r.path), { backupAt: "2026-01-02T03:04:05.000Z", migrations: ["001_init.sql"] });
  assert.deepEqual(readdirSync(at("deep/er")), ["backup.db"], "one self-contained file, nothing left over");
});

test("the backup keeps the rowids that urban's write provenance refers to", async () => {
  live.exec("DELETE FROM t WHERE v = 1; INSERT INTO t VALUES (3)");
  const { path } = await backupDatabase(at("app.db"), at("backup.db"));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT rowid AS id, v FROM t").all().map((r) => [r.id, r.v]), [[2, 2], [3, 3]]);
  } finally {
    db.close();
  }
});

test("a failed backup leaves the previous one in place and no partial file", async () => {
  await backupDatabase(at("app.db"), at("backup.db"));
  const good = readFileSync(at("backup.db"));
  live.exec("DROP TABLE _urban_migrations"); // the copy no longer verifies
  await assert.rejects(backupDatabase(at("app.db"), at("backup.db")), /no migration ledger/);
  assert.deepEqual(readFileSync(at("backup.db")), good);
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes("partial")), []);
});

test("a backup refuses a missing source and the database itself as its target", async () => {
  await assert.rejects(backupDatabase(at("nope.db"), at("backup.db")), /no app database/);
  assert.equal(existsSync(at("nope.db")), false);
  await assert.rejects(backupDatabase(at("app.db"), at("app.db")), /the app database itself/);
});

test("a backup refuses the database's own sidecars, also under another name or before they exist", async () => {
  symlinkSync(dir, at("alias"));
  symlinkSync(at("app.db-wal"), at("link.db"));
  for (const name of ["app.db-wal", "app.db-shm", "app.db-journal", "alias/app.db-wal", "alias/app.db-journal", "link.db"]) {
    await assert.rejects(backupDatabase(at("app.db"), at(name)), /the app database's own -(wal|shm|journal) file/, name);
  }
  await assert.rejects(backupDatabase(at("alias/app.db"), at("app.db-journal")), /own -journal file/);
  assert.equal(existsSync(at("app.db-journal")), false);
  assert.deepEqual(values(at("app.db")), [1, 2]);
});

test("a restore owes a catch-up; the backup itself is untouched", async () => {
  const { backupAt } = await backupDatabase(at("app.db"), at("backup.db"));
  const before = readFileSync(at("backup.db"));
  const r = restoreDatabase(at("backup.db"), at("new/app.db"));
  assert.deepEqual([r.backupAt, r.replaced, r.unknownMigrations], [backupAt, null, []]);
  assert.deepEqual(values(r.path), [1, 2]);
  assert.equal(restorePending(r.path), true);
  assert.equal(restorePending(at("app.db")), false);
  assert.deepEqual(readFileSync(at("backup.db")), before);
});

test("a restore refuses to overwrite a database, or a leftover WAL, unless forced; then it moves it aside", async () => {
  await backupDatabase(at("app.db"), at("backup.db"));
  live.exec("INSERT INTO t VALUES (9)");
  assert.throws(() => restoreDatabase(at("backup.db"), at("app.db")), /refusing to overwrite/);
  assert.deepEqual(values(at("app.db")), [1, 2, 9]);

  for (const [name, sidecar] of [["other.db", "-wal"], ["third.db", "-journal"]]) {
    writeFileSync(at(name + sidecar), "leftover");
    assert.throws(() => restoreDatabase(at("backup.db"), at(name)), /refusing to overwrite/);
    restoreDatabase(at("backup.db"), at(name), { force: true });
    assert.equal(existsSync(at(name + sidecar)), false, `${sidecar} cannot be replayed into the restored file`);
    assert.deepEqual(values(at(name)), [1, 2]);
  }

  live.close();
  live = new DatabaseSync(":memory:");
  const r = restoreDatabase(at("backup.db"), at("app.db"), { force: true });
  assert.deepEqual(values(at("app.db")), [1, 2]);
  assert.ok(r.replaced);
  assert.deepEqual(values(r.replaced), [1, 2, 9]);
});

test("a restore refuses a damaged file and one that is not an app database", async () => {
  await backupDatabase(at("app.db"), at("backup.db"));
  writeFileSync(at("cut.db"), readFileSync(at("backup.db")).subarray(0, 5_000));
  writeFileSync(at("text.db"), "not a database at all, just some text that is long enough to be read as a header.".repeat(20));
  new DatabaseSync(at("foreign.db")).close();
  for (const f of ["cut.db", "text.db", "foreign.db", "missing.db"]) {
    assert.throws(() => restoreDatabase(at(f), at("target.db")), /not usable|no such file/, f);
    assert.equal(existsSync(at("target.db")), false, f);
  }
});

test("a hand-made copy still owes a catch-up, and a newer release's backup is flagged", () => {
  live.exec("INSERT INTO _urban_migrations VALUES ('999_from_the_future.sql')");
  live.close();
  live = new DatabaseSync(":memory:");
  const r = restoreDatabase(at("app.db"), at("new.db"));
  assert.equal(restorePending(r.path), true);
  assert.deepEqual(r.unknownMigrations, ["999_from_the_future.sql"]);
});

test("datasource URLs: file: only, decoded, never a remote host", () => {
  assert.equal(fileUrlToDbPath("file:./a%20b.db"), "./a b.db");
  assert.equal(fileUrlToDbPath("file:///srv/app.db"), "/srv/app.db");
  assert.throws(() => fileUrlToDbPath("postgres://localhost/x"), /only file:/);
  assert.throws(() => fileUrlToDbPath("file://elsewhere/app.db"), /remote file hosts/);
  assert.throws(() => fileUrlToDbPath("file:./%zz.db"), /could not decode/);
});

test("a Node without the online backup can still load the module; only a backup is refused", () => {
  assert.throws(() => onlineBackup({}), /needs Node 22\.16/);
  const source = readFileSync(new URL("./dbBackup.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /import \{[^}]*\} from "node:sqlite"/, "a named import fails to link where the export is missing");
});
