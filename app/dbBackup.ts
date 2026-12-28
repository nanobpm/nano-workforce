// nano-workforce — online backup and restore of the app database (issue #2041).
//
// The app database runs in WAL mode, so copying only the main file misses every commit that still sits
// in the `-wal` sidecar. `backupDatabase` uses SQLite's online backup API instead: a consistent snapshot
// taken while the app runs. `VACUUM INTO` is deliberately not used: it renumbers the implicit rowids of
// tables without an INTEGER PRIMARY KEY, and urban's `_urban_write_provenance` refers to rows by rowid.
//
// A backup is written to a temporary name in the destination directory, verified, fsynced and only then
// renamed, so the final name never holds a partial or corrupt file.

import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import * as sqlite from "node:sqlite";

const { DatabaseSync } = sqlite;
type DatabaseSync = sqlite.DatabaseSync;

export const DEFAULT_APP_DB_URL = "file:./app.db";
/** urban's migration ledger: present in every booted app database. */
const LEDGER = "_urban_migrations";
const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);
const RESTORES_DDL = new URL("305_app_restores.sql", MIGRATIONS_DIR);
/** What SQLite may replay into, or read beside, the main file: a hot rollback journal counts too. */
const SIDECARS = ["-journal", "-wal", "-shm"] as const;
/** Every page in one step: a multi-step backup restarts whenever the running app commits. */
const ALL_PAGES = 0x7fff_ffff;
const BUSY_TIMEOUT_MS = 30_000;

/** Percent-decode a path, turning `decodeURIComponent`'s opaque `URIError` into a clear message. */
function decodePath(p: string, url: string): string {
  try {
    return decodeURIComponent(p);
  } catch (e) {
    throw new Error(`could not decode the path in datasource URL: ${url}`, { cause: e });
  }
}

/** Resolve a `file:` datasource URL to a filesystem path. Handles the opaque form (`file:./app.db`,
 *  `file:/abs/app.db`) and the authority form (`file:///abs/app.db`); refuses any other scheme. */
export function fileUrlToDbPath(url: string): string {
  if (!url.startsWith("file:")) throw new Error(`only file: datasource URLs are supported, got: ${url}`);
  let p: string;
  if (url.startsWith("file://")) {
    const parsed = new URL(url);
    if (parsed.hostname && parsed.hostname !== "localhost") {
      throw new Error(`remote file hosts are not supported, got host "${parsed.hostname}" in: ${url}`);
    }
    p = decodePath(parsed.pathname, url);
  } else {
    p = decodePath(url.slice("file:".length), url);
  }
  // Windows drive fixup: `/C:/x` -> `C:/x`.
  return /^\/[A-Za-z]:/.test(p) ? p.slice(1) : p;
}

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Make a rename durable. Windows cannot open a directory for fsync, and does not need it. */
function fsyncDir(dir: string): void {
  if (process.platform !== "win32") fsyncPath(dir);
}

