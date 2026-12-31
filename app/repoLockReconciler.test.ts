import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EngineClient } from "@nanobpm/urban";
import { registerCanonicalProjections } from "@nanobpm/urban";
import { memDataFor } from "../test/worldDb.ts";
import { baseStatusFieldFor, engineBackedBindings, trackingTargetFor } from "./instanceTracking.ts";
import { pullRequestTrackingReadModel } from "./prTrackingReadModel.ts";
import { settleEndedQueueEntries } from "./endedQueueEntries.ts";
import { FeatureStartRefusedError, startFeature } from "./feature.ts";
import { submitPr } from "./prSubmit.ts";
import { serialTx } from "./serialTx.ts";
import { queuedPrKeys } from "./runLockLiveness.ts";
import { healFalseMerges, type PrLanding, recordMergeVerified } from "./mergedTruth.ts";
import { makeHandler as makeMarkMerged } from "../workers/mark-merged/worker.ts";
import { configureRepoLockWaitWarning, coalesceLockRows, implicitHolders, type RepoLockWaitWarning, releaseRepoLocksForProcess } from "./repoLockStore.ts";
import {
  isLockFenced,
  isRepoLockFenced,
  LOCK_GRANTED_MESSAGE,
  prLockLiveness, rebindRepoLocks, rebindRepoLocksIn, reconcileRepoLocks, releaseRepoLocksOf, repoLockDeps, tryRepoLock, withLockFence, withRepoLock } from "./repoLockReconciler.ts";
registerCanonicalProjections();

const NOW = "2026-12-16T00:00:00Z";

function fresh() {
  const files = readdirSync(fileURLToPath(new URL("../db/migrations", import.meta.url)))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const w = memDataFor(files, { realTrackingViews: true });
  // Provision the canonical instance-state projection + the app-owned tracking VIEWs (as
  // app/prTrackingReadModel.test.ts does), so the store's `implicitHolders` and the terminated-owner
  // derivation read the real read model.
  w.db.exec(
    `CREATE TABLE IF NOT EXISTS _urban_instance_state (process_instance_key TEXT PRIMARY KEY, state TEXT, waiting_on_human INTEGER NOT NULL DEFAULT 0, updated_at TEXT)`,
  );
  w.db.exec(pullRequestTrackingReadModel.viewDdl());
  // The framework auto-provisions the other tracking VIEWs; model their pass-through branch.
  for (const b of engineBackedBindings()) {
    if (b.table === "pull_requests") continue;
    const t = trackingTargetFor(b.table);
    w.db.exec(`CREATE VIEW IF NOT EXISTS "${t.view}" AS SELECT *, "${baseStatusFieldFor(b.table)}" AS "${t.statusColumn}" FROM "${b.table}"`);
  }
  return w;
}
function seedRun(db: DatabaseSync, key: string, status: string, prKey: string | null = null) {
  const [repo, n] = key.split("#");
  db.prepare(
    `INSERT INTO feature_runs(feature_key,repo,issue_number,issue_url,base_branch,status,pr_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`,
  ).run(key, repo, Number(n), "u", "main", status, prKey, NOW, NOW);
}
function seedPr(db: DatabaseSync, prKey: string, status: string, processKey: string | null = null) {
  const [repo, n] = prKey.split("#");
  db.prepare(
    `INSERT INTO pull_requests (pr_key, repo, number, url, status, current_round, process_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(prKey, repo, Number(n), "u", status, processKey, NOW, NOW);
}
function setRun(db: DatabaseSync, key: string, status: string) {
  db.prepare(`UPDATE feature_runs SET status=? WHERE feature_key=?`).run(status, key);
}
function seedLock(db: DatabaseSync, repo: string, runKey: string, mode: string, state: string, at: string) {
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at) VALUES(?,?,?,?,?)`).run(repo, runKey, mode, state, at);
}
function locks(db: DatabaseSync) {
  // Live rows only: a released row is a kept tombstone, never a waiter or a hold.
  return db.prepare(`SELECT run_key, state FROM repo_locks WHERE state IN ('held','queued') ORDER BY run_key`).all();
}
function fakeEngine() {
  const published: { name: string; correlationKey: string }[] = [];
  const engine = {
    publishMessage: async (m: { name: string; correlationKey: string }) => {
      published.push({ name: m.name, correlationKey: m.correlationKey });
    },
  } as unknown as EngineClient;
  return { engine, published };
}

test("a lock held by a run that ended is released; an unknown run's lock is kept", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#1", "abandoned");
  seedLock(db, "o/r", "o/r#1", "shared", "held", "1");
  seedLock(db, "o/r", "ghost", "shared", "held", "2");
  const { engine } = fakeEngine();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, [{ repo: "o/r", runKey: "o/r#1" }]);
  assert.deepEqual(
    locks(db).map((x) => x.run_key),
    ["ghost"],
  );
});

test("releasing a stale holder grants the queued exclusive and publishes lock-granted", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#1", "merged");
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#1", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine, published } = fakeEngine();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
  assert.deepEqual(published, [{ name: LOCK_GRANTED_MESSAGE, correlationKey: "o/r#2" }]);
  assert.equal(locks(db)[0]?.state, "held");
  // Idempotent: a second pass grants and publishes nothing more.
  const again = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(again.granted, []);
  assert.equal(published.length, 1);
});

test("an exclusive request waits for a pre-existing in-flight run with no lock row until it ends", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#10", "running"); // legacy: started before the lock shipped
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine, published } = fakeEngine();
  const r1 = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r1.granted, []);
  setRun(db, "o/r#10", "merged");
  const r2 = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r2.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
  assert.equal(published.length, 1);
});

test("an abandoned legacy run also unblocks the exclusive; other repos never block", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#10", "escalated");
  seedRun(db, "x/y#1", "running");
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).granted, []);
  setRun(db, "o/r#10", "abandoned");
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).granted, [{ repo: "o/r", runKey: "o/r#2" }]);
});

test("a lock row keyed by a PR loop's process key marks that run lock-aware (never an implicit holder)", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "converging", "555");
  seedPr(db, "o/r#88", "converging");
  // A lock row under the PR loop's process key (a rebind alias) is the same run.
  seedLock(db, "o/r", "555", "shared", "held", "1");
  assert.deepEqual(await implicitHolders(data, "o/r"), ["o/r#88"]);
});

test("a feature lock is held through its merge loop and released once its PR merges", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#3", "converging", "o/r#77");
  seedPr(db, "o/r#77", "converging");
  seedLock(db, "o/r", "o/r#3", "exclusive", "held", "1");
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  db.prepare(`UPDATE pull_requests SET status='merged' WHERE pr_key='o/r#77'`).run();
  setRun(db, "o/r#3", "merged");
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, [{ repo: "o/r", runKey: "o/r#3" }]);
});

test("a failed release CAS (row rebound meanwhile) skips grant planning for that repo this pass", async () => {
  const granted: string[] = [];
  const r = await reconcileRepoLocks({
    // The ended exclusive holder's row was rebound to a fresh exclusive hold before release ran.
    locks: async () => [
      { repo: "o/r", runKey: "x", mode: "exclusive", state: "held", requestedAt: "1", notified: true },
      { repo: "o/r", runKey: "w", mode: "shared", state: "queued", requestedAt: "2" },
    ],
    liveness: async (k) => (k === "x" ? "ended" : "live"),
    inFlight: async () => [],
    release: async () => false,
    grant: async ({ runKey: k }) => {
      granted.push(k);
      return true;
    },
    waitOpen: async () => true,
    publishGranted: async () => {},
    markNotified: async () => {},
  });
  assert.deepEqual(r.released, []);
  assert.deepEqual(granted, [], "a shared waiter must not be granted alongside the surviving exclusive hold");
});

test("a lock keyed by a converging feature's PROCESS key is held while its PR loop runs", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#3", "converging", "o/r#77");
  db.prepare(`UPDATE feature_runs SET process_key='9001' WHERE feature_key='o/r#3'`).run();
  seedPr(db, "o/r#77", "converging");
  seedLock(db, "o/r", "9001", "exclusive", "held", "1");
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  db.prepare(`UPDATE pull_requests SET status='merged' WHERE pr_key='o/r#77'`).run();
  setRun(db, "o/r#3", "merged");
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, [{ repo: "o/r", runKey: "9001" }]);
});

test("a converging feature whose PR is not tracked yet keeps its lock and counts as a legacy holder", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#3", "converging", "o/r#77"); // handoff: PR row not written yet
  seedRun(db, "o/r#4", "converging"); // handoff: no pr_key yet
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#3", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, []);
  assert.deepEqual(r.granted, []);
});

test("a lock keyed by a PR's convergence process key survives the merge handoff and is released once merged", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "converging", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#9", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  // startMerge re-points the PR's process key at the merge loop and rebinds its locks first.
  await rebindRepoLocks(data, "p1", "o/r#77");
  db.prepare(`UPDATE pull_requests SET process_key='m1' WHERE pr_key='o/r#77'`).run();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [
    { run_key: "o/r#77", state: "held" },
    { run_key: "o/r#9", state: "queued" },
  ]);
  db.prepare(`UPDATE pull_requests SET status='merged' WHERE pr_key='o/r#77'`).run();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, [{ repo: "o/r", runKey: "o/r#77" }]);
  assert.deepEqual(r.granted, [{ repo: "o/r", runKey: "o/r#9" }]);
});

test("rebinding onto a key that already has a row on the repo keeps one row (no duplicate)", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "p1", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#77", "shared", "held", "1");
  await rebindRepoLocks(data, "p1", "o/r#77");
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [{ run_key: "o/r#77", state: "held" }]);
});

test("rebinding an exclusive hold onto a shared row keeps the exclusive hold (never weakens it)", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#77", "shared", "queued", "0");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const rows = db.prepare(`SELECT run_key, mode, state, requested_at FROM repo_locks WHERE state IN ('held','queued')`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ run_key: "o/r#77", mode: "exclusive", state: "held", requested_at: "0" }]);
});

test("rebinding case-variant repo spellings (mixed modes) coalesces into ONE exclusive row", async () => {
  const { data, db } = fresh();
  seedLock(db, "O/R", "p1", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#77", "shared", "held", "2");
  seedLock(db, "o/r", "o/r#9", "shared", "queued", "3");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const rows = db.prepare(`SELECT repo, run_key, mode, state FROM repo_locks WHERE state IN ('held','queued') ORDER BY run_key`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { repo: "o/r", run_key: "o/r#77", mode: "exclusive", state: "held" },
    { repo: "o/r", run_key: "o/r#9", mode: "shared", state: "queued" },
  ]);
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).granted, []);
});

test("rebinding a queued shared row onto a held exclusive row keeps the held exclusive hold", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "p1", "shared", "queued", "1");
  seedLock(db, "o/r", "o/r#77", "exclusive", "held", "2");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const rows = db.prepare(`SELECT run_key, mode, state FROM repo_locks WHERE state IN ('held','queued')`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ run_key: "o/r#77", mode: "exclusive", state: "held" }]);
});

test("rebinding across repos coalesces per repo only", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/a", "p1", "exclusive", "held", "1");
  seedLock(db, "o/b", "o/r#77", "shared", "held", "1");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const rows = db.prepare(`SELECT repo, run_key, mode FROM repo_locks WHERE state IN ('held','queued') ORDER BY repo`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { repo: "o/a", run_key: "o/r#77", mode: "exclusive" },
    { repo: "o/b", run_key: "o/r#77", mode: "shared" },
  ]);
});

