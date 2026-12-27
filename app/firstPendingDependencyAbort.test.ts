// Issue #1246 review: the merge worker races `firstPendingDependency` against a deadline and releases
// the dependency lock when it fires — but the check keeps running. Its moot-edge retirement (a DELETE)
// must never run after that point: a concurrent enrollment may have recreated the edge meanwhile, and
// deleting it would let a PR land without its prerequisite. The check is cancellation-aware.
import { test } from "node:test";
import { readdirSync } from "node:fs";
import { assertEquals } from "#test-assert";
import { memDataFor } from "../test/worldDb.ts";
import { firstPendingDependency } from "./overlapOrdering.ts";

const MIGRATIONS = readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();

async function seedMootEdge() {
  const { data, db } = memDataFor(MIGRATIONS);
  // B overlaps (waits on) A; A is untracked (a stopped leader) with no queue entry → the edge is moot.
  db.prepare(`INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, 'overlap')`).run("o/r#2", "o/r#1", "2026-12-01T00:00:00Z");
  db.prepare(`INSERT INTO "pr_overlaps" ("pr_key", "other_key", "relation", "files", "created_at") VALUES (?, ?, 'waits-on', '[]', ?)`).run("o/r#2", "o/r#1", "2026-12-01T00:00:00Z");
  return { data, db };
}

function withGithubOff<T>(run: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  delete process.env["GITHUB_TOKEN"];
  return run().finally(() => {
    if (prevMode !== undefined) process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    else delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    if (prevTok !== undefined) process.env["GITHUB_TOKEN"] = prevTok;
  });
}

const edges = (db: ReturnType<typeof memDataFor>["db"]) => db.prepare(`SELECT COUNT(*) AS n FROM "pr_dependencies"`).get()?.n;

test("#1246 firstPendingDependency: a cancelled check never retires an edge (fails closed instead)", async () => {
  const { data, db } = await seedMootEdge();
  const ctl = new AbortController();
  ctl.abort();
  const pending = await withGithubOff(() => firstPendingDependency(data, "o/r#2", "", { signal: ctl.signal }));
  assertEquals(pending, "o/r#1", "a cancelled check reports the dependency pending, never waived");
  assertEquals(edges(db), 1, "the edge is NOT deleted outside the lock");
});

test("#1246 firstPendingDependency: an uncancelled check still retires a moot overlap edge", async () => {
  const { data, db } = await seedMootEdge();
  const pending = await withGithubOff(() => firstPendingDependency(data, "o/r#2", ""));
  assertEquals(pending, null);
  assertEquals(edges(db), 0);
});

test("#1246 review: once cancelled, the readers behind firstPendingDependency start no further probe", async () => {
  const { isOverlapEdgeMoot } = await import("./prOverlap.ts");
  const { queuedFollowerBarrier } = await import("./overlapOrdering.ts");
  const { data, db } = await seedMootEdge();
  const ctl = new AbortController();
  ctl.abort();
  let probes = 0;
  const probe = async () => {
    probes++;
    return null;
  };
  const moot = await isOverlapEdgeMoot(data, { pr_key: "o/r#2", depends_on_key: "o/r#1", source: "overlap" }, "", {
    signal: ctl.signal,
    fetchLeader: async () => {
      probes++;
      return null;
    },
    queueOutstanding: async () => {
      probes++;
      return null;
    },
    fetchState: probe,
  });
  assertEquals(moot, false, "a cancelled moot check keeps the edge (fail closed)");
  // queuedFollowerBarrier over the same edge (o/r#2 depends on o/r#1): aborted → reports the follower, no probe.
  const barrier = await queuedFollowerBarrier(data, "o/r#1", "", { signal: ctl.signal, fetchState: probe });
  assertEquals(barrier, "o/r#2", "a cancelled barrier fails closed");
  assertEquals(probes, 0, "no reader probe starts after the signal aborted");
  assertEquals(edges(db), 1);
});
