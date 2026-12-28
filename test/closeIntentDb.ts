// A real in-memory SQLite DataLayer double for the close-intent state machine (issue #1782). It applies the
// actual `pr_close_intents` migration, so the conditional transitions run as real SQL, not an emulation.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { DataLayer } from "@nanobpm/urban";

// Resolved by name, not prefix: a merge from main can renumber an unmerged migration, and a hard-coded
// prefix then breaks every test that uses this double.
const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);
function migration(suffix: string): URL {
  const hits = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_/.test(f) && f.replace(/^\d+_/, "") === suffix);
  if (hits.length !== 1) throw new Error(`expected exactly one migration named *_${suffix}, found ${hits.length}`);
  return new URL(hits[0], MIGRATIONS_DIR);
}
const MIGRATION = migration("pr_close_intents.sql");
const ATTEMPTS_MIGRATION = migration("pr_close_attempts.sql");
const PARKED_CONFIRMATION_MIGRATION = migration("pr_close_intents_parked_confirmation.sql");
const ATTEMPT_TIMINGS_MIGRATION = migration("pr_close_attempts_timings.sql");

export type PrRowSeed = { pr_key: string; process_key?: string | null; status?: string; fresh_head_run_head?: string | null };

export interface CloseIntentDb {
  data: DataLayer;
  db: DatabaseSync;
  pr: (prKey: string) => Record<string, unknown> | undefined;
  intent: (prKey: string) => Record<string, unknown> | undefined;
}

function bind(params: unknown[] | undefined): SQLInputValue[] {
  return (params ?? []).map((p) => (p === undefined ? null : typeof p === "boolean" ? Number(p) : (p as SQLInputValue)));
}

/** Creates the DB. `seedLegacy` runs between the base schema and the migration, to test its conversion. */
export function closeIntentDb(rows: PrRowSeed[] = [], seedLegacy?: (db: DatabaseSync) => void): CloseIntentDb {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, process_key TEXT, status TEXT, fresh_head_run_head TEXT, merge_requested INTEGER, updated_at TEXT)`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, status AS derived_status FROM pull_requests`);
  for (const r of rows) {
    db.prepare(`INSERT INTO pull_requests (pr_key, process_key, status, fresh_head_run_head, updated_at) VALUES (?, ?, ?, ?, 't0')`).run(r.pr_key, r.process_key ?? null, r.status ?? "waiting_merge", r.fresh_head_run_head ?? null);
  }
  seedLegacy?.(db);
  db.exec(readFileSync(MIGRATION, "utf8"));
  db.exec(readFileSync(ATTEMPTS_MIGRATION, "utf8"));
  db.exec(readFileSync(PARKED_CONFIRMATION_MIGRATION, "utf8"));
  db.exec(readFileSync(ATTEMPT_TIMINGS_MIGRATION, "utf8"));
  const source = {
    async query(sql: string, params?: unknown[]) {
      return db.prepare(sql).all(...bind(params));
    },
    async exec(sql: string, params?: unknown[]) {
      return { changed: Number(db.prepare(sql).run(...bind(params)).changes) };
    },
  };
  const table = (name: string, pk = "id") => ({
    async get(id: unknown) {
      return db.prepare(`SELECT * FROM "${name}" WHERE "${pk}" = ?`).get(...bind([id])) ?? null;
    },
    async find(where: Record<string, unknown>) {
      const keys = Object.keys(where);
      return db.prepare(`SELECT * FROM "${name}"${keys.length ? ` WHERE ${keys.map((k) => `"${k}" = ?`).join(" AND ")}` : ""}`).all(...bind(keys.map((k) => where[k])));
    },
    async update(id: unknown, patch: Record<string, unknown>) {
      const keys = Object.keys(patch);
      if (keys.length) db.prepare(`UPDATE "${name}" SET ${keys.map((k) => `"${k}" = ?`).join(", ")} WHERE "${pk}" = ?`).run(...bind([...keys.map((k) => patch[k]), id]));
    },
  });
  // biome-ignore lint/plugin: minimal DataLayer test double over a real SQLite database
  const data = { open: () => source, table } as unknown as DataLayer;
  return {
    data,
    db,
    pr: (k) => db.prepare(`SELECT * FROM pull_requests WHERE pr_key = ?`).get(k) as Record<string, unknown> | undefined,
    intent: (k) => db.prepare(`SELECT * FROM pr_close_intents WHERE pr_key = ?`).get(k) as Record<string, unknown> | undefined,
  };
}
