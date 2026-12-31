// Migration guard for 315_drop_agentic_transcript.sql (#2087): it permanently deletes the retired
// transcript store, so it must drop exactly those tables and their indexes and nothing else.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";

const NAME = "315_drop_agentic_transcript.sql";
const files = readMigrationSetFromDisk();
const before = files.filter((f) => f.name < NAME);
const drop = files.filter((f) => f.name === NAME);

function schema(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
    .all()
    .map((r) => `${r.type} ${r.name} ${r.sql}`);
}

test("315 drops both transcript tables while they hold rows, and changes nothing else", () => {
  const db = new DatabaseSync(":memory:");
  applyMigrationSet(db, before);
  db.exec(`
    INSERT INTO agentic_transcript_stream (stream, lifecycle, status, created_at, completed_at, first_offset, next_offset)
      VALUES ('s1', 'ephemeral', 'completed', 't0', 't1', 0, 2), ('s2', 'long-lived', 'open', 't0', NULL, 0, 1);
    INSERT INTO agentic_transcript_chunk (stream, chunk_offset, chunk, appended_at)
      VALUES ('s1', 0, 'a', 't0'), ('s1', 1, 'b', 't0'), ('s2', 0, 'c', 't0');
  `);
  const old = schema(db);

  assertEquals(applyMigrationSet(db, [...before, ...drop]), [NAME]);

  const now = new Set(schema(db));
  const kept = new Set(old);
  assertEquals(
    old.filter((o) => !now.has(o)).map((o) => o.split(" ").slice(0, 2).join(" ")),
    [
      "index idx_agentic_transcript_stream_retention",
      "index sqlite_autoindex_agentic_transcript_chunk_1",
      "index sqlite_autoindex_agentic_transcript_stream_1",
      "table agentic_transcript_chunk",
      "table agentic_transcript_stream",
    ],
  );
  assertEquals([...now].filter((o) => !kept.has(o)), []);
  // Nothing left in the schema (a view, a trigger) may still name a dropped table.
  assertEquals([...now].filter((o) => o.includes("agentic_transcript")), []);
  db.close();
});

test("315 is a no-op on a database without the transcript tables", () => {
  const db = new DatabaseSync(":memory:");
  assertEquals(applyMigrationSet(db, drop), [NAME]);
  db.close();
});
