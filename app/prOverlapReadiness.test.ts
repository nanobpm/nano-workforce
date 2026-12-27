// Issue #1397: overlap ordering is SOFT — readiness decides which overlapping PR lands first, on every
// poll. Real SQLite (same harness shape as prOverlapProvenance.test.ts).
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { DataLayer } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { isMergeReady, overlapHold, overlapHoldReason, overlapStatusReason, readOverlapsByPr } from "./prOverlap.ts";
import { addOverlapDependency, releaseOverlapEdgesOnDepsTimeout, reevaluateOverlapOrdering, restoreDepsWaitAfterTimeout } from "./overlapOrdering.ts";
import { unionDependencies } from "./prSubmit.ts";

const noBodies = { fetchBody: async () => null, updateBody: async () => {} };
const noRefresh = { refreshBodies: async () => {} };
const noIo = { ...noRefresh, laneEdges: async () => [], liveLandable: async () => null, depMerged: async () => false };

function realDb(statuses: Record<string, string>) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE IF NOT EXISTS pr_dependencies (
    pr_key TEXT NOT NULL, depends_on_key TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (pr_key, depends_on_key))`);
  db.exec(readFileSync(fileURLToPath(new URL("../db/migrations/170_pr_overlaps.sql", import.meta.url)), "utf8"));
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT)`);
  db.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  for (const [k, s] of Object.entries(statuses)) db.prepare(`INSERT INTO pull_requests VALUES (?, ?)`).run(k, s);
  const q = {
    async exec(sql: string, params: unknown[] = []) {
      db.prepare(sql).run(...params.map((p) => (p ?? null) as SQLInputValue));
    },
    async query(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...params.map((p) => (p ?? null) as SQLInputValue));
    },
  };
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
  const edges = () =>
    (db.prepare(`SELECT pr_key, depends_on_key, source FROM pr_dependencies ORDER BY pr_key`).all() as {
      pr_key: string;
      depends_on_key: string;
      source: string | null;
    }[]).map((e) => `${e.pr_key}->${e.depends_on_key}${e.source === "overlap" ? "" : " (hard)"}`);
  const relation = (pr: string, other: string) =>
    (db.prepare(`SELECT relation FROM pr_overlaps WHERE pr_key = ? AND other_key = ?`).get(pr, other) as { relation: string } | undefined)
      ?.relation;
  return { data, db, edges, relation };
}

const rows = (follower: string, leader: string) => [
  { prKey: follower, other: leader, relation: "waits-on" as const, files: ["a.ts"] },
  { prKey: leader, other: follower, relation: "leads" as const, files: ["a.ts"] },
];

test("readiness predicate: merge-stage statuses are ready, converging/escalated/converged are not", () => {
  for (const s of ["waiting_deps", "waiting_lane", "waiting_merge", "queued", "merging"]) assertEquals(isMergeReady(s), true, s);
  for (const s of ["converging", "waiting_review", "escalated", "converged", "merged", "abandoned", null]) assertEquals(isMergeReady(s), false, String(s));
  assertEquals(overlapHold("waiting_deps", "queued"), "leader-ready");
  assertEquals(overlapHold("converging", "escalated"), "follower-not-ready");
  assertEquals(overlapHold("waiting_deps", "converging"), "swap");
  assertEquals(overlapHoldReason("leader-ready"), "leader ready");
  assertEquals(overlapHoldReason("follower-not-ready"), "follower not ready");
});

test("a green follower behind a red (not ready) leader is released: the edge swaps so the follower lands first", async () => {
  const { data, db, edges, relation } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  const changed = await reevaluateOverlapOrdering(data, "", noIo);
  assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "swapped" }]);
  assertEquals(edges(), ["o/r#1->o/r#2"]);
  assertEquals(relation("o/r#2", "o/r#1"), "leads");
  assertEquals(relation("o/r#1", "o/r#2"), "waits-on");
  // Stable: the new order holds (the new leader is ready) — no ping-pong on the next poll.
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  db.close();
});

test("a READY leader keeps holding its follower (the overlap order is honoured)", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "queued", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  assertEquals(edges(), ["o/r#2->o/r#1"]);
  db.close();
});

test("a not-ready follower stays behind a not-ready leader (nothing to land yet)", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "escalated", "o/r#2": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  assertEquals(edges(), ["o/r#2->o/r#1"]);
  db.close();
});

test("a declared (hard) dependency is never swapped, even behind a not-ready prerequisite", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps" });
  await unionDependencies(data, "o/r#2", ["o/r#1"], "", noBodies);
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  assertEquals(edges(), ["o/r#2->o/r#1 (hard)"]);
  db.close();
});