test("an opened converge-requested run before enrollment keeps its lock and its legacy-holder protection", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#3", "opened", "o/r#77"); // record-feature wrote opened; PR loop not enrolled yet
  seedRun(db, "o/r#4", "opened", "o/r#78");
  db.prepare(`UPDATE feature_runs SET converge=1 WHERE feature_key IN ('o/r#3','o/r#4')`).run();
  seedLock(db, "o/r", "o/r#3", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  seedRun(db, "o/r#2", "running");
  const { engine } = fakeEngine();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, []);
  assert.deepEqual(r.granted, []);
  // A raise-only opened run (converge=0) is finished: its lock is released.
  // Its engine instance is known settled (`engine_completed_at`, issue #810): an engine-live `opened` stays unknown.
  setRun(db, "o/r#3", "opened");
  db.prepare(`UPDATE feature_runs SET converge=0, engine_completed_at='9' WHERE feature_key='o/r#3'`).run();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, [{ repo: "o/r", runKey: "o/r#3" }]);
});

const RESTART_ISSUE = { repo: "o/r", number: 4, url: "https://github.com/o/r/issues/4", planKey: "o/r#4" };
function restartEngine(newKey: string) {
  return { createInstance: async () => ({ processInstanceKey: newKey }) } as unknown as EngineClient;
}
async function withHermeticGithub(fn: () => Promise<void>) {
  const t = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const g = process.env["GITHUB_TOKEN"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  delete process.env["GITHUB_TOKEN"];
  try {
    await fn();
  } finally {
    if (t === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = t;
    if (g === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = g;
  }
}

test("startFeature restart of a terminal feature with no PR releases its process-key lock", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "failed");
  db.prepare(`UPDATE feature_runs SET process_key='9001' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "9001", "exclusive", "held", "1");
  await withHermeticGithub(() => startFeature(data, restartEngine("9002"), RESTART_ISSUE, "main", false, false).then(() => {}));
  assert.deepEqual(locks(db), []);
});

test("startFeature restart of a converging feature whose PR is in flight is refused and keeps its lock", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  seedPr(db, "o/r#88", "waiting_merge", "p9");
  db.prepare(`UPDATE feature_runs SET process_key='9101', pr_key='o/r#88' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "9101", "exclusive", "held", "1");
  // Issue #1364: a feature whose handed-off PR is still in flight is never re-dispatched.
  await assert.rejects(
    withHermeticGithub(() => startFeature(data, restartEngine("9102"), RESTART_ISSUE, "main", false, false).then(() => {})),
    /still in flight/,
  );
  assert.deepEqual(locks(db).map((l) => [l.run_key, l.state]), [["9101", "held"]]);
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
});

test("startFeature restart of a converging feature keeps a FEATURE-key exclusive lock while its PR is in flight", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  seedPr(db, "o/r#88", "waiting_merge", "p9");
  db.prepare(`UPDATE feature_runs SET process_key='9201', pr_key='o/r#88' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "o/r#4", "exclusive", "held", "1");
  await assert.rejects(
    withHermeticGithub(() => startFeature(data, restartEngine("9202"), RESTART_ISSUE, "main", false, false).then(() => {})),
    /still in flight/,
  );
  const rows = db.prepare(`SELECT run_key, mode, state FROM repo_locks WHERE state IN ('held','queued')`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ run_key: "o/r#4", mode: "exclusive", state: "held" }]);
});

test("restart before the poll: a resubmitted PR's old process-key lock stays resolvable and is released when it ends", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "converged", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  const { engine } = fakeEngine();
  // submitPr's reopen order: the PR row reset FIRST, then the rebind. A poll between the two sees the
  // lock under the old process key, which no row resolves any more → unknown → kept.
  db.prepare(`UPDATE pull_requests SET status='converging', process_key='p2' WHERE pr_key='o/r#77'`).run();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  await rebindRepoLocks(data, "p1", "o/r#77");
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  db.prepare(`UPDATE pull_requests SET status='abandoned' WHERE pr_key='o/r#77'`).run();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, [{ repo: "o/r", runKey: "o/r#77" }]);
});

test("coalescing a held shared row with a queued exclusive row stays a held SHARED lock", () => {
  const merged = coalesceLockRows([
    { repo: "o/r", mode: "shared", state: "held", requested_at: "2", granted_at: "3", process_key: null },
    { repo: "o/r", mode: "exclusive", state: "queued", requested_at: "1", granted_at: null, process_key: null },
  ]);
  assert.equal(merged.mode, "shared");
  assert.equal(merged.state, "held");
});

test("coalescing queued-only rows keeps the strongest requested mode", () => {
  const merged = coalesceLockRows([
    { repo: "o/r", mode: "shared", state: "queued", requested_at: "2", granted_at: null, process_key: null },
    { repo: "o/r", mode: "exclusive", state: "queued", requested_at: "1", granted_at: null, process_key: null },
  ]);
  assert.equal(merged.mode, "exclusive");
  assert.equal(merged.state, "queued");
});

test("startFeature restart of a raise-only opened feature (PR never enrolled) releases its locks", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "opened", "o/r#90");
  db.prepare(`UPDATE feature_runs SET process_key='9301', converge=0, engine_completed_at='9' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "9301", "exclusive", "held", "1");
  await withHermeticGithub(() => startFeature(data, restartEngine("9302"), RESTART_ISSUE, "main", false, false).then(() => {}));
  assert.deepEqual(locks(db), []);
});

test("startFeature restart with no PR releases a FEATURE-key lock too", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "failed");
  db.prepare(`UPDATE feature_runs SET process_key='9401' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "o/r#4", "exclusive", "held", "1");
  await withHermeticGithub(() => startFeature(data, restartEngine("9402"), RESTART_ISSUE, "main", false, false).then(() => {}));
  assert.deepEqual(locks(db), []);
});

test("an orphaned feature run's lock is released and it is not a legacy holder", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#5", "orphaned");
  seedRun(db, "o/r#6", "orphaned");
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#5", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, [{ repo: "o/r", runKey: "o/r#5" }]);
  assert.deepEqual(r.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
});

test("release is guarded on the observed row: a hold rebound after the terminal observation survives", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "abandoned", "p1");
  seedLock(db, "o/r", "o/r#77", "shared", "queued", "5");
  const { engine } = fakeEngine();
  const base = repoLockDeps(data, engine);
  const r = await reconcileRepoLocks({
    ...base,
    liveness: async (k) => {
      const v = await base.liveness(k);
      // A reopen lands between observation and delete, re-taking the key with a fresh exclusive hold.
      db.prepare(`UPDATE repo_locks SET mode='exclusive', state='held', requested_at='9' WHERE run_key='o/r#77'`).run();
      return v;
    },
  });
  assert.deepEqual(r.released, []);
  assert.deepEqual(locks(db).map((l) => [l.run_key, l.state]), [["o/r#77", "held"]]);
});

test("release CAS: an unchanged-field rebind (reopen) between observation and delete keeps the live hold", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#5", "merged");
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at) VALUES('o/r','o/r#5','exclusive','held','1','1')`).run();
  const deps = repoLockDeps(data, fakeEngine().engine);
  const [row] = await deps.locks();
  // Reopen lands after the stale `ended` observation: a rebind that reproduces every field.
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at) VALUES('o/r','proc-5','exclusive','held','1')`).run();
  await rebindRepoLocks(data, "proc-5", "o/r#5");
  assert.equal(await deps.release(row), false, "a stale observation must not delete the rebound hold");
  assert.deepEqual(locks(db).map((x) => `${x.run_key}:${x.state}`), ["o/r#5:held"]);
});

test("the reverse order (rebind while the PR row is still terminal) would expose the hold to release", async () => {
  // Documents why submitPr resets the PR row BEFORE rebinding: a PR-keyed lock on a terminal PR row is
  // released by the next poll.
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "converged", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, [{ repo: "o/r", runKey: "o/r#77" }]);
});

test("startFeature restart of a converging feature whose PR is not enrolled yet is deferred and keeps its lock", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging", "o/r#91"); // converge worker wrote converging; PR row not enrolled yet
  db.prepare(`UPDATE feature_runs SET process_key='9501' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "9501", "exclusive", "held", "1");
  let created = 0;
  const engine = { createInstance: async () => ({ processInstanceKey: String(9502 + created++) }) } as unknown as EngineClient;
  await assert.rejects(
    withHermeticGithub(() => startFeature(data, engine, RESTART_ISSUE, "main", false, false).then(() => {})),
    /still being handed off/,
  );
  assert.equal(created, 0);
  assert.deepEqual(locks(db).map((l) => [l.run_key, l.state]), [["9501", "held"]]);
});

test("submitPr failing after the reopen rebinds the lock back to the old owner (not released)", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "converged", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  // Fail the first step after the rebind (the landed-audit read) to drive the rollback path.
  const failing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "table") {
        return (name: string, pk: string) => {
          const t = target.table(name, pk);
          if (name !== "merges") return t;
          return { ...t, find: async () => { throw new Error("boom"); } };
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  const engine = {
    createInstance: async () => ({ processInstanceKey: "p2" }),
    cancelInstance: async () => {},
  } as unknown as EngineClient;
  await withHermeticGithub(async () => {
    await assert.rejects(submitPr(failing, engine, { repo: "o/r", number: 77, url: "https://github.com/o/r/pull/77", prKey: "o/r#77" }));
  });
  assert.deepEqual(locks(db).map((l) => [l.run_key, l.state]), [["p1", "held"]]);
});

test("lock fence: a PR-keyed hold observed `ended` before a reopen cannot be released inside the reopen gap", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#8", "merged");
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at) VALUES('o/r','o/r#8','exclusive','held','1','1')`).run();
  const deps = repoLockDeps(data, fakeEngine().engine);
  const [row] = await deps.locks();
  // The reopen gap (owner reset done, rebind not yet): no row revision change from the rebind itself.
  await withLockFence(data, "o/r", ["o/r#8", "proc-8"], async () => {
    assert.equal(await deps.release(row), false, "a pre-fence observation must fail its CAS");
  });
  assert.deepEqual(locks(db).map((x) => `${x.run_key}:${x.state}`), ["o/r#8:held"]);
});

test("lock fence: a still-`merged` tracking view inside the fence (audit not yet retracted) never releases", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#9", "merged", "p9");
  db.prepare(`INSERT INTO merges(pr_key, outcome, at) VALUES('o/r#9','merged','1')`).run();
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at) VALUES('o/r','o/r#9','exclusive','held','1','1')`).run();
  seedLock(db, "o/r", "o/r#10", "shared", "queued", "2");
  seedPr(db, "o/r#10", "converging", "p10");
  const deps = repoLockDeps(data, fakeEngine().engine);
  assert.equal(await deps.liveness("o/r#9"), "ended", "precondition: the merge-aware view reports the run landed");
  const r = await withLockFence(data, "o/r", ["o/r#9"], () => reconcileRepoLocks(deps));
  assert.deepEqual(r.released, []);
  assert.deepEqual(r.granted, [], "no shared grant may overlap the fenced exclusive hold");
  assert.deepEqual(locks(db).map((x) => `${x.run_key}:${x.state}`), ["o/r#10:queued", "o/r#9:held"]);
  assert.equal(isLockFenced("o/r#9"), false, "the fence is released afterwards");
});

