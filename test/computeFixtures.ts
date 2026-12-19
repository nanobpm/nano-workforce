// Shared compute-projection fixtures for the /compute read tests (issue #1557): an in-memory DB with the
// compute migration applied and a row inserter (upsert on the projection's primary key).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb } from "@nanobpm/agentic/presence";

export function computeDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  for (const m of ["230_compute_usage.sql", "231_compute_usage_at_index.sql"]) {
    raw.exec(readFileSync(new URL(`../db/migrations/${m}`, import.meta.url), "utf8"));
  }
  return {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as string[])),
    all: <T>(sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as string[])) as T[],
  } as unknown as SqliteDb;
}

interface Row {
  run?: string;
  item: string;
  at: string | null;
  status?: string;
  state?: string;
  family?: string;
  kind?: string;
  scope?: string;
  element?: string | null;
  def?: string | null;
  cpuUs?: number | null;
  wallUs?: number | null;
  rss?: number | null;
}

export function insertUsage(db: SqliteDb, r: Row): void {
  const measured = (r.state ?? "measured") === "measured";
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, produced_at, commit_status, command_family, command_kind, command_scope,
       measurement_state, element_id, process_definition_id, wall_us, cpu_us, max_rss_bytes, collected_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (agent_instance_key, history_item_key) DO UPDATE SET commit_status = excluded.commit_status`,
    [
      r.run ?? "a1",
      r.item,
      r.at,
      r.status ?? "COMMITTED",
      r.family ?? "cargo",
      r.kind ?? "test",
      r.scope ?? "workspace",
      r.state ?? "measured",
      r.element === undefined ? "implement-task" : r.element,
      r.def === undefined ? "feature" : r.def,
      measured ? (r.wallUs ?? 2_000_000) : null,
      measured ? (r.cpuUs ?? 1_000_000) : null,
      measured ? (r.rss === undefined ? 100 : r.rss) : null,
      "2026-12-19T12:29:00.000Z",
      "2026-12-19T12:29:00.000Z",
    ],
  );
}