test("a swap that would close a cycle drops the overlap edge instead", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps", "o/r#3": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#2", ["o/r#3"], "", noBodies);
  await unionDependencies(data, "o/r#3", ["o/r#1"], "", noBodies);
  // Reversing to #1 -> #2 would close #1 -> #2 -> #3 -> #1: drop it instead.
  const changed = await reevaluateOverlapOrdering(data, "", noIo);
  assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "dropped" }]);
  assertEquals(edges(), ["o/r#2->o/r#3 (hard)", "o/r#3->o/r#1 (hard)"]);
  db.close();
});

test("a resubmitted leader does not re-create an edge that blocks a ready follower", async () => {
  // #1 led #2; the operator (or a swap) left #2 ready at waiting_deps. #1 resubmits (converging) and
  // its overlap pass re-derives the pair: the ready #2 must lead — the stale #2 -> #1 edge is replaced,
  // never flipped back by it.
  const { data, db, edges, relation } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  const added = await addOverlapDependency(data, "o/r#1", "o/r#2", [], rows("o/r#1", "o/r#2"));
  assertEquals(added, true);
  assertEquals(edges(), ["o/r#1->o/r#2"]);
  assertEquals(relation("o/r#2", "o/r#1"), "leads");
  db.close();
});

test("the dependency-wait timeout never fires an escalation for an overlap-only edge", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "queued", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  const verdict = await releaseOverlapEdgesOnDepsTimeout(data, "o/r#2", "", { isMerged: async () => false, ...noRefresh });
  assertEquals(verdict, "rewait");
  assertEquals(edges(), []);
  db.close();
});

test("the dependency-wait timeout still escalates a pending HARD dependency (overlap edges are released)", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "queued", "o/r#2": "waiting_deps", "o/r#3": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#2", ["o/r#3"], "", noBodies);
  const verdict = await releaseOverlapEdgesOnDepsTimeout(data, "o/r#2", "", { isMerged: async () => false, ...noRefresh });
  assertEquals(verdict, "escalate");
  assertEquals(edges(), ["o/r#2->o/r#3 (hard)"]);
  db.close();
});

test("live gate: a waiting_merge/merging leader that GitHub says cannot land (pending checks, draft hold, fix-ci/rebase) releases a ready follower", async () => {
  for (const leaderStatus of ["waiting_merge", "merging"]) {
    const { data, db, edges } = realDb({ "o/r#1": leaderStatus, "o/r#2": "waiting_deps" });
    await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
    const changed = await reevaluateOverlapOrdering(data, "", { ...noIo, liveLandable: async (k) => (k === "o/r#1" ? false : null) });
    assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "swapped" }], leaderStatus);
    assertEquals(edges(), ["o/r#1->o/r#2"]);
    db.close();
  }
});

test("live gate: an unknown or landable waiting_merge leader keeps holding; an unconfirmed waiting_merge follower never swaps", async () => {
  for (const live of [null, true]) {
    const { data, db } = realDb({ "o/r#1": "waiting_merge", "o/r#2": "waiting_deps" });
    await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
    assertEquals(await reevaluateOverlapOrdering(data, "", { ...noIo, liveLandable: async () => live }), [], String(live));
    db.close();
  }
  for (const live of [null, false]) {
    const { data, db } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_merge" });
    await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
    assertEquals(await reevaluateOverlapOrdering(data, "", { ...noIo, liveLandable: async () => live }), [], String(live));
    db.close();
  }
  assertEquals(overlapHold("waiting_deps", "waiting_merge", { leader: false }), "swap");
  assertEquals(overlapHold("waiting_merge", "converging", { follower: true }), "swap");
});

test("a reversal that would close a cycle through a MERGE-LANE wait drops the overlap edge", async () => {
  // C -> B (overlap), C -> A (hard), A -> B (lane): reversing to B -> C would close B -> C -> A -> B.
  const { data, db, edges } = realDb({ "o/r#1": "converging", "o/r#2": "converging", "o/r#3": "waiting_deps" });
  await addOverlapDependency(data, "o/r#3", "o/r#2", [], rows("o/r#3", "o/r#2"));
  await unionDependencies(data, "o/r#3", ["o/r#1"], "", noBodies);
  const lane = [{ pr_key: "o/r#1", depends_on_key: "o/r#2" }];
  const changed = await reevaluateOverlapOrdering(data, "", { ...noIo, laneEdges: async () => lane });
  assertEquals(changed, [{ pr_key: "o/r#3", depends_on_key: "o/r#2", action: "dropped" }]);
  assertEquals(edges(), ["o/r#3->o/r#1 (hard)"]);
  db.close();
});