test("lock fence: a reopening run with NO lock row (implicit holder reading `merged`) blocks grants in its repo", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#11", "merged", "p11");
  db.prepare(`INSERT INTO merges(pr_key, outcome, at) VALUES('o/r#11','merged','1')`).run();
  seedLock(db, "o/r", "o/r#12", "exclusive", "queued", "2");
  seedPr(db, "o/r#12", "converging", "p12");
  const deps = repoLockDeps(data, fakeEngine().engine);
  const r = await withLockFence(data, "o/r", ["o/r#11", "p11"], () => reconcileRepoLocks(deps));
  assert.deepEqual(r.granted, [], "no exclusive grant may overlap the reopening (lock-less) run");
  assert.deepEqual(locks(db).map((x) => `${x.run_key}:${x.state}`), ["o/r#12:queued"]);
  assert.equal(isRepoLockFenced("o/r"), false, "the repo fence is released afterwards");
});

test("submitPr reopen fences the linked feature's key AND process key (both lock aliases)", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#78", "converged", "p1");
  seedRun(db, "o/r#5", "merged", "o/r#78");
  db.prepare(`UPDATE feature_runs SET process_key='fp5' WHERE feature_key='o/r#5'`).run();
  seedLock(db, "o/r", "o/r#5", "exclusive", "held", "1");
  seedLock(db, "o/r", "fp5", "shared", "held", "1");
  const before = await repoLockDeps(data, fakeEngine().engine).locks();
  const seen: Record<string, boolean> = {};
  const probing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "table") {
        return (name: string, pk: string) => {
          const t = target.table(name, pk);
          if (name !== "merges") return t;
          return {
            ...t,
            find: async (q: Record<string, unknown>) => {
              for (const k of ["o/r#5", "fp5", "o/r#78"]) seen[k] = isLockFenced(k);
              seen.repo = isRepoLockFenced("o/r");
              return t.find(q);
            },
          };
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  const engine = { createInstance: async () => ({ processInstanceKey: "p2" }), cancelInstance: async () => {} } as unknown as EngineClient;
  await withHermeticGithub(async () => {
    await submitPr(probing, engine, { repo: "o/r", number: 78, url: "https://github.com/o/r/pull/78", prKey: "o/r#78" });
  });
  assert.deepEqual(seen, { "o/r#5": true, fp5: true, "o/r#78": true, repo: true });
  const deps = repoLockDeps(data, fakeEngine().engine);
  for (const row of before) assert.equal(await deps.release(row), false, `a pre-reopen observation of ${row.runKey} fails its CAS`);
});

test("submitPr cancels the new instance when entering the lock fence fails", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#79", "converged", "p1");
  const failing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "open") {
        return () => {
          const h = target.open();
          return new Proxy(h, {
            get(t, p, r) {
              if (p === "tx") {
                return (fn: (q: { exec: (sql: string, params: unknown[]) => unknown }) => unknown) =>
                  t.tx((q) =>
                    fn({
                      ...q,
                      exec: (sql: string, params: unknown[]) => {
                        if (/^UPDATE "repo_locks" SET "rev"/.test(sql)) throw new Error("fence boom");
                        return q.exec(sql, params);
                      },
                    }),
                  );
              }
              return Reflect.get(t, p, r);
            },
          });
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  const cancelled: string[] = [];
  const engine = {
    createInstance: async () => ({ processInstanceKey: "p2" }),
    cancelInstance: async ({ processInstanceKey }: { processInstanceKey: string }) => {
      cancelled.push(processInstanceKey);
    },
  } as unknown as EngineClient;
  await withHermeticGithub(async () => {
    await assert.rejects(submitPr(failing, engine, { repo: "o/r", number: 79, url: "https://github.com/o/r/pull/79", prKey: "o/r#79" }), /fence boom/);
  });
  assert.deepEqual(cancelled, ["p2"]);
  assert.equal(isRepoLockFenced("o/r"), false);
});

test("a reopen fenced (and even finished) while the pass awaits liveness blocks grants from the stale snapshot", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "o/r#9", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  const base = repoLockDeps(data, engine);
  for (const mode of ["open", "closed"] as const) {
    let release: (() => void) | undefined;
    const deps = {
      ...base,
      liveness: async (runKey: string) => {
        const held = new Promise<void>((res) => {
          release = res;
        });
        const fence = withLockFence(data, "o/r", ["o/r#80"], () => held);
        if (mode === "closed") {
          release?.();
          await fence;
        }
        return base.liveness(runKey);
      },
    };
    const r = await reconcileRepoLocks(deps);
    release?.();
    assert.deepEqual(r.granted, [], `no grant with a fence ${mode} during the await`);
    assert.deepEqual(locks(db).map((x) => ({ ...x })), [{ run_key: "o/r#9", state: "queued" }]);
  }
  // A quiet next pass grants as normal.
  assert.deepEqual((await reconcileRepoLocks(base)).granted, [{ repo: "o/r", runKey: "o/r#9" }]);
});

test("startMerge cancels the new merge instance when the lock rebind handoff fails", async () => {
  const { startMerge } = await import("./prSubmit.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#81", "converged", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  const failing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "open") {
        return () => {
          const h = target.open();
          return new Proxy(h, {
            get(t, p, r) {
              if (p === "tx") {
                return (fn: (q: { exec: (sql: string, params: unknown[]) => unknown }) => unknown) =>
                  t.tx((q) =>
                    fn({
                      ...q,
                      exec: (sql: string, params: unknown[]) => {
                        if (/repo_locks/.test(sql)) throw new Error("rebind boom");
                        return q.exec(sql, params);
                      },
                    }),
                  );
              }
              return Reflect.get(t, p, r);
            },
          });
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  const cancelled: string[] = [];
  const engine = {
    createInstance: async () => ({ processInstanceKey: "m2" }),
    cancelInstance: async ({ processInstanceKey }: { processInstanceKey: string }) => {
      cancelled.push(processInstanceKey);
    },
  } as unknown as EngineClient;
  await withHermeticGithub(async () => {
    await assert.rejects(startMerge(failing, engine, { repo: "o/r", number: 81, url: "https://github.com/o/r/pull/81", prKey: "o/r#81", round: 1 }), /rebind boom/);
  });
  assert.deepEqual(cancelled, ["m2"]);
  assert.equal(db.prepare(`SELECT process_key FROM pull_requests WHERE pr_key='o/r#81'`).get()?.process_key, "p1");
});

test("startMerge with an UNCONFIRMED rollback tracks the successor durably and refuses a second instance", async () => {
  const { startMerge, MergeRollbackUnconfirmedError } = await import("./prSubmit.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#83", "converged", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  let failRebind = true;
  const failing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "open") {
        return () => {
          const h = target.open();
          return new Proxy(h, {
            get(t, p, r) {
              if (p === "tx") {
                return (fn: (q: { exec: (sql: string, params: unknown[]) => unknown }) => unknown) =>
                  t.tx((q) =>
                    fn({
                      ...q,
                      exec: (sql: string, params: unknown[]) => {
                        if (failRebind && /repo_locks/.test(sql)) throw new Error("rebind boom");
                        return q.exec(sql, params);
                      },
                    }),
                  );
              }
              return Reflect.get(t, p, r);
            },
          });
        };
      }
      return Reflect.get(target, prop, recv);
    },
  });
  let created = 0;
  const engine = {
    createInstance: async () => ({ processInstanceKey: `m${++created}` }),
    cancelInstance: async () => {
      throw new Error("cancel boom");
    },
  } as unknown as EngineClient;
  const pr = { repo: "o/r", number: 83, url: "https://github.com/o/r/pull/83", prKey: "o/r#83", round: 1 };
  await withHermeticGithub(async () => {
    await assert.rejects(startMerge(failing, engine, pr), (e: unknown) => e instanceof MergeRollbackUnconfirmedError && e.successorKey === "m1");
    const row = db.prepare(`SELECT process_key, rollback_pending_key FROM pull_requests WHERE pr_key='o/r#83'`).get();
    assert.equal(row?.process_key, "p1");
    assert.equal(row?.rollback_pending_key, "m1", "the possibly-live successor is tracked for the rollback pass");
    // A retry (even one whose handoff would now succeed) must not create another instance.
    failRebind = false;
    await assert.rejects(startMerge(failing, engine, pr), MergeRollbackUnconfirmedError);
  });
  assert.equal(created, 1, "no second merge loop while the first is unconfirmed");
});

/** A data layer whose writes can be broken on demand: `repo_locks` writes inside a tx (the handoff),
 *  and — with `all` — every `pull_requests` UPDATE too (the intent/marker writes). */
function breakableData(data: ReturnType<typeof fresh>["data"], flags: { rebind: boolean; all: boolean }) {
  const wrapExec = (exec: (sql: string, params: unknown[]) => unknown) => (sql: string, params: unknown[]) => {
    if (flags.rebind && /repo_locks/.test(sql)) throw new Error("rebind boom");
    if (flags.all && /UPDATE\s+"?pull_requests/i.test(sql)) throw new Error("write boom");
    return exec(sql, params);
  };
  return new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "table")
        return (name: string, key: string) => {
          const t = target.table(name, key);
          if (name !== "pull_requests") return t;
          return new Proxy(t, {
            get(tt, p, r) {
              const v = Reflect.get(tt, p, r);
              if (p !== "update" || typeof v !== "function") return v;
              return (...args: unknown[]) => {
                if (flags.all) return Promise.reject(new Error("write boom"));
                return v.apply(tt, args);
              };
            },
          });
        };
      if (prop !== "open") return Reflect.get(target, prop, recv);
      return () => {
        const h = target.open();
        return new Proxy(h, {
          get(t, p, r) {
            if (p === "exec") return wrapExec((sql, params) => t.exec(sql, params as never));
            if (p === "tx")
              return (fn: (q: { exec: (sql: string, params: unknown[]) => unknown }) => unknown) =>
                t.tx((q) => fn({ ...q, exec: wrapExec((sql, params) => q.exec(sql, params as never)) }));
            return Reflect.get(t, p, r);
          },
        });
      };
    },
  });
}

test("PR#1613: a KEYLESS legacy row's unconfirmed rollback successor is retired by the rollback pass, unblocking the next start", async () => {
  const { startMerge, MergeRollbackUnconfirmedError } = await import("./prSubmit.ts");
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#84", "converged", null);
  const flags = { rebind: false, all: false };
  const failing = breakableData(data, flags);
  let created = 0;
  let cancelOk = false;
  const cancelled: string[] = [];
  const engine = {
    createInstance: async () => ({ processInstanceKey: `m${++created}` }),
    cancelInstance: async ({ processInstanceKey }: { processInstanceKey: string }) => {
      if (!cancelOk) throw new Error("cancel boom");
      cancelled.push(processInstanceKey);
    },
  } as unknown as EngineClient;
  const pr = { repo: "o/r", number: 84, url: "https://github.com/o/r/pull/84", prKey: "o/r#84", round: 1 };
  // Fail the handoff transaction itself (any write inside the tx) so the keyless row stays unpublished.
  const txFailing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop !== "open") return Reflect.get(target, prop, recv);
      return () => {
        const h = target.open();
        return new Proxy(h, {
          get(t, p, r) {
            if (p === "tx") return () => Promise.reject(new Error("tx boom"));
            return Reflect.get(t, p, r);
          },
        });
      };
    },
  });
  await withHermeticGithub(async () => {
    await assert.rejects(startMerge(txFailing, engine, pr), MergeRollbackUnconfirmedError);
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#84'`).get()?.rollback_pending_key, "m1");
    await assert.rejects(startMerge(failing, engine, pr), MergeRollbackUnconfirmedError);
    cancelOk = true;
    await retryPendingRollbacks(failing, engine);
    assert.deepEqual(cancelled, ["m1"], "the keyless row's successor is retired despite no published owner");
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#84'`).get()?.rollback_pending_key, null);
    await startMerge(failing, engine, pr);
  });
  assert.equal(created, 2, "the next start proceeds once the rollback is confirmed");
  assert.equal(db.prepare(`SELECT process_key FROM pull_requests WHERE pr_key='o/r#84'`).get()?.process_key, "m2");
});

