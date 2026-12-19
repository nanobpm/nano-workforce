// Issue #1496: migration 211 drops every automatic overlap edge and keeps explicit ones.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";

test("migration 211 deletes source='overlap' edges, keeps explicit ones, and makes overlap rows informational", () => {
  const { db } = memDataFor(["001_init.sql", "004_merge.sql", "170_pr_overlaps.sql"]);
  db.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, source, created_at) VALUES ('o/r#2', 'o/r#1', 'overlap', 't')").run();
  db.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, source, created_at) VALUES ('o/r#3', 'o/r#1', NULL, 't')").run();
  const row = db.prepare("INSERT INTO pr_overlaps (pr_key, other_key, relation, files, created_at) VALUES (?, ?, ?, '[]', 't')");
  row.run("o/r#2", "o/r#1", "waits-on");
  row.run("o/r#1", "o/r#2", "leads");
  row.run("o/r#4", "o/r#5", "released");
  db.exec(readFileSync(new URL("../db/migrations/219_overlap_ordering_off.sql", import.meta.url), "utf8"));
  assertEquals(
    db.prepare("SELECT pr_key, depends_on_key FROM pr_dependencies ORDER BY pr_key").all().map((r) => `${r.pr_key}->${r.depends_on_key}`),
    ["o/r#3->o/r#1"],
  );
  assertEquals(
    db.prepare("SELECT relation FROM pr_overlaps ORDER BY pr_key").all().map((r) => r.relation),
    ["informational", "informational", "released"],
  );
  // Both sides of a retired ordering are queued for a body refresh (#1496 review); the released pair is not.
  assertEquals(
    db.prepare("SELECT pr_key FROM overlap_body_refresh ORDER BY pr_key").all().map((r) => r.pr_key),
    ["o/r#1", "o/r#2"],
  );
});
