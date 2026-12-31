// Issue #1134 / PR #1137 review: dependency PROVENANCE against real SQLite. An automatic overlap edge
// is `source = 'overlap'` (waivable); an explicit declaration is NULL and always wins — whether it
// existed first or is added later — so a closed/cancelled leader can never waive an explicit dep.
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { renderOverlapSection } from "./prOverlap.ts";
import { addOverlapDependency, isOverlapCandidatePeer, laneOrderedPeerKeys, NeedDependencyLocks, queuedFollowerBarrier, withDependencyLock, withOverlapLock, withRewriteLocks } from "./overlapOrdering.ts";
import { unionDependencies } from "./prSubmit.ts";

const noBodies = { fetchBody: async () => null, updateBody: async () => {} };

function realDeps() {
  const db = new DatabaseSync(":memory:");
  // The base table exactly as 004_merge.sql declares it, then migration 159 (adds `source`).
  db.exec(`CREATE TABLE IF NOT EXISTS pr_dependencies (
    pr_key TEXT NOT NULL, depends_on_key TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (pr_key, depends_on_key))`);
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/170_pr_overlaps.sql", import.meta.url)), "utf8"));
  db.exec("CREATE TABLE overlap_projection_rev (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL, fp TEXT); INSERT INTO overlap_projection_rev VALUES (1, 1, NULL)");
  const q = {
    async exec(sql: string, params: unknown[] = []) {
      const r = db.prepare(sql).run(...params.map((p) => (p ?? null) as SQLInputValue));
      return { changed: Number(r.changes) };
    },
    async query(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...params.map((p) => (p ?? null) as SQLInputValue));
    },
  };
  db.exec(`CREATE TABLE pr_merge_verifications (pr_key TEXT PRIMARY KEY, verified_at TEXT NOT NULL)`);
  const data = {
    open: () => ({ ...q, tx: async (fn: (t: typeof q) => Promise<unknown>) => fn(q) }),
    table: (name: string) => ({
      all: () => q.query(`SELECT * FROM "${name}"`),
      find: (where: Record<string, unknown>) => {
        const cols = Object.keys(where);
        const sql = `SELECT * FROM "${name}"${cols.length ? ` WHERE ${cols.map((c) => `"${c}" = ?`).join(" AND ")}` : ""}`;
        return q.query(sql, Object.values(where));
      },
      get: async (key: string) => (await q.query(`SELECT * FROM "${name}" WHERE "pr_key" = ?`, [key]))[0],
    }),
  } as unknown as DataLayer;
  const source = (pr: string, dep: string) =>
    (db.prepare(`SELECT source FROM pr_dependencies WHERE pr_key = ? AND depends_on_key = ?`).get(pr, dep) as { source: string | null } | undefined)?.source;
  return { data, source, db };
}

test("provenance: an overlap edge is tagged 'overlap'", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#1");
  assertEquals(source("o/r#2", "o/r#1"), "overlap");
  db.close();
});

test("provenance: an explicit dep declared FIRST is never downgraded by an overlap edge", async () => {
  const { data, source, db } = realDeps();
  await unionDependencies(data, "o/r#2", ["o/r#1"], "", noBodies);
  await addOverlapDependency(data, "o/r#2", "o/r#1");
  assertEquals(source("o/r#2", "o/r#1"), null);
  db.close();
});

test("provenance: an explicit dep declared LATER clears the overlap source", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#1");
  await unionDependencies(data, "o/r#2", ["o/r#1"], "", noBodies);
  assertEquals(source("o/r#2", "o/r#1"), null);
  db.close();
});

