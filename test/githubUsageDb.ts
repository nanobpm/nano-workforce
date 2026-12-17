// A minimal in-memory SqliteDb over migration 178 (issue #1345) for the GitHub-usage tests.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDb } from "@nanobpm/agentic/presence";

export function githubUsageDb(): SqliteDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(new URL("../db/migrations/185_github_usage.sql", import.meta.url), "utf8"));
  type P = (string | number | null)[];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as P)),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as P)),
  };
  return db as unknown as SqliteDb;
}