test("PR#1613: when the handoff, the rollback-cancel AND every marker write fail, the pre-create intent still blocks a second instance", async () => {
  const { startMerge, MergeRollbackUnconfirmedError, ROLLBACK_PENDING_CREATING } = await import("./prSubmit.ts");
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#85", "converged", "p1");
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  const flags = { rebind: true, all: false };
  const failing = breakableData(data, flags);
  let created = 0;
  const engine = {
    createInstance: async () => {
      flags.all = true; // every write after the create fails
      return { processInstanceKey: `m${++created}` };
    },
    cancelInstance: async () => {
      throw new Error("cancel boom");
    },
  } as unknown as EngineClient;
  const pr = { repo: "o/r", number: 85, url: "https://github.com/o/r/pull/85", prKey: "o/r#85", round: 1 };
  await withHermeticGithub(async () => {
    await assert.rejects(startMerge(failing, engine, pr), MergeRollbackUnconfirmedError);
    const intent = String(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#85'`).get()?.rollback_pending_key);
    assert.ok(intent.startsWith(`${ROLLBACK_PENDING_CREATING}:`), intent);
    flags.all = false;
    flags.rebind = false;
    await assert.rejects(startMerge(failing, engine, pr), MergeRollbackUnconfirmedError);
    await retryPendingRollbacks(failing, engine);
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#85'`).get()?.rollback_pending_key, intent, "an unnamed intent is never cleared blindly");
  });
  assert.equal(created, 1, "no second merge loop while the first is untracked");
});

// Per-repo ADMISSION mutex (PR #1331 review): every admission path holds the repo's admission mutex
// across its check-and-insert, and the reconciler decides each repo under the same mutex — so a pass
// can never grant an exclusive between a lockless run being admitted and being recorded.
function gatedEngine(key: string) {
  let open: () => void = () => {};
  let entered: () => void = () => {};
  const gate = new Promise<void>((r) => {
    open = r;
  });
  const reached = new Promise<void>((r) => {
    entered = r;
  });
  const engine = {
    createInstance: async () => {
      entered();
      await gate;
      return { processInstanceKey: key };
    },
    cancelInstance: async () => {},
    publishMessage: async () => {},
  } as unknown as EngineClient;
  return { engine, open, reached };
}
async function assertNoGrantAcrossAdmission(
  db: DatabaseSync,
  data: ReturnType<typeof fresh>["data"],
  admit: (engine: EngineClient) => Promise<unknown>,
  key: string,
  admittedIsLockAware = false,
) {
  const g = gatedEngine(key);
  let admitted: Promise<unknown> = Promise.resolve();
  await withHermeticGithub(async () => {
    admitted = admit(g.engine);
    await g.reached; // the admission is mid-flight: decided, instance creating, not yet recorded
    let done = false;
    const pass = reconcileRepoLocks(repoLockDeps(data, fakeEngine().engine)).then((r) => {
      done = true;
      return r;
    });
    const r = await pass;
    assert.equal(done, true, "the reconciler never blocks on a busy repo's admission mutex (it skips the repo)");
    assert.deepEqual(r.granted, [], "a repo mid-admission is skipped, so nothing is granted from a stale view");
    g.open();
    await admitted;
    const r2 = await reconcileRepoLocks(repoLockDeps(data, fakeEngine().engine));
    if (admittedIsLockAware) {
      // startFeature marks its run lock-aware (an `admitted` row, issue #1315): it is never an implicit
      // holder and never a waiter, so the earlier exclusive request is granted and the new run queues
      // behind it once it reaches lock-acquire.
      assert.deepEqual(r2.granted, [{ repo: "o/r", runKey: "o/r#900" }]);
    } else assert.deepEqual(r2.granted, [], "the freshly admitted lockless run blocks the exclusive grant");
  });
  assert.deepEqual(locks(db).map((x) => ({ ...x })), [{ run_key: "o/r#900", state: admittedIsLockAware ? "held" : "queued" }]);
}

test("admission mutex: a first submitPr admission interleaved with a pass is skipped; its admitted row (PR #1778 review) never blocks", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  await assertNoGrantAcrossAdmission(db, data, (engine) => submitPr(data, engine, { repo: "o/r", number: 91, url: "https://github.com/o/r/pull/91", prKey: "o/r#91" }), "s91", true);
});

test("admission mutex: a first startFeature admission interleaved with a pass is skipped; its admitted row never blocks nor waits", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  const issue = { repo: "o/r", number: 92, url: "https://github.com/o/r/issues/92", planKey: "o/r#92" };
  await assertNoGrantAcrossAdmission(db, data, (engine) => startFeature(data, engine, issue, "main", false, false), "f92", true);
  assert.equal((db.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#92'`).get() as { state: string }).state, "admitted");
});

test("admission mutex: a submitPr reopen's pre-fence window is skipped; its admitted row (PR #1778 review) never blocks", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#93", "converged", "p1");
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  await assertNoGrantAcrossAdmission(db, data, (engine) => submitPr(data, engine, { repo: "o/r", number: 93, url: "https://github.com/o/r/pull/93", prKey: "o/r#93" }), "p2", true);
});

test("admission mutex: a case-variant repo spelling shares ONE mutex (the pass skips the repo)", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  await assertNoGrantAcrossAdmission(db, data, (engine) => submitPr(data, engine, { repo: "O/R", number: 94, url: "https://github.com/O/R/pull/94", prKey: "O/R#94" }), "s94", true);
});

test("case-insensitive repo identity: a held exclusive under one spelling blocks a waiter under another", async () => {
  const { data, db } = fresh();
  seedRun(db, "O/R#1", "running");
  seedRun(db, "o/r#2", "running");
  seedLock(db, "O/R", "O/R#1", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const r = await reconcileRepoLocks(repoLockDeps(data, fakeEngine().engine));
  assert.deepEqual(r.granted, []);
});

test("case-insensitive repo identity: a lockless run stored under another spelling is a legacy holder", async () => {
  const { data, db } = fresh();
  seedRun(db, "O/R#1", "running");
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const r = await reconcileRepoLocks(repoLockDeps(data, fakeEngine().engine));
  assert.deepEqual(r.granted, []);
});

test("withRepoLock is re-entrant within one async context (a nested admission never self-deadlocks)", async () => {
  const { withRepoLock } = await import("./repoLockStore.ts");
  const out = await withRepoLock("o/r", () => withRepoLock("O/R", async () => "nested"));
  assert.equal(out, "nested");
});

// PR #1331 review: a cancelled PR whose landing-queue entry is still outstanding can still land, so
// its lock is NOT released and it still counts as in flight — under its PR key, its process key, and
// as a feature run's own PR — until the ledger records a dequeue or a landing.
test("a cancelled PR with an outstanding merge-queue entry keeps its lock and stays in flight", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "abandoned", "555");
  seedRun(db, "o/r#3", "abandoned", "o/r#78");
  seedPr(db, "o/r#78", "abandoned");
  seedLock(db, "o/r", "o/r#77", "exclusive", "held", "1");
  seedLock(db, "o/r", "555", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#3", "shared", "held", "1");
  const ins = db.prepare(`INSERT INTO merges(pr_key,outcome,method,detail,at) VALUES(?,?,?,?,?)`);
  ins.run("o/r#77", "enqueue-posted", "queue", "d", NOW);
  ins.run("o/r#78", "queued", "queue", "d", NOW);
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  ins.run("o/r#77", "dequeued", "queue", "d", NOW);
  ins.run("o/r#78", "dequeued", "queue", "d", NOW);
  const released = (await reconcileRepoLocks(repoLockDeps(data, engine))).released.map((r) => r.runKey).sort();
  assert.deepEqual(released, ["555", "o/r#3", "o/r#77"]);
});

// PR #1331 review: the reopen write and the lock rebind commit in ONE transaction — a crash (throw)
// after both are staged leaves NEITHER applied, so the lock never strands under an unresolvable key.
test("rebindRepoLocksIn commits atomically with the caller's write (a failure rolls both back)", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "abandoned", "old");
  seedLock(db, "o/r", "old", "exclusive", "held", "1");
  await assert.rejects(
    data.open().tx(async (q) => {
      await q.exec(`UPDATE "pull_requests" SET "process_key" = ? WHERE "pr_key" = ?`, ["new", "o/r#77"]);
      await rebindRepoLocksIn(q, "old", "o/r#77");
      throw new Error("crash");
    }),
  );
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [{ run_key: "old", state: "held" }]);
  assert.equal(db.prepare(`SELECT process_key FROM pull_requests`).get()?.process_key, "old");
  await data.open().tx(async (q) => {
    await q.exec(`UPDATE "pull_requests" SET "process_key" = ? WHERE "pr_key" = ?`, ["new", "o/r#77"]);
    await rebindRepoLocksIn(q, "old", "o/r#77");
  });
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [{ run_key: "o/r#77", state: "held" }]);
});

test("tryRepoLock skips a repo whose admission is held by a hung admission (never blocks the poller)", async () => {
  let release: () => void = () => {};
  const hung = withRepoLock("o/hung", () => new Promise<void>((r) => { release = r; }));
  let ran = false;
  const out = await tryRepoLock("O/Hung", async () => { ran = true; return 1; });
  assert.equal(out, undefined);
  assert.equal(ran, false);
  assert.equal(await tryRepoLock("o/free", async () => 2), 2, "a free repo runs");
  release();
  await hung;
  await new Promise((r) => setImmediate(r)); // the chain retires on the settled tail
  assert.equal(await tryRepoLock("o/hung", async () => 3), 3, "once released the repo runs again");
});

test("tryRepoLock is re-entrant within the holding async context", async () => {
  assert.equal(await withRepoLock("o/re", () => tryRepoLock("o/re", async () => 7)), 7);
});

test("prLockLiveness: a reopened PR whose stale landing audit still derives `merged` keeps its lock", () => {
  assert.equal(prLockLiveness({ derived_status: "merged", status: "converging" }, false), "live");
  assert.equal(prLockLiveness({ derived_status: "merged", status: "merged" }, false), "ended");
  assert.equal(prLockLiveness({ derived_status: "merged" }, false), "ended");
});

test("prLockLiveness: a landed PR whose loop was terminated before mark-merged releases its lock", () => {
  // Base status stays `merging` (mark-merged never ran), the audit derives `merged`, owner terminated.
  assert.equal(prLockLiveness({ derived_status: "merged", status: "merging", owner_terminated: 1 }, false), "ended");
  // An outstanding merge-queue entry still keeps it live: it can land again.
  assert.equal(prLockLiveness({ derived_status: "merged", status: "merging", owner_terminated: 1 }, true), "live");
});