test("explicit beats automatic: declaring A -> B retires the overlap edge B -> A and flips the recorded direction", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#1"); // enrollment derived B(#2) -> A(#1)
  db.exec(`INSERT INTO pr_overlaps VALUES ('o/r#2','o/r#1','waits-on','[]','t'), ('o/r#1','o/r#2','leads','[]','t')`);
  const bodies: Record<number, string> = {
    1: renderOverlapSection("a", [{ prKey: "o/r#1", other: "o/r#2", relation: "leads", files: [] }]),
    2: renderOverlapSection("b", [{ prKey: "o/r#2", other: "o/r#1", relation: "waits-on", files: [] }]),
  };
  const bodyIo = {
    fetchBody: async (_r: string, n: number | string) => bodies[Number(n)] ?? null,
    updateBody: async (_r: string, n: number | string, b: string) => {
      bodies[Number(n)] = b;
    },
  };
  await unionDependencies(data, "o/r#1", ["o/r#2"], "", bodyIo); // A then reports waiting-on-pr B
  assertEquals(source("o/r#2", "o/r#1"), undefined);
  assertEquals(source("o/r#1", "o/r#2"), null);
  const rel = (a: string, b: string) =>
    (db.prepare(`SELECT relation FROM pr_overlaps WHERE pr_key = ? AND other_key = ?`).get(a, b) as { relation: string }).relation;
  assertEquals(rel("o/r#1", "o/r#2"), "waits-on");
  assertEquals(rel("o/r#2", "o/r#1"), "leads");
  // Both PR bodies are re-rendered from committed state: no stale opposite order (#1134 review).
  assertEquals(bodies[1].includes("Waits on https://github.com/o/r/pull/2"), true);
  assertEquals(bodies[2].includes("Leads https://github.com/o/r/pull/1"), true);
  db.close();
});

test("explicit beats automatic: a TRANSITIVE overlap cycle is broken too; explicit edges are kept", async () => {
  const { data, source, db } = realDeps();
  await unionDependencies(data, "o/r#3", ["o/r#2"], "", noBodies); // explicit C -> B
  await addOverlapDependency(data, "o/r#2", "o/r#1"); // overlap B -> A
  await unionDependencies(data, "o/r#1", ["o/r#3"], "", noBodies); // explicit A -> C closes A -> C -> B -> A
  assertEquals(source("o/r#2", "o/r#1"), undefined);
  assertEquals(source("o/r#3", "o/r#2"), null);
  db.close();
});

test("provenance: an overlap edge never makes a PR wait on itself", async () => {
  const { data, source, db } = realDeps();
  await addOverlapDependency(data, "o/r#2", "o/r#2");
  assertEquals(source("o/r#2", "o/r#2"), undefined);
  db.close();
});

test("concurrent enrollments in one repo run their overlap passes strictly one after another", async () => {
  const events: string[] = [];
  const pass = (id: string) => async () => {
    events.push(`${id}:start`);
    await new Promise((r) => setTimeout(r, 5));
    events.push(`${id}:end`);
  };
  await Promise.all([withOverlapLock("o/r", pass("a")), withOverlapLock("o/r", pass("b")), withOverlapLock("o/other", pass("c"))]);
  const r = events.filter((e) => !e.startsWith("c"));
  assertEquals(r, ["a:start", "a:end", "b:start", "b:end"]);
});

test("a dependency rewrite that adds an edge to ANOTHER PR holds that PR's dependency lock (#1134 review)", async () => {
  const events: string[] = [];
  let attempts = 0;
  let landing: Promise<void> | undefined;
  await withRewriteLocks("o/r#1", async (held) => {
    attempts++;
    if (!held.has("o/r#2")) throw new NeedDependencyLocks(["o/r#2"]);
    // B's land-time dependency check must wait until this rewrite commits.
    landing = withDependencyLock("o/r#2", async () => {
      events.push("b-land-check");
    });
    await new Promise((r) => setTimeout(r, 5));
    events.push("rewrite-commit");
  });
  await landing;
  assertEquals(attempts, 2);
  assertEquals(events, ["rewrite-commit", "b-land-check"]);
});

