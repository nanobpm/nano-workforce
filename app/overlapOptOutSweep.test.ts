// Issue #1931: background cleanup for repos with overlap ordering OFF.
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";
import { DEFAULT_OVERLAP_POLICY } from "./overlapPolicy.ts";
import { resetOverlapOptOutSweep, sweepOptedOutOverlaps } from "./overlapOrdering.ts";

const MIGRATIONS = readdirSync(new URL("../db/migrations/", import.meta.url))
  .filter((f) => f.endsWith(".sql"))
  .sort();

function seed() {
  const { data, db } = memDataFor(MIGRATIONS);
  const pr = db.prepare("INSERT INTO pull_requests (pr_key, repo, number, status, url, title, created_at, updated_at) VALUES (?, 'o/r', ?, ?, 'https://example.com', 't', 't', 't')");
  pr.run("o/r#1", 1, "waiting_review");
  pr.run("o/r#2", 2, "waiting_deps");
  pr.run("o/r#3", 3, "waiting_deps");
  const dep = db.prepare("INSERT INTO pr_dependencies (pr_key, depends_on_key, source, created_at) VALUES (?, ?, ?, 't')");
  dep.run("o/r#2", "o/r#1", "overlap");
  dep.run("o/r#3", "o/r#1", null);
  const ov = db.prepare("INSERT INTO pr_overlaps (pr_key, other_key, relation, files, created_at) VALUES (?, ?, ?, '[]', 't')");
  ov.run("o/r#1", "o/r#3", "informational");
  ov.run("o/r#3", "o/r#1", "informational");
  return { data, db };
}
const edges = (db: ReturnType<typeof seed>["db"]) =>
  db
    .prepare("SELECT pr_key, depends_on_key FROM pr_dependencies ORDER BY pr_key")
    .all()
    .map((r) => `${r.pr_key}->${r.depends_on_key}`);

test("issue #1931: switching serialize off retires automatic edges, keeps explicit ones, clears informational rows, cleans bodies once", async () => {
  resetOverlapOptOutSweep();
  const { data, db } = seed();
  const stripped: string[] = [];
  const io = { policy: async () => DEFAULT_OVERLAP_POLICY, stripBody: async (k: string) => (stripped.push(k), true) };
  const out = await sweepOptedOutOverlaps(data, "", io);
  assertEquals(out.retired, ["o/r#2->o/r#1"]);
  assertEquals(edges(db), ["o/r#3->o/r#1"]);
  assertEquals(db.prepare("SELECT COUNT(*) AS n FROM pr_overlaps").get()?.n, 0);
  assertEquals(stripped.sort(), ["o/r#1", "o/r#2", "o/r#3"]);
  // Once per PR: a second pass edits no body.
  await sweepOptedOutOverlaps(data, "", io);
  assertEquals(stripped.length, 3);
});

test("issue #1931: an unreadable or opted-in policy leaves edges, rows and bodies unchanged", async () => {
  for (const policy of [async () => null, async () => ({ ...DEFAULT_OVERLAP_POLICY, serialize: true })]) {
    resetOverlapOptOutSweep();
    const { data, db } = seed();
    const stripped: string[] = [];
    await sweepOptedOutOverlaps(data, "", { policy, stripBody: async (k) => (stripped.push(k), true) });
    assertEquals(edges(db), ["o/r#2->o/r#1", "o/r#3->o/r#1"]);
    assertEquals(db.prepare("SELECT COUNT(*) AS n FROM pr_overlaps").get()?.n, 2);
    assertEquals(stripped, []);
  }
});

test("issue #1931: submit with serialize off reads only the policy, retires the PR's automatic edges, keeps explicit ones", async () => {
  const { data, db } = seed();
  const { detectOverlapsOnSubmit } = await import("./overlapOrdering.ts");
  const { parsePr } = await import("./prParse.ts");
  const parsed = parsePr("o/r#2");
  if (!parsed) throw new Error("parse");
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched++;
    throw new Error("no network in this test");
  };
  try {
    await detectOverlapsOnSubmit(data, parsed, "t", "", async () => DEFAULT_OVERLAP_POLICY);
  } finally {
    globalThis.fetch = realFetch;
  }
  assertEquals(fetched, 0);
  assertEquals(edges(db), ["o/r#3->o/r#1"]);
  // Unknown policy: nothing changes.
  const second = seed();
  await detectOverlapsOnSubmit(second.data, parsed, "t", "", async () => null);
  assertEquals(edges(second.db), ["o/r#2->o/r#1", "o/r#3->o/r#1"]);
});

test("issue #1931: with serialize on, overlap detection (edge commit) runs before the engine instance is created", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./prSubmit.ts", import.meta.url), "utf8");
  const detect = src.indexOf('timeStep("overlap-detection"');
  const create = src.indexOf("createInstance(", detect);
  assertEquals(detect > 0 && create > detect, true);
});