function removeDbFiles(path: string): void {
  for (const suffix of ["", ...SIDECARS]) rmSync(path + suffix, { force: true });
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

export interface BackupInfo {
  /** When the backup was taken (ISO), or null for a database that no backup stamped. */
  backupAt: string | null;
  /** Migrations the database has applied. */
  migrations: string[];
}

/** Check that `path` is an intact nano-workforce app database. Throws with the reason otherwise. */
export function verifyDatabase(path: string): BackupInfo {
  if (!existsSync(path)) throw new Error(`no such file: ${path}`);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const problems = db.prepare("PRAGMA integrity_check").all().map((r) => String(r.integrity_check));
    if (problems.length !== 1 || problems[0] !== "ok") {
      throw new Error(`integrity check failed: ${problems.slice(0, 5).join("; ")}`);
    }
    if (!tableExists(db, LEDGER)) throw new Error("not a nano-workforce app database (no migration ledger)");
    const migrations = db.prepare(`SELECT * FROM "${LEDGER}"`).all().map((r) => String(r.name ?? r.id ?? Object.values(r)[0]));
    const stamp = tableExists(db, "app_restores")
      ? db.prepare("SELECT backup_at FROM app_restores ORDER BY id DESC LIMIT 1").get()
      : undefined;
    return { backupAt: stamp ? String(stamp.backup_at) : null, migrations };
  } catch (err) {
    throw new Error(`${path} is not usable: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    db?.close();
  }
}

/** Stamp a not-yet-published copy: record its age, owe a catch-up, and make it one self-contained file. */
function stampCopy(path: string, write: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    // A backup of a database older than migration 305 has no table yet; its DDL is IF NOT EXISTS.
    db.exec(readFileSync(RESTORES_DDL, "utf8"));
    write(db);
  } finally {
    db.close();
  }
}

export interface BackupResult {
  path: string;
  bytes: number;
  backupAt: string;
}

/** SQLite's online backup. Node has it from 22.16 / 23.8, but the app supports older versions and `main.ts`
 *  loads this module, so it must never be a named import: only taking a backup needs the newer Node. */
export function onlineBackup(from: { backup?: typeof sqlite.backup } = sqlite): typeof sqlite.backup {
  if (from.backup === undefined) throw new Error(`a backup needs Node 22.16 or later (this is ${process.version}); the app itself and a restore do not`);
  return from.backup;
}

/** Take a verified, consistent backup of the (possibly running) app database `source` at `dest`.
 *  An existing file at `dest` is replaced atomically, and only by a verified backup. */
export async function backupDatabase(source: string, dest: string, now: Date = new Date()): Promise<BackupResult> {
  const backup = onlineBackup();
  if (!existsSync(source)) throw new Error(`no app database at ${source}`);
  const target = resolve(dest);
  if (existsSync(target)) {
    if (statSync(target).isDirectory()) throw new Error(`${dest} is a directory; give a file name`);
    if (realpathSync(target) === realpathSync(source)) throw new Error("the backup path is the app database itself");
  }
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  // A sidecar may not exist yet, so its own name is compared as well as what it links to.
  const names = [join(realpathSync(dir), basename(target)), ...(existsSync(target) ? [realpathSync(target)] : [])];
  const sidecar = SIDECARS.find((s) => names.includes(realpathSync(source) + s));
  if (sidecar !== undefined) throw new Error(`the backup path is the app database's own ${sidecar} file; give another file name`);
  const tmp = join(dir, `.${basename(target)}.${randomUUID()}.partial`);
  const backupAt = now.toISOString();
  try {
    const db = new DatabaseSync(source, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
    try {
      await backup(db, tmp, { rate: ALL_PAGES });
    } finally {
      db.close();
    }
    stampCopy(tmp, (copy) => {
      copy.prepare("INSERT INTO app_restores (backup_at) VALUES (?)").run(backupAt);
    });
    verifyDatabase(tmp);
    fsyncPath(tmp);
    renameSync(tmp, target);
    fsyncDir(dir);
  } finally {
    removeDbFiles(tmp);
  }
  return { path: target, bytes: statSync(target).size, backupAt };
}

export interface RestoreResult {
  path: string;
  backupAt: string;
  /** Where a replaced database was moved (`--force`), or null. */
  replaced: string | null;
  /** Applied migrations this install does not ship: the backup comes from a newer release. */
  unknownMigrations: string[];
}

/** Put `backupPath` in place as the app database `dest`. Refuses when a database (or a leftover WAL
 *  or rollback journal, which SQLite would replay into the restored file) exists, unless `force`; the old files are then
 *  moved aside, never deleted. The app must not be running. */
export function restoreDatabase(backupPath: string, dest: string, opts: { force?: boolean; now?: Date } = {}): RestoreResult {
  const info = verifyDatabase(backupPath);
  const target = resolve(dest);
  if (existsSync(target) && realpathSync(target) === realpathSync(backupPath)) {
    throw new Error("the backup is the app database itself");
  }
  const existing = ["", ...SIDECARS].filter((s) => existsSync(target + s));
  if (existing.length > 0 && !opts.force) {
    throw new Error(
      `refusing to overwrite the existing database (${existing.map((s) => target + s).join(", ")}); ` +
        "stop the app and pass --force to move it aside and restore",
    );
  }
  const restoredAt = (opts.now ?? new Date()).toISOString();
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(target)}.${randomUUID()}.partial`);
  let backupAt = info.backupAt;
  let replaced: string | null = null;
  try {
    copyFileSync(backupPath, tmp);
    stampCopy(tmp, (db) => {
      if (backupAt === null) {
        // A copy taken without `npm run backup`: its age is unknown, but the catch-up is still owed.
        backupAt = statSync(backupPath).mtime.toISOString();
        db.prepare("INSERT INTO app_restores (backup_at) VALUES (?)").run(backupAt);
      }
      db.prepare(
        "UPDATE app_restores SET restored_at = ?, caught_up_at = NULL, ended_at = NULL WHERE id = (SELECT MAX(id) FROM app_restores)",
      ).run(restoredAt);
    });
    verifyDatabase(tmp);
    fsyncPath(tmp);
    if (existing.length > 0) {
      replaced = `${target}.replaced-${restoredAt.replace(/[:.]/g, "-")}`;
      for (const s of existing) renameSync(target + s, replaced + s);
    }
    renameSync(tmp, target);
    fsyncDir(dir);
  } finally {
    removeDbFiles(tmp);
  }
  const shipped = new Set(readdirSync(MIGRATIONS_DIR));
  return {
    path: target,
    backupAt: backupAt ?? restoredAt,
    replaced,
    unknownMigrations: info.migrations.filter((m) => m.endsWith(".sql") && !shipped.has(basename(m))),
  };
}