test("PR #1137 review: reversing B -> A while A is QUEUED keeps B behind a landing barrier until A's dequeue is confirmed", async () => {
  const { data, db } = realDeps();
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT)`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  db.exec(`INSERT INTO pull_requests VALUES ('o/r#1','queued'), ('o/r#2','waiting_deps')`);
  db.exec(`CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT, outcome TEXT, method TEXT, detail TEXT, at TEXT)`);
  await addOverlapDependency(data, "o/r#2", "o/r#1"); // automatic B(#2) -> A(#1); A enqueued
  await unionDependencies(data, "o/r#1", ["o/r#2"], "", noBodies); // declared A -> B reverses it
  // The dequeue of A is still pending (A remains `queued`): B must not be released.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2"), "o/r#1");
  // Withdrawal confirmed: A leaves `queued` (flipped to `merging`) — the barrier lifts.
  db.exec(`UPDATE pull_requests SET status = 'merging' WHERE pr_key = 'o/r#1'`);
  assertEquals(await queuedFollowerBarrier(data, "o/r#2"), null);
  db.close();
});

test("PR #1137 review: an ESCALATED follower with an unwithdrawn queue entry keeps its leader behind the barrier", async () => {
  const { data, db } = realDeps();
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT)`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  db.exec(`INSERT INTO pull_requests VALUES ('o/r#1','escalated'), ('o/r#2','waiting_deps')`);
  db.exec(`CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT, outcome TEXT, method TEXT, detail TEXT, at TEXT)`);
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','queued','queue','','t1')`);
  await unionDependencies(data, "o/r#1", ["o/r#2"], "", noBodies); // A(#1) waits on B(#2)
  const open = async () => ({ merged: false, state: "open" }) as any;
  const closed = async () => ({ merged: false, state: "closed" }) as any;
  const noComments = async () => [];
  const io = (fetchState: any) => ({ fetchState, readComments: noComments });
  // Escalated after a refused dequeue: still externally queued — B must not land.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(open)), "o/r#1");
  // Unknown liveness (no transport) fails closed.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => null)), "o/r#1");
  // Authoritatively absent from the native merge queue (a human dequeued it) → released.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => ({ merged: false, state: "open", mergeQueueEntry: false }) as any)), null);
  // GitHub reports A closed → its queue entry is gone.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(closed)), null);
  // Confirmed withdrawal (a `dequeued` ledger row) lifts it without asking GitHub.
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','dequeued','queue','','t2')`);
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(open)), null);
  // A re-enqueue re-asserts it.
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','queued','queue','','t3')`);
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(open)), "o/r#1");
  db.close();
});

test("PR #1137 review: an ESCALATED Mergify follower is released once Mergify reports it LEFT the queue", async () => {
  const { data, db } = realDeps();
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT)`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  db.exec(`INSERT INTO pull_requests VALUES ('o/r#1','escalated'), ('o/r#2','waiting_deps')`);
  db.exec(`CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT, outcome TEXT, method TEXT, detail TEXT, at TEXT)`);
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','queued','mergify-queue','','t1')`);
  await unionDependencies(data, "o/r#1", ["o/r#2"], "", noBodies);
  // Mergify repo: no native queue, so `mergeQueueEntry` is null (never `false`).
  const fetchState = async () => ({ merged: false, state: "open", mergeQueueEntry: null }) as any;
  const bot = (body: string, at: string) => ({ id: Date.parse(at), login: "mergify[bot]", body, createdAt: at }) as any;
  const queued = bot("### ✅ Queued", "2026-12-05T06:00:00Z");
  const left = bot("### 🛑 Queue command cancelled", "2026-12-05T07:00:00Z");
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", { fetchState, readComments: async () => [queued] }), "o/r#1");
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", { fetchState, readComments: async () => null }), "o/r#1");
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", { fetchState, readComments: async () => [queued, left] }), null);
  db.close();
});

test("PR #1137 review: a CANCELLED peer whose queue entry is still outstanding stays an overlap candidate for a new enrollment", async () => {
  const { data, db } = realDeps();
  db.exec(`CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT, outcome TEXT, method TEXT, detail TEXT, at TEXT)`);
  const cancelled = { pr_key: "o/r#1", status: "queued", derived_status: "abandoned" };
  // No ledger entry: a cancelled peer can never land — not a candidate.
  assertEquals(await isOverlapCandidatePeer(data, cancelled), false);
  // Enqueued, then cancelled without a confirmed withdrawal: it may still land — a candidate.
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','queued','queue','','2026-12-15T00:00:00Z')`);
  assertEquals(await isOverlapCandidatePeer(data, cancelled), true);
  // Withdrawal confirmed: no longer a candidate.
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','dequeued','queue','','2026-12-15T00:01:00Z')`);
  assertEquals(await isOverlapCandidatePeer(data, cancelled), false);
  // Active and merged peers keep their existing treatment.
  assertEquals(await isOverlapCandidatePeer(data, { pr_key: "o/r#3", status: "converging", derived_status: "converging" }), true);
  assertEquals(await isOverlapCandidatePeer(data, { pr_key: "o/r#4", status: "merged", derived_status: "merged" }), false);
  db.close();
});

