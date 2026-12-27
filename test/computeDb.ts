// An in-memory SqliteDb over the full migration set, for the compute-attribution tests (issue #1558):
// attribution joins the compute projection with the delivery, PR, round and correlation tables.
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb } from "@nanobpm/urban";
import { applyMigrationSet, readMigrationSetFromDisk } from "./migrations.ts";

export function computeDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
    close: () => raw.close(),
  };
  return db as unknown as SqliteDb;
}