// End-to-end regression for c7ea962d over the REAL tracking read model: a PR landed (`merges` audit
// `merged`) but its loop was terminated before `pr.mark-merged`, so its base status is still `merging`.
// Its exclusive hold must be released and the next waiter granted.
test("a terminated, audit-only landing releases its exclusive hold and grants the next waiter", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#50", "merging", "p50");
  db.prepare(`INSERT INTO merges(pr_key,outcome,method,detail,at) VALUES('o/r#50','merged','queue','d',?)`).run(NOW);
  seedRun(db, "o/r#9", "running");
  seedLock(db, "o/r", "o/r#50", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#9", "exclusive", "queued", "2");
  const { engine, published } = fakeEngine();
  // While the owner is live (not terminated), the audit-only landing keeps its hold (a reopened PR).
  const live = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(live.released, []);
  assert.deepEqual(live.granted, []);
  db.prepare(`INSERT INTO _urban_instance_state(process_instance_key,state,waiting_on_human,updated_at) VALUES('p50','TERMINATED',0,'t')`).run();
  const tracked = db.prepare(`SELECT derived_status, owner_terminated FROM pull_requests__tracking WHERE pr_key='o/r#50'`).get() as {
    derived_status: string;
    owner_terminated: number | null;
  };
  assert.deepEqual({ ...tracked }, { derived_status: "merged", owner_terminated: 1 });
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, [{ repo: "o/r", runKey: "o/r#50" }]);
  assert.deepEqual(r.granted, [{ repo: "o/r", runKey: "o/r#9" }]);
  assert.deepEqual(published, [{ name: LOCK_GRANTED_MESSAGE, correlationKey: "o/r#9" }]);
  // The released row is KEPT as a tombstone (never deleted).
  assert.equal((db.prepare(`SELECT state FROM repo_locks WHERE run_key='o/r#50'`).get() as { state: string }).state, "released");
});

test("the reconciler never grants, counts or deletes admitted rows and released tombstones", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#1", "merged");
  seedRun(db, "o/r#2", "running");
  seedRun(db, "o/r#3", "running");
  seedLock(db, "o/r", "o/r#1", "shared", "released", "0");
  seedLock(db, "o/r", "o/r#3", "shared", "admitted", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, []);
  assert.deepEqual(r.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
  const all = db.prepare(`SELECT run_key, state FROM repo_locks ORDER BY run_key`).all().map((x) => ({ ...x }));
  assert.deepEqual(all, [
    { run_key: "o/r#1", state: "released" },
    { run_key: "o/r#2", state: "held" },
    { run_key: "o/r#3", state: "admitted" },
  ]);
});

test("a plan-fanout lock (plan:<planKey>) of a plan terminated outside the cancel door is released and unblocks the waiter", async () => {
  const { data, db } = fresh();
  const seedPlan = (key: string, status: string) =>
    db
      .prepare(`INSERT INTO plans(plan_key,repo,issue_number,issue_url,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)`)
      .run(key, "o/r", Number(key.split("#")[1]), "u", status, NOW, NOW);
  seedPlan("o/r#50", "dispatched");
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "plan:o/r#50", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine, published } = fakeEngine();
  // An active plan keeps its hold.
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  // Terminated out of band: the tracking view now derives a terminal status.
  db.prepare(`UPDATE plans SET status='abandoned' WHERE plan_key='o/r#50'`).run();
  const r = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r.released, [{ repo: "o/r", runKey: "plan:o/r#50" }]);
  assert.deepEqual(r.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
  assert.deepEqual(published, [{ name: LOCK_GRANTED_MESSAGE, correlationKey: "o/r#2" }]);
});

test("a rebind moves the lock's process_key binding to the successor: a late cancel of the old instance keeps the replacement's lock", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#77", "converging", "p1");
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at,process_key) VALUES(?,?,?,?,?,?,?)`).run(
    "o/r", "p1", "exclusive", "held", "1", "1", "p1",
  );
  // startMerge-style handoff: rebind onto the PR key, bound to the successor merge loop m1.
  await rebindRepoLocks(data, "p1", "o/r#77", "m1");
  db.prepare(`UPDATE pull_requests SET process_key='m1' WHERE pr_key='o/r#77'`).run();
  const bound = db.prepare(`SELECT process_key FROM repo_locks WHERE run_key='o/r#77'`).get();
  assert.equal(bound?.process_key, "m1");
  // A cancellation already in flight for the OLD instance must not release the replacement's hold.
  assert.equal(await releaseRepoLocksForProcess(data, null, "p1"), 0);
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [{ run_key: "o/r#77", state: "held" }]);
  // Without a named successor, the source binding is never carried over.
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at,process_key) VALUES(?,?,?,?,?,?,?)`).run(
    "o/s", "q1", "shared", "held", "1", "1", "q1",
  );
  await rebindRepoLocks(data, "q1", "o/s#1");
  assert.equal(db.prepare(`SELECT process_key FROM repo_locks WHERE run_key='o/s#1'`).get()?.process_key, null);
});

test("PR #1331 review: a successor rebind onto a target-only live hold moves its binding, so a late cancel of the replaced instance cannot release it", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "o/r#77", "exclusive", "held", "1");
  db.prepare(`UPDATE repo_locks SET process_key='old1' WHERE run_key='o/r#77'`).run();
  seedLock(db, "o/r", "p1", "shared", "released", "0");
  await rebindRepoLocks(data, "p1", "o/r#77", "new2");
  const row = db.prepare(`SELECT process_key, state FROM repo_locks WHERE run_key='o/r#77'`).get();
  assert.deepEqual({ ...row }, { process_key: "new2", state: "held" });
  const { engine } = fakeEngine();
  assert.equal(await releaseRepoLocksForProcess(data, engine, "old1"), 0);
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [{ run_key: "o/r#77", state: "held" }]);
});

// PR #1331 review (service.ts startMerge): the exclusive-hold rebind and the PR owner update commit in
// ONE transaction under the repo mutex, so a reconciliation pass run between the two writes can never
// observe the successor-bound hold paired with the old (terminated) owner.
test("startMerge: a reconcile pass between the rebind and the owner update sees neither half", async () => {
  const { startMerge } = await import("./prSubmit.ts");
  const { data, db } = fresh();
  const outside = AsyncLocalStorage.snapshot();
  seedPr(db, "o/r#82", "merging", "p1");
  // The OLD owner has terminated and the PR carries an audit-only landing: paired with that owner the
  // hold reads as ended, so a pass that saw the rebound hold before the owner moved would release it.
  db.prepare(`INSERT INTO merges(pr_key,outcome,method,detail,at) VALUES('o/r#82','merged','queue','d',?)`).run(NOW);
  db.prepare(`INSERT INTO _urban_instance_state(process_instance_key,state,waiting_on_human,updated_at) VALUES('p1','TERMINATED',0,'t')`).run();
  seedLock(db, "o/r", "p1", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#9", "exclusive", "queued", "2");
  const { engine: lockEngine } = fakeEngine();
  const midPass: Promise<Awaited<ReturnType<typeof reconcileRepoLocks>>>[] = [];
  const hooked = new Proxy(data, {
    get(target, prop, recv) {
      if (prop !== "open") return Reflect.get(target, prop, recv);
      return () => {
        const h = target.open();
        return new Proxy(h, {
          get(t, p, r) {
            if (p !== "tx") return Reflect.get(t, p, r);
            return (fn: (q: { exec: (sql: string, params: unknown[]) => unknown }) => unknown) =>
              t.tx((q) =>
                fn({
                  ...q,
                  exec: async (sql: string, params: unknown[]) => {
                    const out = await q.exec(sql, params);
                    // Right after the rebind write, before the owner update: run a reconcile pass.
                    if (/repo_locks/.test(sql) && midPass.length === 0) {
                      // From OUTSIDE startMerge's async context (the repo mutex is re-entrant within it).
                      const pass = outside(() => reconcileRepoLocks(repoLockDeps(data, lockEngine)));
                      midPass.push(pass);
                      await pass;
                    }
                    return out;
                  },
                }),
              );
          },
        });
      };
    },
  });
  const engine = {
    createInstance: async () => ({ processInstanceKey: "m2" }),
    cancelInstance: async () => {},
  } as unknown as EngineClient;
  await withHermeticGithub(async () => {
    await startMerge(hooked, engine, { repo: "o/r", number: 82, url: "https://github.com/o/r/pull/82", prKey: "o/r#82", round: 1 });
  });
  assert.equal(midPass.length, 1, "the hook fired between the two writes");
  const mid = await midPass[0];
  assert.deepEqual(mid?.released ?? [], []);
  assert.deepEqual(mid?.granted ?? [], []);
  assert.equal(db.prepare(`SELECT process_key FROM pull_requests WHERE pr_key='o/r#82'`).get()?.process_key, "m2");
  assert.deepEqual(locks(db).map((r) => ({ ...r })), [
    { run_key: "o/r#82", state: "held" },
    { run_key: "o/r#9", state: "queued" },
  ]);
});

// ── Issue #1666: refusals don't queue behind the per-repo lock; slow lock waits are logged ──────────
function holdRepoLock(repo: string, label: string): { release: () => void; held: Promise<void> } {
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const held = withRepoLock(repo, () => gate, label);
  return { release, held };
}

test("a refused start returns while the repo lock is held by a long-running holder (lock-free pre-check)", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  seedPr(db, "o/r#88", "waiting_merge", "p9");
  db.prepare(`UPDATE feature_runs SET process_key='9301', pr_key='o/r#88' WHERE feature_key='o/r#4'`).run();
  const holder = holdRepoLock("o/r", "fake-long-holder");
  try {
    const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2_000).unref());
    const outcome = await Promise.race([
      startFeature(data, restartEngine("9302"), RESTART_ISSUE, "main", false, false).then(
        () => "started",
        (e: unknown) => e,
      ),
      timeout,
    ]);
    assert.ok(outcome instanceof FeatureStartRefusedError, `expected a refusal, got ${String(outcome)}`);
    assert.match(outcome.message, /still in flight/);
  } finally {
    holder.release();
    await holder.held;
  }
});

test("a converging handoff with no PR key yet returns already-active while the repo lock is held (lock-free pre-check)", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging"); // handoff: process key recorded, no pr_key yet
  db.prepare(`UPDATE feature_runs SET process_key='9501' WHERE feature_key='o/r#4'`).run();
  const holder = holdRepoLock("o/r", "fake-long-holder");
  try {
    const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 2_000).unref());
    const outcome = await Promise.race([startFeature(data, restartEngine("9502"), RESTART_ISSUE, "main", false, false), timeout]);
    assert.notEqual(outcome, "timeout", "the start queued behind the repo lock instead of returning from the pre-check");
    assert.equal(typeof outcome === "object" && outcome.outcome, "already-active");
    assert.equal(typeof outcome === "object" && outcome.processKey, "9501");
  } finally {
    holder.release();
    await holder.held;
  }
});

test("the under-lock re-check still refuses when a concurrent change wins the race after the pre-check", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  // The PR run is settled at pre-check time, so the start passes the lock-free pre-check and queues.
  seedPr(db, "o/r#88", "abandoned", "p9");
  db.prepare(`UPDATE feature_runs SET status='failed', process_key='9401', pr_key='o/r#88' WHERE feature_key='o/r#4'`).run();
  const holder = holdRepoLock("o/r", "fake-racing-holder");
  const pending = withHermeticGithub(() => startFeature(data, restartEngine("9402"), RESTART_ISSUE, "main", false, false).then(() => {}));
  await new Promise((r) => setTimeout(r, 20));
  // A concurrent re-enrollment wins the race while the start waits for the lock.
  db.prepare(`UPDATE pull_requests SET status='waiting_merge' WHERE pr_key='o/r#88'`).run();
  holder.release();
  await holder.held;
  await assert.rejects(pending, (e: unknown) => e instanceof FeatureStartRefusedError && /still in flight/.test(e.message));
});