test("PR #1137 review: a CANCELLED queued follower releases its prerequisite once GitHub confirms the dequeue", async () => {
  const { data, db } = realDeps();
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT, cancelled INTEGER)`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, CASE WHEN cancelled THEN 'abandoned' ELSE status END AS derived_status FROM pull_requests`);
  db.exec(`INSERT INTO pull_requests VALUES ('o/r#1','queued',1), ('o/r#2','waiting_deps',0)`);
  db.exec(`CREATE TABLE merges (id INTEGER PRIMARY KEY AUTOINCREMENT, pr_key TEXT, outcome TEXT, method TEXT, detail TEXT, at TEXT)`);
  db.exec(`INSERT INTO merges (pr_key, outcome, method, detail, at) VALUES ('o/r#1','queued','queue','','2026-12-15T00:00:00Z')`);
  await unionDependencies(data, "o/r#1", ["o/r#2"], "", noBodies);
  const io = (fetchState: any) => ({ fetchState, readComments: async () => [] });
  // Still in the queue (or unknown): the barrier holds.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => ({ merged: false, state: "open" }))), "o/r#1");
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => null)), "o/r#1");
  // Operator dequeued it: authoritative absence releases it.
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => ({ merged: false, state: "open", mergeQueueEntry: false }))), null);
  // Without a ledger row (legacy) the same rule applies, unanchored.
  db.exec(`DELETE FROM merges`);
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => ({ merged: false, state: "open" }))), "o/r#1");
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => ({ merged: false, state: "closed" }))), null);
  // A LIVE queued follower is still blocked without asking GitHub.
  db.exec(`UPDATE pull_requests SET cancelled = 0 WHERE pr_key = 'o/r#1'`);
  assertEquals(await queuedFollowerBarrier(data, "o/r#2", "", io(async () => ({ merged: false, state: "closed" }))), "o/r#1");
  db.close();
});

test("PR #1137 review: only lane pairs the landing order actually ORDERS suppress an overlap edge", () => {
  const siblings = [
    { task_id: "a", pr_key: "o/r#1" },
    { task_id: "b", pr_key: "o/r#2" },
    { task_id: "c", pr_key: "o/r#3" },
    { task_id: "x", pr_key: "o/r#9" }, // not in the lane
  ];
  // #3 is cancelled: in the lane but excluded from the effective landing order.
  const decision = { laneTaskIds: ["a", "b", "c"], laneOrderPrKeys: ["o/r#1", "o/r#2"] };
  assertEquals(laneOrderedPeerKeys(decision, siblings, "o/r#1"), ["o/r#2"]);
  assertEquals(laneOrderedPeerKeys(decision, siblings, "o/r#3"), []);
  // A re-enrolling member rejoins the order, so its pairs stay suppressed consistently.
  const rejoining = (k: string) => k === "o/r#3";
  assertEquals(laneOrderedPeerKeys(decision, siblings, "o/r#1", rejoining), ["o/r#2", "o/r#3"]);
  assertEquals(laneOrderedPeerKeys(decision, siblings, "o/r#3", rejoining), ["o/r#1", "o/r#2"]);
});

test("PR #1137 review: adopting queued A with dependsOn [B] waits for B's held dependency lock (no barrier mid-land-check)", async () => {
  const { data, db } = realDeps();
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  // B's merge worker holds deps:B across its barrier check.
  const landing = withDependencyLock("o/r#2", async () => {
    events.push("b-check-start");
    await gate;
    events.push("b-check-end");
  });
  await new Promise((r) => setTimeout(r, 1));
  const adopt = unionDependencies(data, "o/r#1", ["o/r#2"], "", noBodies).then(() => events.push("edge-written"));
  const overlap = addOverlapDependency(data, "o/r#3", "o/r#2").then(() => events.push("overlap-written"));
  await new Promise((r) => setTimeout(r, 5));
  release();
  await Promise.all([landing, adopt, overlap]);
  assertEquals(events.slice(0, 2), ["b-check-start", "b-check-end"]);
  db.close();
});
