// The auto-accept policy journal (issue #1139) reads and writes `auto_accept_policies` through the
// SQLite gateway's synchronous `source().db`. ONE shared seam backs every admission fixture with a
// REAL in-memory SQLite built from the table's migrations, so journal / finalize statements execute
// as they do in production and no fixture can drift by omitting `source` (issue #1139 review).
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function policySqlite(seed: { subject_key: string; after_rounds: number }[] = []) {
  const db = new DatabaseSync(":memory:");
  const migration = (f: string) => readFileSync(new URL(`../db/migrations/${f}`, import.meta.url), "utf8");
  db.exec(migration("159_auto_accept.sql"));
  // Only 208's policy-journal columns: its other DDL targets tables this seam does not model.
  for (const stmt of migration("208_auto_accept_overlap_hardening.sql").split("\n").filter((l) => l.startsWith("ALTER TABLE auto_accept_policies"))) db.exec(stmt);
  // Issue #1940: admission persists the run's attribution (`run_submitters`) before the engine instance
  // exists, through this same gateway.
  db.exec(migration("292_run_submitters.sql"));
  db.exec(migration("293_run_submitters_authorized_repos.sql"));
  // Issue #2024: only 299's run_submitters column (its other DDL targets tables this seam does not model).
  for (const stmt of migration("299_declared_agent.sql").split("\n").filter((l) => l.startsWith("ALTER TABLE run_submitters"))) db.exec(stmt);
  for (const r of seed) db.prepare("INSERT INTO auto_accept_policies (subject_key, after_rounds, updated_at) VALUES (?, ?, 't')").run(r.subject_key, r.after_rounds);
  const gateway = {
    all: <T>(sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[])) as T[],
    run: (sql: string, params: unknown[] = []) => {
      db.prepare(sql).run(...(params as never[]));
    },
  };
  return { db, source: () => ({ db: gateway }), rows: () => db.prepare("SELECT * FROM auto_accept_policies").all() };
}