test("a slow per-repo lock wait is reported with repo, caller, wait and holder", async () => {
  const warnings: RepoLockWaitWarning[] = [];
  configureRepoLockWaitWarning({ thresholdMs: 20, sink: (w) => warnings.push(w) });
  try {
    const holder = holdRepoLock("O/Slow", "holder-label");
    const waiter = withRepoLock("o/slow", async () => "ok", "waiter-label");
    await new Promise((r) => setTimeout(r, 60));
    holder.release();
    assert.equal(await waiter, "ok");
    await holder.held;
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.repo, "o/slow");
    assert.equal(warnings[0]?.label, "waiter-label");
    assert.equal(warnings[0]?.holder, "holder-label");
    assert.ok((warnings[0]?.waitMs ?? 0) >= 20);
    // A fast acquisition is not reported.
    await withRepoLock("o/slow", async () => {}, "fast");
    assert.equal(warnings.length, 1);
  } finally {
    configureRepoLockWaitWarning();
  }
});

test("tryRepoLock forwards its caller label, so a start queued behind reconciliation names the holder", async () => {
  const warnings: RepoLockWaitWarning[] = [];
  configureRepoLockWaitWarning({ thresholdMs: 20, sink: (w) => warnings.push(w) });
  try {
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const held = tryRepoLock("o/try-label", () => gate, "reconcile");
    const waiter = withRepoLock("o/try-label", async () => "ok", "start-feature");
    await new Promise((r) => setTimeout(r, 60));
    release();
    assert.equal(await waiter, "ok");
    await held;
    assert.equal(warnings[0]?.holder, "reconcile");
  } finally {
    configureRepoLockWaitWarning();
  }
});

test("unscoped liveness (issue claims) keeps a feature with a cross-repo in-flight PR live; repo-scoped does not", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  seedPr(db, "x/y#88", "waiting_merge", "p9");
  db.prepare(`UPDATE feature_runs SET process_key='9301', pr_key='x/y#88' WHERE feature_key='o/r#4'`).run();
  const { engine } = fakeEngine();
  const deps = repoLockDeps(data, engine);
  assert.notEqual(await deps.liveness("o/r#4"), "ended", "a claim is not a per-repo hold: the in-flight PR keeps the run live");
  assert.equal(await deps.liveness("o/r#4", "x/y"), await deps.liveness("o/r#4"), "the PR's own repo agrees with the unscoped view");
});

test("PR#1613: clearRollbackPending is an atomic fence — a stale value never wipes a newer intent", async () => {
  const { clearRollbackPending } = await import("./prSubmit.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#86", "converged", "p1");
  db.prepare(`UPDATE pull_requests SET rollback_pending_key='creating' WHERE pr_key='o/r#86'`).run();
  await clearRollbackPending(data, "o/r#86", "m-old");
  assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#86'`).get()?.rollback_pending_key, "creating");
  await clearRollbackPending(data, "o/r#86", "m-old", "creating");
  assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#86'`).get()?.rollback_pending_key, null);
});

test("PR#1613: a confirmed rollback clears the attempt's still-unnamed `creating` intent, unblocking the next start", async () => {
  const { startMerge } = await import("./prSubmit.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#87", "converged", "p1");
  let created = 0;
  let failNext = true;
  const failing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop === "table")
        return (name: string, key: string) => {
          const t = target.table(name, key);
          if (name !== "pull_requests") return t;
          return new Proxy(t, {
            get(tt, p, r) {
              const v = Reflect.get(tt, p, r);
              if (p !== "update" || typeof v !== "function") return v;
              // The key-naming write fails, so the intent stays `creating`.
              return (k: unknown, patch: { rollback_pending_key?: unknown }) =>
                failNext && patch?.rollback_pending_key === "m1" ? Promise.reject(new Error("name boom")) : v.call(tt, k, patch);
            },
          });
        };
      if (prop !== "open") return Reflect.get(target, prop, recv);
      return () => {
        const h = target.open();
        return new Proxy(h, {
          get(t, p, r) {
            if (p === "tx" && failNext) return () => Promise.reject(new Error("tx boom"));
            return Reflect.get(t, p, r);
          },
        });
      };
    },
  });
  const engine = {
    createInstance: async () => ({ processInstanceKey: `m${++created}` }),
    cancelInstance: async () => {},
  } as unknown as EngineClient;
  const pr = { repo: "o/r", number: 87, url: "https://github.com/o/r/pull/87", prKey: "o/r#87", round: 1 };
  await withHermeticGithub(async () => {
    await assert.rejects(startMerge(failing, engine, pr));
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#87'`).get()?.rollback_pending_key, null);
    failNext = false;
    await startMerge(failing, engine, pr);
  });
  assert.equal(created, 2);
});