test("the dependency-wait timeout classifies under the dependency lock: a hard edge adopted concurrently escalates", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "queued", "o/r#2": "waiting_deps", "o/r#3": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#2", ["o/r#3"], "", noBodies);
  // A concurrent Depends-on adoption upgrades the overlap edge to hard while a merged-check is in flight.
  const verdict = await releaseOverlapEdgesOnDepsTimeout(data, "o/r#2", "", {
    isMerged: async () => {
      db.exec(`UPDATE pr_dependencies SET source = NULL WHERE pr_key = 'o/r#2' AND depends_on_key = 'o/r#1'`);
      return true;
    },
    ...noRefresh,
  });
  assertEquals(verdict, "escalate");
  assertEquals(edges(), ["o/r#2->o/r#1 (hard)", "o/r#2->o/r#3 (hard)"]);
  db.close();
});

test("the dependency-wait timeout survives an unreadable merged state: overlap edges release, the hard edge counts as pending", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "queued", "o/r#2": "waiting_deps", "o/r#3": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#2", ["o/r#3"], "", noBodies);
  const failing = async (): Promise<boolean> => {
    throw new Error("GitHub 502");
  };
  assertEquals(await releaseOverlapEdgesOnDepsTimeout(data, "o/r#2", "", { isMerged: failing, ...noRefresh }), "escalate");
  assertEquals(edges(), ["o/r#2->o/r#3 (hard)"]);
  db.close();
  // Overlap-only wait with a failing read: released and re-waits, never throws.
  const b = realDb({ "o/r#1": "queued", "o/r#2": "waiting_deps" });
  await addOverlapDependency(b.data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  assertEquals(await releaseOverlapEdgesOnDepsTimeout(b.data, "o/r#2", "", { isMerged: failing, ...noRefresh }), "rewait");
  assertEquals(b.edges(), []);
  b.db.close();
});

test("live readiness is memoised per pass: a leader shared by many followers is read once", async () => {
  const { data, db } = realDb({ "o/r#1": "waiting_merge", "o/r#2": "waiting_deps", "o/r#3": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await addOverlapDependency(data, "o/r#3", "o/r#1", [], rows("o/r#3", "o/r#1"));
  const calls: string[] = [];
  await reevaluateOverlapOrdering(data, "", { ...noIo, liveLandable: async (k) => (calls.push(k), true) });
  assertEquals(calls.filter((k) => k === "o/r#1"), ["o/r#1"]);
  db.close();
});

test("never reverses toward a follower whose readiness probe FAILED (failed is not ready)", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  const changed = await reevaluateOverlapOrdering(data, "", { ...noIo, liveLandable: async (k) => (k === "o/r#2" ? false : null) });
  assertEquals(changed, []);
  assertEquals(edges(), ["o/r#2->o/r#1"]);
  db.close();
});

test("an edge on an already-MERGED leader is dropped, never reversed toward it", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "merged", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  const changed = await reevaluateOverlapOrdering(data, "", noIo);
  assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "dropped" }]);
  assertEquals(edges(), []);
  db.close();
});

test("the repo-wide lane lookup runs once per evaluation pass, not once per pair", async () => {
  const { data, db } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps", "o/r#3": "escalated", "o/r#4": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await addOverlapDependency(data, "o/r#4", "o/r#3", [], rows("o/r#4", "o/r#3"));
  let laneCalls = 0;
  const changed = await reevaluateOverlapOrdering(data, "", { ...noIo, laneEdges: async () => (laneCalls++, []) });
  assertEquals(changed.length, 2);
  assertEquals(laneCalls, 1);
  db.close();
});

