// A minimal in-memory SqliteDb over migrations 185 + 220 (issues #1345, #1410) for the GitHub-usage tests.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb } from "@nanobpm/agentic/presence";

export function githubUsageDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  for (const m of ["185_github_usage.sql", "220_github_pool_hourly_unattributed.sql"]) {
    raw.exec(readFileSync(new URL(`../db/migrations/${m}`, import.meta.url), "utf8"));
  }
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  return db as unknown as SqliteDb;
}