test("PR#1613: the rollback pass re-reads under the repo locks and never cancels a successor published after its snapshot", async () => {
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#88", "converged", "p1");
  db.prepare(`UPDATE pull_requests SET rollback_pending_key='m1' WHERE pr_key='o/r#88'`).run();
  const racing = new Proxy(data, {
    get(target, prop, recv) {
      if (prop !== "open") return Reflect.get(target, prop, recv);
      return () => {
        const h = target.open();
        return new Proxy(h, {
          get(t, p, r) {
            if (p === "query")
              return async (sql: string, params: unknown[]) => {
                const rows = await t.query(sql, params as never);
                // The handoff publishes m1 right after the pass's snapshot.
                if (/rollback_pending_key" IS NOT NULL/.test(sql))
                  db.prepare(`UPDATE pull_requests SET process_key='m1', rollback_pending_key=NULL WHERE pr_key='o/r#88'`).run();
                return rows;
              };
            return Reflect.get(t, p, r);
          },
        });
      };
    },
  });
  const cancelled: string[] = [];
  const engine = {
    cancelInstance: async ({ processInstanceKey }: { processInstanceKey: string }) => {
      cancelled.push(processInstanceKey);
    },
  } as unknown as EngineClient;
  await retryPendingRollbacks(racing, engine);
  assert.deepEqual(cancelled, []);
  assert.equal(db.prepare(`SELECT process_key FROM pull_requests WHERE pr_key='o/r#88'`).get()?.process_key, "m1");
});

test("PR#1613: an ambiguous createInstance failure keeps the creating intent and is unconfirmed; a confirmed 4xx clears it", async () => {
  const { startMerge, MergeRollbackUnconfirmedError, ROLLBACK_PENDING_CREATING, isConfirmedCreateRejection } = await import("./prSubmit.ts");
  assert.equal(isConfirmedCreateRejection(Object.assign(new Error("bad"), { status: 400 })), true);
  for (const e of [new Error("socket hang up"), Object.assign(new Error("x"), { status: 503 }), Object.assign(new Error("x"), { status: 408 })]) {
    assert.equal(isConfirmedCreateRejection(e), false);
  }
  const pr = { repo: "o/r", number: 86, url: "https://github.com/o/r/pull/86", prKey: "o/r#86", round: 1 };
  {
    const { data, db } = fresh();
    seedPr(db, "o/r#86", "converged", "p1");
    const engine = { createInstance: async () => { throw new Error("response lost after commit"); } } as unknown as EngineClient;
    await withHermeticGithub(async () => {
      await assert.rejects(startMerge(data, engine, pr), MergeRollbackUnconfirmedError);
    });
    assert.match(String(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#86'`).get()?.rollback_pending_key), new RegExp(`^${ROLLBACK_PENDING_CREATING}:`));
  }
  {
    const { data, db } = fresh();
    seedPr(db, "o/r#86", "converged", "p1");
    const engine = { createInstance: async () => { throw Object.assign(new Error("invalid"), { status: 400 }); } } as unknown as EngineClient;
    await withHermeticGithub(async () => {
      await assert.rejects(startMerge(data, engine, pr), (e: unknown) => !(e instanceof MergeRollbackUnconfirmedError));
    });
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#86'`).get()?.rollback_pending_key ?? null, null);
  }
});

test("PR#1613: handoff fields commit atomically with the new owner", async () => {
  const { startMerge } = await import("./prSubmit.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#87", "converging", "p1");
  const engine = { createInstance: async () => ({ processInstanceKey: "m9" }) } as unknown as EngineClient;
  const pr = { repo: "o/r", number: 87, url: "https://github.com/o/r/pull/87", prKey: "o/r#87", round: 3 };
  await withHermeticGithub(async () => {
    await startMerge(data, engine, pr, undefined, { status: "waiting_deps", current_round: 3 });
  });
  const row = db.prepare(`SELECT status, process_key, current_round FROM pull_requests WHERE pr_key='o/r#87'`).get();
  assert.equal(row?.status, "waiting_deps");
  assert.equal(row?.process_key, "m9");
  assert.equal(row?.current_round, 3);
});

// Issue #1963: an engine create that the merge loop recorded as an intent resolves without an operator.
function taggedEngine() {
  const instances = new Map<string, { vars: Record<string, unknown>; state: string }>();
  let n = 0;
  const behaviour: { next: "ok" | "disk" | "timeout-created" | "timeout-lost" } = { next: "ok" };
  const incidents: { incidentKey: string; processInstanceKey: string; elementId: string; jobKey: string; errorType: string; state: string }[] = [];
  const revived: string[] = [];
  const engine = {
    searchIncidents: async ({ processInstanceKey }: { processInstanceKey?: string }) =>
      incidents.filter((i) => i.state === "ACTIVE" && (processInstanceKey === undefined || i.processInstanceKey === processInstanceKey)),
    updateJobRetries: async ({ jobKey }: { jobKey: string }) => {
      revived.push(`retries:${jobKey}`);
    },
    resolveIncident: async ({ incidentKey }: { incidentKey: string }) => {
      for (const i of incidents) if (i.incidentKey === incidentKey) i.state = "RESOLVED";
      revived.push(`resolved:${incidentKey}`);
    },
    createInstance: async ({ variables }: { variables: Record<string, unknown> }) => {
      const mode = behaviour.next;
      behaviour.next = "ok";
      if (mode === "disk")
        throw Object.assign(new Error("Internal Server Error"), { status: 500, title: "RESOURCE_EXHAUSTED", detail: "Expected to handle the request, but the broker is out of disk space" });
      if (mode === "timeout-lost") throw new Error("The operation was aborted due to timeout");
      const key = `m${++n}`;
      instances.set(key, { vars: variables, state: "ACTIVE" });
      if (mode === "timeout-created") throw new Error("The operation was aborted due to timeout");
      return { processInstanceKey: key };
    },
    cancelInstance: async ({ processInstanceKey }: { processInstanceKey: string }) => {
      const i = instances.get(processInstanceKey);
      if (i) i.state = "TERMINATED";
    },
    // The engine cannot serve a value-filtered or instance-less variable search from an index (it scans
    // the whole store): the stub fails any such call, so the create-tag lookup must stay bounded.
    searchVariables: async (q: { processInstanceKey?: string; name?: string; value?: unknown }) => {
      if (q.processInstanceKey === undefined || q.value !== undefined) throw new Error(`unbounded variable search: ${JSON.stringify(q)}`);
      const i = instances.get(q.processInstanceKey);
      const name = String(q.name);
      return i && name in i.vars ? [{ name, value: JSON.stringify(i.vars[name]), processInstanceKey: q.processInstanceKey, scopeKey: q.processInstanceKey, variableKey: `${q.processInstanceKey}-${name}`, isTruncated: false }] : [];
    },
    searchProcessInstancesPage: async ({ filter, page }: { filter: { processDefinitionId?: string; state?: string; startDate?: unknown }; page?: { limit?: number; after?: string } }) => {
      if (filter.processDefinitionId !== "merge-loop" || (filter.state === undefined && filter.startDate === undefined)) throw new Error(`unbounded instance search: ${JSON.stringify(filter)}`);
      const all = [...instances.entries()].filter(([, i]) => filter.state === undefined || i.state === filter.state);
      const from = page?.after ? Number(page.after) : 0;
      const limit = page?.limit ?? 100;
      const items = all.slice(from, from + limit).map(([k, i]) => ({ processInstanceKey: k, state: i.state, processDefinitionId: "merge-loop" }));
      return { items, page: { totalItems: all.length, hasMoreTotalItems: false, startCursor: null, endCursor: String(from + items.length) } };
    },
    searchProcessInstances: async ({ processInstanceKeys }: { processInstanceKeys: string[] }) =>
      processInstanceKeys.flatMap((k) => {
        const i = instances.get(k);
        return i ? [{ processInstanceKey: k, state: i.state, processDefinitionId: "merge-loop" }] : [];
      }),
  };
  const active = () => [...instances.entries()].filter(([, i]) => i.state === "ACTIVE").map(([k]) => k);
  return { engine: engine as unknown as EngineClient, behaviour, active, incidents, revived };
}

test("issue #1963: classifyCreateFailure treats backpressure and disk-pressure refusals as confirmed, timeouts and plain 5xx as ambiguous", async () => {
  const { classifyCreateFailure, describeCreateFailure } = await import("./engineCreate.ts");
  assert.equal(classifyCreateFailure(Object.assign(new Error("x"), { status: 429 })), "refused-backpressure");
  assert.equal(classifyCreateFailure(Object.assign(new Error("x"), { status: 503, title: "RESOURCE_EXHAUSTED" })), "refused-backpressure");
  assert.equal(classifyCreateFailure(Object.assign(new Error("x"), { status: 500, detail: "RESOURCE_EXHAUSTED: out of disk space" })), "refused-backpressure");
  assert.equal(classifyCreateFailure(new Error("wrapped", { cause: Object.assign(new Error("x"), { status: 503, title: "RESOURCE_EXHAUSTED" }) })), "refused-backpressure");
  assert.equal(classifyCreateFailure(Object.assign(new Error("x"), { status: 400 })), "refused");
  for (const e of [new Error("timeout"), Object.assign(new Error("x"), { status: 503 }), Object.assign(new Error("x"), { status: 500 }), Object.assign(new Error("x"), { status: 408 }), Object.assign(new Error("x"), { status: 409 })])
    assert.equal(classifyCreateFailure(e), "ambiguous");
  assert.match(describeCreateFailure(Object.assign(new Error("boom"), { status: 500, title: "RESOURCE_EXHAUSTED", detail: "disk" })), /status=500 title=RESOURCE_EXHAUSTED detail=disk/);
});

test("issue #1963: a disk-pressure refusal clears the intent and retries later without a retry spent; the merge loop then starts with no operator", async () => {
  const { startMerge } = await import("./prSubmit.ts");
  const { EngineBackpressureError } = await import("./engineCreate.ts");
  const { isRetryLaterError } = await import("@nanobpm/urban");
  const { data, db } = fresh();
  seedPr(db, "o/r#90", "converged", "p1");
  const { engine, behaviour, active } = taggedEngine();
  const pr = { repo: "o/r", number: 90, url: "https://github.com/o/r/pull/90", prKey: "o/r#90", round: 1 };
  await withHermeticGithub(async () => {
    behaviour.next = "disk";
    await assert.rejects(startMerge(data, engine, pr), (e: unknown) => e instanceof EngineBackpressureError && isRetryLaterError(e));
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#90'`).get()?.rollback_pending_key ?? null, null);
    const { mergeProcessKey } = await startMerge(data, engine, pr);
    assert.equal(mergeProcessKey, "m1");
  });
  assert.deepEqual(active(), ["m1"]);
});

test("issue #1963: a create that times out but exists is found by its tag and exactly one merge loop runs", async () => {
  const { startMerge, MergeRollbackUnconfirmedError } = await import("./prSubmit.ts");
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#91", "converged", "p1");
  const { engine, behaviour, active } = taggedEngine();
  const pr = { repo: "o/r", number: 91, url: "https://github.com/o/r/pull/91", prKey: "o/r#91", round: 1 };
  await withHermeticGithub(async () => {
    behaviour.next = "timeout-created";
    await assert.rejects(startMerge(data, engine, pr), MergeRollbackUnconfirmedError);
    await assert.rejects(startMerge(data, engine, pr), MergeRollbackUnconfirmedError);
    await retryPendingRollbacks(data, engine);
    assert.equal(db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#91'`).get()?.rollback_pending_key ?? null, null);
    const { mergeProcessKey } = await startMerge(data, engine, pr);
    assert.equal(mergeProcessKey, "m2");
  });
  assert.deepEqual(active(), ["m2"], "the untracked create was cancelled; exactly one merge loop runs");
});

test("issue #1963: a create that times out and never existed is cleared after the settle window and the PR recovers", async () => {
  const { startMerge, MergeRollbackUnconfirmedError } = await import("./prSubmit.ts");
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  const { CREATE_TAG_SETTLE_MS } = await import("./engineCreate.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#92", "converged", "p1");
  const { engine, behaviour, active } = taggedEngine();
  const pr = { repo: "o/r", number: 92, url: "https://github.com/o/r/pull/92", prKey: "o/r#92", round: 1 };
  await withHermeticGithub(async () => {
    behaviour.next = "timeout-lost";
    await assert.rejects(startMerge(data, engine, pr), MergeRollbackUnconfirmedError);
    const pending = () => db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#92'`).get()?.rollback_pending_key ?? null;
    await retryPendingRollbacks(data, engine);
    assert.notEqual(pending(), null, "an early absence may be read-model lag: keep the intent");
    await retryPendingRollbacks(data, engine, () => Date.now() + CREATE_TAG_SETTLE_MS + 1);
    assert.equal(pending(), null);
    const { mergeProcessKey } = await startMerge(data, engine, pr);
    assert.equal(mergeProcessKey, "m1");
  });
  assert.deepEqual(active(), ["m1"]);
});

test("issue #1963: a legacy bare creating intent is stamped, then resolved by the PR's merge-loop search", async () => {
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  const { CREATE_TAG_SETTLE_MS } = await import("./engineCreate.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#93", "converged", "p1");
  db.prepare(`UPDATE pull_requests SET rollback_pending_key='creating' WHERE pr_key='o/r#93'`).run();
  const { engine } = taggedEngine();
  const pending = () => db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#93'`).get()?.rollback_pending_key ?? null;
  await retryPendingRollbacks(data, engine);
  assert.match(String(pending()), /^creating:legacy:\d+$/);
  await retryPendingRollbacks(data, engine, () => Date.now() + CREATE_TAG_SETTLE_MS + 1);
  assert.equal(pending(), null);
});

test("issue #1963: resolving a legacy intent revives the owner's exhausted finalize incident, never a superseded run's", async () => {
  const { retryPendingRollbacks, FINALIZE_ELEMENT_ID } = await import("./prTermination.ts");
  const { CREATE_TAG_SETTLE_MS } = await import("./engineCreate.ts");
  const { data, db } = fresh();
  seedPr(db, "o/r#94", "converged", "p1");
  db.prepare(`UPDATE pull_requests SET rollback_pending_key='creating' WHERE pr_key='o/r#94'`).run();
  const { engine, incidents, revived } = taggedEngine();
  incidents.push(
    { incidentKey: "i1", processInstanceKey: "p1", elementId: FINALIZE_ELEMENT_ID, jobKey: "j1", errorType: "JOB_NO_RETRIES", state: "ACTIVE" },
    { incidentKey: "i2", processInstanceKey: "p0", elementId: FINALIZE_ELEMENT_ID, jobKey: "j0", errorType: "JOB_NO_RETRIES", state: "ACTIVE" },
    { incidentKey: "i3", processInstanceKey: "p1", elementId: "other", jobKey: "j3", errorType: "JOB_NO_RETRIES", state: "ACTIVE" },
  );
  await retryPendingRollbacks(data, engine);
  assert.deepEqual(revived, [], "nothing is revived while the intent is unresolved");
  await retryPendingRollbacks(data, engine, () => Date.now() + CREATE_TAG_SETTLE_MS + 1);
  assert.deepEqual(revived, ["retries:j1", "resolved:i1"]);
});

test("issue #1963: a failed finalize revival keeps the intent, and a healthy later pass revives and clears it", async () => {
  const { retryPendingRollbacks, FINALIZE_ELEMENT_ID } = await import("./prTermination.ts");
  const { CREATE_TAG_SETTLE_MS } = await import("./engineCreate.ts");
  for (const failing of ["searchIncidents", "updateJobRetries", "resolveIncident"] as const) {
    const { data, db } = fresh();
    seedPr(db, "o/r#95", "converged", "p1");
    db.prepare(`UPDATE pull_requests SET rollback_pending_key='creating:legacy:1' WHERE pr_key='o/r#95'`).run();
    const { engine, incidents, revived } = taggedEngine();
    incidents.push({ incidentKey: "i1", processInstanceKey: "p1", elementId: FINALIZE_ELEMENT_ID, jobKey: "j1", errorType: "JOB_NO_RETRIES", state: "ACTIVE" });
    const e = engine as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const real = e[failing];
    e[failing] = async () => {
      throw new Error("engine unavailable");
    };
    const later = () => Date.now() + CREATE_TAG_SETTLE_MS + 1;
    const pending = () => db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#95'`).get()?.rollback_pending_key ?? null;
    await retryPendingRollbacks(data, engine, later);
    assert.notEqual(pending(), null, `${failing} failure keeps the pending revival`);
    e[failing] = real;
    await retryPendingRollbacks(data, engine, later);
    assert.equal(pending(), null);
    assert.ok(revived.includes("resolved:i1"), `${failing}: revived on the healthy pass`);
  }
});

test("issue #1963: a rejected rollback cancel with a terminal readback counts as cleaned up; a non-terminal one keeps the marker", async () => {
  const { retryPendingRollbacks } = await import("./prTermination.ts");
  for (const [state, cleared] of [["TERMINATED", true], ["COMPLETED", true], ["ACTIVE", false]] as const) {
    const { data, db } = fresh();
    seedPr(db, "o/r#96", "converged", "p1");
    db.prepare(`UPDATE pull_requests SET rollback_pending_key='m7' WHERE pr_key='o/r#96'`).run();
    const engine = {
      cancelInstance: async () => {
        throw new Error("response lost");
      },
      searchProcessInstances: async () => [{ processInstanceKey: "m7", state, processDefinitionId: "merge-loop" }],
    } as unknown as EngineClient;
    await retryPendingRollbacks(data, engine);
    const pending = db.prepare(`SELECT rollback_pending_key FROM pull_requests WHERE pr_key='o/r#96'`).get()?.rollback_pending_key ?? null;
    assert.equal(pending === null, cleared, state);
  }
});

test("issue #1963: findTaggedInstances walks every instance page, reads one variable per instance, and a truncated walk is never absence", async () => {
  const { findTaggedInstances } = await import("./engineCreate.ts");
  const vars = new Map<string, string>();
  for (let k = 0; k < 250; k++) vars.set(`k${k}`, JSON.stringify(k === 237 ? "tag-x" : `tag-${k}`));
  const keys = [...vars.keys()];
  const varQueries: Array<Record<string, unknown>> = [];
  const make = (stuck: boolean) =>
    ({
      searchProcessInstancesPage: async ({ page }: { page?: { limit?: number; after?: string } }) => {
        const from = page?.after ? Number(page.after) : 0;
        const items = keys.slice(from, from + (page?.limit ?? 100)).map((k) => ({ processInstanceKey: k, state: "ACTIVE", processDefinitionId: "merge-loop" }));
        return { items, page: { totalItems: keys.length, hasMoreTotalItems: false, startCursor: null, endCursor: stuck ? "0" : String(from + items.length) } };
      },
      searchVariables: async (q: Record<string, unknown>) => {
        varQueries.push(q);
        if (q.processInstanceKey === undefined || "value" in q) throw new Error("unbounded variable search");
        const k = String(q.processInstanceKey);
        return [{ name: String(q.name), value: vars.get(k), processInstanceKey: k, scopeKey: k, variableKey: k, isTruncated: false }];
      },
    }) as unknown as EngineClient;
  assert.deepEqual(await findTaggedInstances(make(false), { processDefinitionId: "merge-loop", startedAfterMs: Date.now() }, "mergeCreateTag", "tag-x"), ["k237"]);
  assert.ok(varQueries.every((q) => q.processInstanceKey !== undefined && !("value" in q)), "every variable read is keyed by instance and never filtered by value");
  assert.equal(await findTaggedInstances(make(true), { processDefinitionId: "merge-loop", startedAfterMs: null }, "prKey", "o/r#1"), undefined, "a non-advancing walk cannot prove absence");
});

// Issue #2099: a queue landing is recorded by `pr.mark-merged` (base row + merge verification) with no
// `merged` row in `merges`, so the `queued` row read as outstanding forever and the merged run stayed a holder.
function seedQueued(db: DatabaseSync, prKey: string, outcome = "queued") {
  db.prepare(`INSERT INTO merges(pr_key,outcome,method,detail,at) VALUES(?,?,'queue','d',?)`).run(prKey, outcome, NOW);
}
function seedQueueLanded(db: DatabaseSync, prKey: string) {
  seedPr(db, prKey, "merged");
  db.prepare(`UPDATE pull_requests SET merged_at=? WHERE pr_key=?`).run(NOW, prKey);
  seedQueued(db, prKey);
}

test("issue #2099: pr.mark-merged on a queue-landed PR releases its lock row and grants the exclusive waiter", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#50", "merging", "p50");
  seedQueued(db, "o/r#50");
  seedRun(db, "o/r#9", "running");
  seedLock(db, "o/r", "o/r#50", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#9", "exclusive", "queued", "2");
  const { engine, published } = fakeEngine();
  const app = { data, engine, log: { info() {}, warn() {}, error() {} } };
  const mark = makeMarkMerged(async () => true, {}, { closingIssues: async () => [] });
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app doubles
  await mark({ variables: { prKey: "o/r#50" } } as any, app as any);
  assert.deepEqual(locks(db).map((l) => [l.run_key, l.state]), [["o/r#9", "held"]]);
  assert.ok(published.some((m) => m.name === LOCK_GRANTED_MESSAGE && m.correlationKey === "o/r#9"));
});

test("issue #2099: the reconciler clears already leaked rows of queue-landed PRs, PR-keyed and feature-keyed", async () => {
  const { data, db } = fresh();
  for (const k of ["o/r#50", "o/r#51"]) seedQueueLanded(db, k);
  seedRun(db, "o/r#5", "merged", "o/r#51");
  seedLock(db, "o/r", "o/r#50", "shared", "held", "1");
  seedLock(db, "o/r", "o/r#5", "shared", "held", "1");
  const { engine } = fakeEngine();
  // The landing is not verified against GitHub yet: kept.
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
  // The poller's existing verification pass confirms it; the next reconcile clears both.
  await healFalseMerges(data, async () => "merged", { lastChecked: new Map() });
  const released = (await reconcileRepoLocks(repoLockDeps(data, engine))).released.map((r) => r.runKey).sort();
  assert.deepEqual(released, ["o/r#5", "o/r#50"]);
});

test("issue #2099: a queue-landed PR and its feature with no lock row are not implicit holders", async () => {
  const { data, db } = fresh();
  seedQueueLanded(db, "o/r#51");
  seedRun(db, "o/r#5", "merged", "o/r#51");
  assert.notDeepEqual(await implicitHolders(data, "o/r"), []);
  await recordMergeVerified(data, "o/r#51", NOW);
  assert.deepEqual(await implicitHolders(data, "o/r"), []);
});

test("issue #2099: startFeature re-runs an issue whose earlier PR landed through the queue", async () => {
  const { data, db } = fresh();
  seedQueueLanded(db, "o/r#88");
  await recordMergeVerified(data, "o/r#88", NOW);
  seedRun(db, "o/r#4", "merged", "o/r#88");
  db.prepare(`UPDATE feature_runs SET process_key='9301' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "o/r#4", "shared", "held", "1");
  // An operator's release left the PR's own row as a tombstone (the reported state).
  seedLock(db, "o/r", "o/r#88", "shared", "released", "1");
  await withHermeticGithub(() => startFeature(data, restartEngine("9302"), RESTART_ISSUE, "main", false, false).then(() => {}));
  const run = db.prepare(`SELECT process_key FROM feature_runs WHERE feature_key='o/r#4'`).get() as { process_key: string };
  assert.equal(run.process_key, "9302");
});

test("issue #2099: a verified merge never releases a run whose loop is still active", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#50", "merging", "p50");
  seedQueued(db, "o/r#50");
  db.prepare(`INSERT INTO merges(pr_key,outcome,method,detail,at) VALUES('o/r#50','merged','queue','d',?)`).run(NOW);
  await recordMergeVerified(data, "o/r#50", NOW);
  seedLock(db, "o/r", "o/r#50", "shared", "held", "1");
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
});

test("issue #2099: a cancelled run's queue entry is settled from GitHub: merged or closed releases, open or unknown keeps", async () => {
  const { data, db } = fresh();
  const landing = { 60: "merged", 61: "closed", 62: "open", 63: null } as const;
  for (const n of [60, 61, 62, 63]) {
    seedPr(db, `o/r#${n}`, "abandoned");
    seedQueued(db, `o/r#${n}`);
    seedLock(db, "o/r", `o/r#${n}`, "shared", "held", "1");
  }
  // An active loop owns its own entry: never read here.
  seedPr(db, "o/r#64", "queued", "p64");
  seedQueued(db, "o/r#64");
  const reads: number[] = [];
  const read = async (_repo: string, n: number) => {
    reads.push(n);
    return landing[n as keyof typeof landing];
  };
  const lastChecked = new Map<string, number>();
  assert.deepEqual(await settleEndedQueueEntries(data, read, { lastChecked, nowMs: 1000 }), ["o/r#60", "o/r#61"]);
  assert.deepEqual(reads, [60, 61, 62, 63]);
  const { engine } = fakeEngine();
  const released = (await reconcileRepoLocks(repoLockDeps(data, engine))).released.map((r) => r.runKey).sort();
  assert.deepEqual(released, ["o/r#60", "o/r#61"]);
  // Throttled: the unsettled ones are not re-read straight away, but are later.
  await settleEndedQueueEntries(data, read, { lastChecked, nowMs: 2000 });
  assert.equal(reads.length, 4);
  await settleEndedQueueEntries(data, read, { lastChecked, nowMs: 1000 + 3600_000 });
  assert.deepEqual(reads.slice(4), [62, 63]);
});

test("issue #2099: settling a closed PR never clears an enqueue recorded during the GitHub read", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#61", "abandoned");
  seedQueued(db, "o/r#61");
  seedLock(db, "o/r", "o/r#61", "shared", "held", "1");
  await settleEndedQueueEntries(data, async () => (seedQueued(db, "o/r#61"), "closed"), { lastChecked: new Map() });
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
});

test("issue #2099: more candidates than the per-pass cap never starve a later PR", async () => {
  const { data, db } = fresh();
  for (const n of [70, 71, 72]) {
    seedPr(db, `o/r#${n}`, "abandoned");
    seedQueued(db, `o/r#${n}`);
  }
  const reads: number[] = [];
  const read = async (_repo: string, n: number): Promise<PrLanding> => {
    reads.push(n);
    return n === 72 ? "merged" : "open";
  };
  const opts = { lastChecked: new Map<string, number>(), recheckMs: 1000, maxPerPass: 2 };
  // Every pass runs after the recheck window, so the earlier, still-open PRs are due again each time.
  assert.deepEqual(await settleEndedQueueEntries(data, read, { ...opts, nowMs: 10_000 }), []);
  assert.deepEqual(await settleEndedQueueEntries(data, read, { ...opts, nowMs: 20_000 }), ["o/r#72"]);
  await settleEndedQueueEntries(data, read, { ...opts, nowMs: 30_000 });
  // Never-checked first, then least recently checked.
  assert.deepEqual(reads, [70, 71, 72, 70, 71, 70]);
});

/** Another handler's transaction on the shared connection, suspended after `body` until `rollback()`. */
function suspendedTx(data: DataLayer, body: () => void) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const done = serialTx(data.open(), async () => {
    body();
    await gate;
    throw new Error("rolled back");
  }).catch(() => undefined);
  return { rollback: () => (release(), done) };
}
const nextTick = () => new Promise<void>((r) => setImmediate(r));

test("issue #2099: a rolled-back enqueue's reused id never lets a stale close clear the newer enqueue", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#61", "abandoned");
  seedQueued(db, "o/r#61");
  const maxId = () => (db.prepare(`SELECT MAX(id) AS id FROM merges`).get() as { id: number }).id;
  let uncommitted = 0;
  const other = suspendedTx(data, () => {
    seedQueued(db, "o/r#61");
    uncommitted = maxId();
  });
  await nextTick();
  const settling = settleEndedQueueEntries(
    data,
    async () => {
      await other.rollback();
      seedQueued(db, "o/r#61");
      assert.equal(maxId(), uncommitted, "the new enqueue reuses the rolled-back id");
      return "closed";
    },
    { lastChecked: new Map() },
  );
  await nextTick();
  await other.rollback();
  await settling;
  assert.deepEqual([...(await queuedPrKeys(data, ["o/r#61"]))], ["o/r#61"]);
});

for (const landing of ["merged", "closed"] as const) {
  test(`issue #2099: settling a ${landing} PR is never rolled back with another handler's transaction`, async () => {
    const { data, db } = fresh();
    seedPr(db, "o/r#61", "abandoned");
    seedQueued(db, "o/r#61");
    let other: ReturnType<typeof suspendedTx> | undefined;
    const settling = settleEndedQueueEntries(
      data,
      async () => {
        other = suspendedTx(data, () => {});
        await nextTick();
        return landing;
      },
      { lastChecked: new Map() },
    );
    while (other === undefined) await nextTick();
    await nextTick();
    await nextTick();
    await other.rollback();
    assert.deepEqual(await settling, ["o/r#61"]);
    assert.deepEqual([...(await queuedPrKeys(data, ["o/r#61"]))], []);
  });
}