test("/status reason never overstates: an ambiguous leader reads unknown, a hard edge never promises a swap", async () => {
  assertEquals(overlapStatusReason("waiting_deps", "waiting_merge"), "leader readiness unknown (decided live by the poller)");
  assertEquals(overlapStatusReason("waiting_deps", "queued"), "leader ready");
  assertEquals(overlapStatusReason("waiting_deps", "converging"), overlapHoldReason("swap"));
  assertEquals(overlapStatusReason("waiting_deps", "converging", true), "hard dependency (declared; never swapped)");
  const { data, db } = realDb({ "o/r#1": "converging", "o/r#2": "waiting_deps" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  assertEquals((await readOverlapsByPr(data)).get("o/r#2")?.[0].hard, undefined);
  await unionDependencies(data, "o/r#2", ["o/r#1"], "", noBodies);
  assertEquals((await readOverlapsByPr(data)).get("o/r#2")?.[0].hard, true);
  db.close();
});

test("a deps-timeout rewait restores waiting_deps after a stale deps-cleared publication (owner-fenced)", async () => {
  // PR #1400 review: a poller flipped the row to `merging` and published `deps-cleared` while the
  // token sat in `deps-timeout-recheck` (dropped). The rewait must restore the pollable state — but
  // only for the owning instance and only from `merging`.
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE pull_requests (pr_key TEXT PRIMARY KEY, status TEXT, process_key TEXT, updated_at TEXT)`);
  db.prepare(`INSERT INTO pull_requests VALUES ('o/r#1','merging','42',NULL),('o/r#2','merging','7',NULL),('o/r#3','merged','42',NULL)`).run();
  const data = {
    open: () => ({
      async exec(sql: string, params: unknown[] = []) {
        return { changed: Number(db.prepare(sql).run(...params.map((p) => (p ?? null) as SQLInputValue)).changes) };
      },
    }),
  } as unknown as DataLayer;
  assertEquals(await restoreDepsWaitAfterTimeout(data, "o/r#1", "42"), true);
  assertEquals(await restoreDepsWaitAfterTimeout(data, "o/r#2", "42"), false); // foreign owner
  assertEquals(await restoreDepsWaitAfterTimeout(data, "o/r#3", "42"), false); // terminal untouched
  assertEquals(await restoreDepsWaitAfterTimeout(data, "o/r#1", ""), false);
  const st = db.prepare(`SELECT pr_key, status FROM pull_requests ORDER BY pr_key`).all().map((r) => `${r.pr_key}:${r.status}`);
  assertEquals(st, ["o/r#1:waiting_deps", "o/r#2:merging", "o/r#3:merged"]);
  db.close();
});

// Issue #1416: a PARKED leader (waiting_deps, held on another pending prerequisite) has no readiness
// signal of its own — it reads merge-ready by status yet cannot land. It must yield to a ready follower.
test("a parked leader (waiting_deps on another pending prerequisite) yields to a ready follower", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_deps", "o/r#9": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  const changed = await reevaluateOverlapOrdering(data, "", noIo);
  assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "swapped" }]);
  assertEquals(edges(), ["o/r#1->o/r#2", "o/r#1->o/r#9 (hard)"]);
  // Stable: the new leader is not parked, so the order holds on the next pass.
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  db.close();
});

test("a waiting_deps leader whose other prerequisites have merged is ready (not parked) and keeps its follower", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_deps", "o/r#9": "merged" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  assertEquals(edges(), ["o/r#1->o/r#9 (hard)", "o/r#2->o/r#1"]);
  db.close();
});

test("two parked PRs never ping-pong: a parked follower does not take the lead from a parked leader", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_deps", "o/r#8": "converging", "o/r#9": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  await unionDependencies(data, "o/r#2", ["o/r#8"], "", noBodies);
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  assertEquals(edges(), ["o/r#1->o/r#9 (hard)", "o/r#2->o/r#1", "o/r#2->o/r#8 (hard)"]);
  db.close();
});

test("fan-in: a follower held only by several PARKED overlap leaders takes the lead on each (PR #1513 review)", async () => {
  const { data, db, edges } = realDb({
    "o/r#1": "waiting_deps",
    "o/r#2": "waiting_deps",
    "o/r#3": "waiting_deps",
    "o/r#8": "converging",
    "o/r#9": "converging",
  });
  await addOverlapDependency(data, "o/r#3", "o/r#1", [], rows("o/r#3", "o/r#1"));
  await addOverlapDependency(data, "o/r#3", "o/r#2", [], rows("o/r#3", "o/r#2"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  await unionDependencies(data, "o/r#2", ["o/r#8"], "", noBodies);
  const changed = await reevaluateOverlapOrdering(data, "", noIo);
  assertEquals(changed.map((c) => `${c.pr_key}->${c.depends_on_key}:${c.action}`).sort(), ["o/r#3->o/r#1:swapped", "o/r#3->o/r#2:swapped"]);
  assertEquals(edges(), ["o/r#1->o/r#3", "o/r#1->o/r#9 (hard)", "o/r#2->o/r#3", "o/r#2->o/r#8 (hard)"]);
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  db.close();
});

test("fan-in: a follower with its own pending HARD prerequisite stays behind its parked overlap leaders", async () => {
  const { data, db, edges } = realDb({
    "o/r#1": "waiting_deps",
    "o/r#2": "waiting_deps",
    "o/r#3": "waiting_deps",
    "o/r#7": "converging",
    "o/r#8": "converging",
    "o/r#9": "converging",
  });
  await addOverlapDependency(data, "o/r#3", "o/r#1", [], rows("o/r#3", "o/r#1"));
  await addOverlapDependency(data, "o/r#3", "o/r#2", [], rows("o/r#3", "o/r#2"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  await unionDependencies(data, "o/r#2", ["o/r#8"], "", noBodies);
  await unionDependencies(data, "o/r#3", ["o/r#7"], "", noBodies);
  assertEquals(await reevaluateOverlapOrdering(data, "", noIo), []);
  assertEquals(edges(), ["o/r#1->o/r#9 (hard)", "o/r#2->o/r#8 (hard)", "o/r#3->o/r#1", "o/r#3->o/r#2", "o/r#3->o/r#7 (hard)"]);
  db.close();
});

test("an untracked prerequisite already merged on GitHub does not park a follower (read once per pass)", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_deps", "o/r#9": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  await unionDependencies(data, "o/r#2", ["o/r#7"], "", noBodies); // o/r#7 untracked
  const reads: string[] = [];
  const depMerged = async (k: string) => {
    reads.push(k);
    return k === "o/r#7";
  };
  const changed = await reevaluateOverlapOrdering(data, "", { ...noIo, depMerged });
  assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "swapped" }]);
  assertEquals(edges(), ["o/r#1->o/r#2", "o/r#1->o/r#9 (hard)", "o/r#2->o/r#7 (hard)"]);
  assertEquals(reads.length, new Set(reads).size); // each key read at most once per pass
  db.close();
});

test("an untracked prerequisite whose GitHub read fails stays pending (fail closed)", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_deps", "o/r#9": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  await unionDependencies(data, "o/r#2", ["o/r#7"], "", noBodies);
  const depMerged = async () => {
    throw new Error("boom");
  };
  assertEquals(await reevaluateOverlapOrdering(data, "", { ...noIo, depMerged }), []);
  assertEquals(edges(), ["o/r#1->o/r#9 (hard)", "o/r#2->o/r#1", "o/r#2->o/r#7 (hard)"]);
  db.close();
});

test("a tracked prerequisite merged manually (row still converged) does not park a follower", async () => {
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_deps", "o/r#7": "converged", "o/r#9": "converging" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  await unionDependencies(data, "o/r#2", ["o/r#7"], "", noBodies); // o/r#7 tracked, merged out-of-band
  const depMerged = async (k: string) => k === "o/r#7";
  const changed = await reevaluateOverlapOrdering(data, "", { ...noIo, depMerged });
  assertEquals(changed, [{ pr_key: "o/r#2", depends_on_key: "o/r#1", action: "swapped" }]);
  assertEquals(edges(), ["o/r#1->o/r#2", "o/r#1->o/r#9 (hard)", "o/r#2->o/r#7 (hard)"]);
  db.close();
});

test("overlapHold: parked flags make a side not ready", () => {
  assertEquals(overlapHold("waiting_deps", "waiting_deps"), "leader-ready");
  assertEquals(overlapHold("waiting_deps", "waiting_deps", { leaderParked: true }), "swap");
  assertEquals(overlapHold("waiting_deps", "waiting_deps", { leaderParked: true, followerParked: true }), "follower-not-ready");
});

test("a follower that cannot take the lead never triggers prerequisite merge reads (status gate first)", async () => {
  // F waiting_review is not merge-ready: no swap is possible whatever the leader's parked state, so
  // the leader's unmerged prerequisite must not be probed (PR #1513 review — no wasted GitHub reads).
  const { data, db, edges } = realDb({ "o/r#1": "waiting_deps", "o/r#2": "waiting_review", "o/r#9": "converged" });
  await addOverlapDependency(data, "o/r#2", "o/r#1", [], rows("o/r#2", "o/r#1"));
  await unionDependencies(data, "o/r#1", ["o/r#9"], "", noBodies);
  const reads: string[] = [];
  const depMerged = async (k: string) => {
    reads.push(k);
    return false;
  };
  assertEquals(await reevaluateOverlapOrdering(data, "", { ...noIo, depMerged }), []);
  assertEquals(reads, []);
  assertEquals(edges(), ["o/r#1->o/r#9 (hard)", "o/r#2->o/r#1"]);
  db.close();
});
