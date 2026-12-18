// Coverage for the `adversarial_hit_rate` VIEW (212_adversarial_passes.sql, issue #1361): the day
// axis is the UNION of pass days and merge days, so a merge-only day (no adversarial passes, e.g. the
// stage disabled) still reports its merge count and rounds-to-merge.

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertEquals } from "#test-assert";

const MIGRATION = fileURLToPath(new URL("../db/migrations/212_adversarial_passes.sql", import.meta.url));

function viewDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, current_round INTEGER, merged_at TEXT);");
  db.exec(readFileSync(MIGRATION, "utf8"));
  return db;
}

function rows(db: DatabaseSync): string {
  return JSON.stringify(
    db
      .prepare(
        "SELECT day, passes, blocking_passes, hit_rate_pct, merged, avg_rounds_to_merge FROM adversarial_hit_rate ORDER BY day",
      )
      .all(),
  );
}

test("adversarial_hit_rate keeps merge-only and pass-only days", () => {
  const db = viewDb();
  const pass = db.prepare(
    "INSERT INTO adversarial_passes (pass_key, pr_key, round, pass, findings_blocking, findings_minor, findings_generated, created_at) VALUES (?, 'o/r#1', 1, 1, ?, 0, 1, ?)",
  );
  pass.run("j1", 1, "2026-12-17T10:00:00Z");
  pass.run("j2", 0, "2026-12-17T11:00:00Z");
  pass.run("j3", 0, "2026-12-19T11:00:00Z");
  db.prepare("INSERT INTO pull_requests VALUES ('o/r#1', 3, '2026-12-18T09:00:00Z')").run();
  db.prepare("INSERT INTO pull_requests VALUES ('o/r#2', 2, NULL)").run();
  assertEquals(
    rows(db),
    JSON.stringify([
      { day: "2026-12-17", passes: 2, blocking_passes: 1, hit_rate_pct: 50, merged: 0, avg_rounds_to_merge: null },
      { day: "2026-12-18", passes: 0, blocking_passes: 0, hit_rate_pct: null, merged: 1, avg_rounds_to_merge: 3 },
      { day: "2026-12-19", passes: 1, blocking_passes: 0, hit_rate_pct: 0, merged: 0, avg_rounds_to_merge: null },
    ]),
  );
});
