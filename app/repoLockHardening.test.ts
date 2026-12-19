// Repo-lock hardening follow-ups from PR 1331 (issue #1366): each test pins one failure class.
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { freshData } from "../test/reconcileDb.ts";
import {
  acquireRepoLock,
  implicitHolders,
  implicitHoldersFrom,
  rebindRepoLocks,
  releaseRepoLock,
  restoreLockRows,
  snapshotLockRowsIn,
  snapshotTrackedRuns,
  withRepoLock,
} from "./repoLockStore.ts";
import { featureRunLiveness, queuedPrKeys } from "./runLockLiveness.ts";
import { serialTx } from "./serialTx.ts";

const REPO = "o/r";

function world() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const published: string[] = [];
  const engine = { publishMessage: async (m: { name: string; correlationKey?: string }) => void published.push(String(m.correlationKey)) };
  return { data, raw, engine, published };
}
function feature(raw: DatabaseSync, key: string, status: string, processKey: string, prKey: string | null = null) {
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
       VALUES (?, ?, 1, 'u', 'main', ?, ?, ?, 't', 't')`,
    )
    .run(key, REPO, status, processKey, prKey);
}
function pr(raw: DatabaseSync, key: string, status: string, processKey: string | null = null) {
  raw
    .prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, ?, 1, 'u', ?, ?, 't', 't')`)
    .run(key, REPO, status, processKey);
}
const lockRows = (raw: DatabaseSync) =>
  raw.prepare(`SELECT run_key, mode, state, process_key FROM repo_locks ORDER BY run_key`).all().map((r) => ({ ...r }));

test("#1366 item 9: lock-granted is published only after the repo mutex is released", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "p2" });
  let mutexFreeAtPublish: boolean | null = null;
  const probe = {
    publishMessage: async () => {
      // A probe admission that must NOT be blocked: if the publisher still held the mutex it would queue.
      let ran = false;
      const p = withRepoLock(REPO, async () => {
        ran = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      mutexFreeAtPublish = ran;
      await p;
    },
  };
  await releaseRepoLock(data, probe, { repo: REPO, runKey: "o/r#1", processKey: "p1" });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(mutexFreeAtPublish, true);
});

test("#1366 items 8/10: a snapshot overtaken by another critical section is re-scanned under the mutex", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#2", "running", "p2");
  const snap = await snapshotTrackedRuns(data, REPO);
  assertEquals(snap.tracked.prs.length, 0);
  // An admission turns a lockless PR active after the snapshot.
  await withRepoLock(REPO, async () => pr(raw, "o/r#9", "converging", "p9"));
  // The exclusive request must still see the legacy holder (fresh scan under the mutex).
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" })).granted, false);
});

test("#1366 item 1: an unresolved feature handoff (opened, engine not settled) is an implicit holder", async () => {
  const { data, raw } = world();
  feature(raw, "o/r#5", "opened", "p5");
  assertEquals(await implicitHolders(data, REPO), ["o/r#5"]);
  raw.exec(`UPDATE feature_runs SET engine_completed_at = 't' WHERE feature_key = 'o/r#5'`);
  assertEquals(await implicitHolders(data, REPO), []);
});

test("#1366 item 1/7: a cancelled PR still in the landing queue is in flight; a dequeue settles it", async () => {
  const { data, raw } = world();
  pr(raw, "o/r#7", "cancelled");
  raw.prepare(`INSERT INTO merges (pr_key, outcome, at) VALUES ('o/r#7', 'queued', '2026-01-01T00:00:00Z')`).run();
  assertEquals([...(await queuedPrKeys(data, ["o/r#7"]))], ["o/r#7"]);
  assertEquals(await implicitHolders(data, REPO), ["o/r#7"]);
  raw.prepare(`INSERT INTO merges (pr_key, outcome, at) VALUES ('o/r#7', 'merged', '2026-01-01T00:01:00Z')`).run();
  assertEquals(await implicitHolders(data, REPO), []);
});

test("#1366 item 3: a feature, its PR and their process keys are one identity", () => {
  const tracked = {
    features: [{ feature_key: "o/r#1", pr_key: "o/r#50", process_key: "fp" }],
    prs: [{ pr_key: "o/r#50", process_key: "pp" }],
    prOwners: [{ feature_key: "o/r#1", pr_key: "o/r#50", feature_process_key: "fp", pr_process_key: "pp" }],
  };
  // A live hold keyed by the PR's PROCESS key (a rebind alias) covers the whole identity.
  const rows = [{ repo: REPO, run_key: "pp", mode: "exclusive", state: "held", requested_at: "t", granted_at: "t", process_key: "pp" }];
  assertEquals(implicitHoldersFrom(rows, tracked), []);
  // Lockless: one holder for the identity, not two.
  assertEquals(implicitHoldersFrom([], tracked), ["o/r#50"]);
});

test("#1366 item 11: a cross-repo child PR never keeps the parent's liveness (decided per repo)", () => {
  const ended = { derived_status: "opened", pr_key: "x/y#3", engine_completed_at: "t" };
  // The caller passes the PR only when it is in the repo being decided; cross-repo → own liveness.
  assertEquals(featureRunLiveness(ended, undefined), "ended");
  assertEquals(featureRunLiveness(ended, { derived_status: "converging" }), "live");
});

test("#1366 item 6: rollback restores each lock under its ORIGINAL identity", async () => {
  const { data, raw } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES
    ('o/r', 'o/r#4', 'exclusive', 'held', 't', 't', 'old'),
    ('o/r', 'old', 'shared', 'queued', 't', NULL, 'old')`);
  const before = lockRows(raw);
  let snap: Awaited<ReturnType<typeof snapshotLockRowsIn>> = { keys: [], rows: [] };
  await serialTx(data.open(), async (q) => {
    snap = await snapshotLockRowsIn(q, ["old", "o/r#4"]);
  });
  await rebindRepoLocks(data, "old", "o/r#4", "new");
  await restoreLockRows(data, snap);
  assertEquals(lockRows(raw), before);
});

test("#1366: a target-keyed exclusive and shared row on different repo spellings coalesce on rebind", async () => {
  const { data, raw } = world();
  raw.exec(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES
    ('O/R', 'o/r#4', 'exclusive', 'queued', 't', NULL, 'p'),
    ('o/r', 'o/r#4', 'shared', 'held', 't', 't', 'p')`);
  await rebindRepoLocks(data, "gone-process", "o/r#4", "p");
  const live = raw.prepare(`SELECT mode FROM repo_locks WHERE run_key = 'o/r#4' AND state IN ('held','queued')`).all();
  // Coalesced to ONE live row (by the canonical coalesceLockRows rule), never two that the grant rule
  // — keyed by run key — would conflate.
  assertEquals(live.length, 1);
});
