// A minimal in-memory SqliteDb over the presence, capacity and host-memory migrations (issue #1824).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb } from "@nanobpm/agentic/presence";

export function hostMemoryDb(enrolledHosts: readonly string[] = ["worker-1"]): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  for (const m of ["023_agentic_presence.sql", "173_capacity_samples.sql", "275_host_memory_samples.sql"]) {
    raw.exec(readFileSync(new URL(`../db/migrations/${m}`, import.meta.url), "utf8"));
  }
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  for (const host of enrolledHosts) {
    db.run(
      "INSERT INTO agentic_presence (instance, connection_id, identity, host, registered_at, last_seen) VALUES (?, 'c', 'id', ?, '2026-12-21T00:00:00.000Z', 0)",
      [`w-${host}`, host],
    );
  }
  return db as unknown as SqliteDb;
}
