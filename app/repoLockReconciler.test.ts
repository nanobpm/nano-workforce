import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { EngineClient } from "@nanobpm/urban";
import { memDataFor } from "../test/worldDb.ts";
import { startFeature } from "./feature.ts";
import { submitPr } from "./service.ts";
import { coalesceLockRows } from "./repoLockRows.ts";
import {
  isLockFenced,
  isRepoLockFenced,
  LOCK_GRANTED_MESSAGE,
  legacyHolders,
  prLockLiveness, rebindRepoLocks, rebindRepoLocksIn, reconcileRepoLocks, releaseRepoLocksOf, repoLockDeps, tryRepoAdmission, withLockFence, withRepoAdmission } from "./repoLockReconciler.ts";

const NOW = "2026-12-16T00:00:00Z";

function fresh() {
  const files = readdirSync(fileURLToPath(new URL("../db/migrations", import.meta.url)))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  return memDataFor(files);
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
  return db.prepare(`SELECT run_key, state FROM repo_locks ORDER BY run_key`).all();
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
  assert.deepEqual(r1.legacy, { "o/r": ["o/r#10"] });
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

test("a run with a lock row is counted once, under any of its identities (feature, PR, process key)", () => {
  const rows = [{ repo: "o/r", runKey: "pr:o/r#7", mode: "shared" as const, state: "held" as const, requestedAt: "1" }];
  assert.deepEqual(legacyHolders(rows, [{ key: "o/r#3", ids: ["o/r#3", "pr:o/r#7", "123"] }, { key: "o/r#4", ids: ["o/r#4"] }]), ["o/r#4"]);
});

test("a feature run and its own PR count as one legacy holder; an unowned PR run counts too", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#3", "converging", "o/r#77");
  seedPr(db, "o/r#77", "converging", "555");
  seedPr(db, "o/r#88", "converging");
  const { engine } = fakeEngine();
  const holders = await repoLockDeps(data, engine).inFlight("o/r");
  assert.deepEqual(
    holders.map((h) => h.key),
    ["o/r#3", "o/r#88"],
  );
  // A lock row under the PR loop's process key (a new-version cell of an old run) is the same run.
  const rows = [{ repo: "o/r", runKey: "555", mode: "shared" as const, state: "held" as const, requestedAt: "1" }];
  assert.deepEqual(legacyHolders(rows, holders), ["o/r#88"]);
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

test("a grant whose row moved meanwhile is not published", async () => {
  const published: string[] = [];
  const r = await reconcileRepoLocks({
    locks: async () => [{ repo: "o/r", runKey: "x", mode: "exclusive", state: "queued", requestedAt: "1" }],
    liveness: async () => "live",
    inFlight: async () => [],
    release: async () => true,
    grant: async () => false,
    waitOpen: async () => true,
    publishGranted: async (k) => {
      published.push(k);
    },
    markNotified: async () => {},
  });
  assert.deepEqual(r.granted, []);
  assert.deepEqual(published, []);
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

test("a failed lock-granted publish is replayed on the next pass (no held row left unnotified)", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  let fail = true;
  const published: string[] = [];
  const engine = {
    publishMessage: async (m: { correlationKey: string }) => {
      if (fail) throw new Error("engine down");
      published.push(m.correlationKey);
    },
  } as unknown as EngineClient;
  const r1 = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r1.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
  assert.equal(r1.undelivered.length, 1);
  fail = false;
  const r2 = await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(r2.undelivered, []);
  assert.deepEqual(published, ["o/r#2"]);
  await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(published, ["o/r#2"], "delivered once marked; not re-published");
});

test("a crash between the held CAS and the publish is recovered: held + unnotified is re-published", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#2", "running");
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at) VALUES('o/r','o/r#2','exclusive','held','2','3')`).run();
  const { engine, published } = fakeEngine();
  await reconcileRepoLocks(repoLockDeps(data, engine));
  assert.deepEqual(published, [{ name: LOCK_GRANTED_MESSAGE, correlationKey: "o/r#2" }]);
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
  assert.deepEqual(r.legacy, { "o/r": ["o/r#4"] });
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
  const rows = db.prepare(`SELECT run_key, mode, state, requested_at FROM repo_locks`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ run_key: "o/r#77", mode: "exclusive", state: "held", requested_at: "0" }]);
});

test("rebinding case-variant repo spellings (mixed modes) coalesces into ONE exclusive row", async () => {
  const { data, db } = fresh();
  seedLock(db, "O/R", "p1", "exclusive", "held", "1");
  seedLock(db, "o/r", "o/r#77", "shared", "held", "2");
  seedLock(db, "o/r", "o/r#9", "shared", "queued", "3");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const rows = db.prepare(`SELECT repo, run_key, mode, state FROM repo_locks ORDER BY run_key`).all().map((r) => ({ ...r }));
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
  const rows = db.prepare(`SELECT run_key, mode, state FROM repo_locks`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ run_key: "o/r#77", mode: "exclusive", state: "held" }]);
});

test("rebinding across repos coalesces per repo only", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/a", "p1", "exclusive", "held", "1");
  seedLock(db, "o/b", "o/r#77", "shared", "held", "1");
  await rebindRepoLocks(data, "p1", "o/r#77");
  const rows = db.prepare(`SELECT repo, run_key, mode FROM repo_locks ORDER BY repo`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { repo: "o/a", run_key: "o/r#77", mode: "exclusive" },
    { repo: "o/b", run_key: "o/r#77", mode: "shared" },
  ]);
});

test("an early grant (token not yet at wait-lock) is not published, then delivered once the subscription opens", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#2", "running");
  seedLock(db, "o/r", "o/r#2", "exclusive", "queued", "2");
  const { engine, published } = fakeEngine();
  let open: boolean | null = false;
  const deps = () => ({ ...repoLockDeps(data, engine), waitOpen: async () => open });
  const r1 = await reconcileRepoLocks(deps());
  assert.deepEqual(r1.granted, [{ repo: "o/r", runKey: "o/r#2" }]);
  assert.equal(r1.undelivered.length, 1);
  assert.deepEqual(published, []);
  open = null; // unknown transport: still never published, still pending
  await reconcileRepoLocks(deps());
  assert.deepEqual(published, []);
  open = true;
  await reconcileRepoLocks(deps());
  assert.deepEqual(published, [{ name: LOCK_GRANTED_MESSAGE, correlationKey: "o/r#2" }]);
  await reconcileRepoLocks(deps());
  assert.equal(published.length, 1, "notified once delivered");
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
  assert.deepEqual(r.legacy, { "o/r": ["o/r#4"] });
  // A raise-only opened run (converge=0) is finished: its lock is released.
  setRun(db, "o/r#3", "opened");
  db.prepare(`UPDATE feature_runs SET converge=0 WHERE feature_key='o/r#3'`).run();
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

test("startFeature restart of a converging feature rebinds its lock onto the in-flight PR key", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  seedPr(db, "o/r#88", "waiting_merge", "p9");
  db.prepare(`UPDATE feature_runs SET process_key='9101', pr_key='o/r#88' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "9101", "exclusive", "held", "1");
  await withHermeticGithub(() => startFeature(data, restartEngine("9102"), RESTART_ISSUE, "main", false, false).then(() => {}));
  assert.deepEqual(locks(db).map((l) => [l.run_key, l.state]), [["o/r#88", "held"]]);
  const { engine } = fakeEngine();
  assert.deepEqual((await reconcileRepoLocks(repoLockDeps(data, engine))).released, []);
});

test("startFeature restart of a converging feature rebinds a FEATURE-key exclusive lock onto the PR key", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "converging");
  seedPr(db, "o/r#88", "waiting_merge", "p9");
  db.prepare(`UPDATE feature_runs SET process_key='9201', pr_key='o/r#88' WHERE feature_key='o/r#4'`).run();
  seedLock(db, "o/r", "o/r#4", "exclusive", "held", "1");
  await withHermeticGithub(() => startFeature(data, restartEngine("9202"), RESTART_ISSUE, "main", false, false).then(() => {}));
  const rows = db.prepare(`SELECT run_key, mode, state FROM repo_locks`).all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ run_key: "o/r#88", mode: "exclusive", state: "held" }]);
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
    { repo: "o/r", mode: "shared", state: "held", requested_at: "2", granted_at: "3", notified_at: "4" },
    { repo: "o/r", mode: "exclusive", state: "queued", requested_at: "1", granted_at: null, notified_at: null },
  ]);
  assert.equal(merged.mode, "shared");
  assert.equal(merged.state, "held");
});

test("coalescing queued-only rows keeps the strongest requested mode", () => {
  const merged = coalesceLockRows([
    { repo: "o/r", mode: "shared", state: "queued", requested_at: "2", granted_at: null, notified_at: null },
    { repo: "o/r", mode: "exclusive", state: "queued", requested_at: "1", granted_at: null, notified_at: null },
  ]);
  assert.equal(merged.mode, "exclusive");
  assert.equal(merged.state, "queued");
});

test("startFeature restart of a raise-only opened feature (PR never enrolled) releases its locks", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#4", "opened", "o/r#90");
  db.prepare(`UPDATE feature_runs SET process_key='9301', converge=0 WHERE feature_key='o/r#4'`).run();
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
  assert.deepEqual(r.legacy, { "o/r": [] });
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
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at,notified_at) VALUES('o/r','o/r#5','exclusive','held','1','1','1')`).run();
  const deps = repoLockDeps(data, fakeEngine().engine);
  const [row] = await deps.locks();
  // Reopen lands after the stale `ended` observation: a rebind that reproduces every field.
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at) VALUES('o/r','proc-5','exclusive','held','1')`).run();
  await rebindRepoLocks(data, "proc-5", "o/r#5");
  assert.equal(await deps.release(row), false, "a stale observation must not delete the rebound hold");
  assert.deepEqual(locks(db).map((x) => `${x.run_key}:${x.state}`), ["o/r#5:held"]);
});

test("grant CAS: a queued row coalesced into exclusive after planning is not granted", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "w", "shared", "queued", "2");
  seedLock(db, "o/r", "alias", "exclusive", "queued", "1");
  const deps = repoLockDeps(data, fakeEngine().engine);
  const row = (await deps.locks()).find((r) => r.runKey === "w");
  assert.ok(row);
  await rebindRepoLocks(data, "alias", "w");
  assert.equal(await deps.grant(row, NOW), false);
  assert.deepEqual(locks(db).map((x) => `${x.run_key}:${x.state}`), ["w:queued"]);
});

test("a failed grant CAS stops grant planning for that repo this pass", async () => {
  const tried: string[] = [];
  await reconcileRepoLocks({
    locks: async () => [
      { repo: "o/r", runKey: "a", mode: "shared", state: "queued", requestedAt: "1" },
      { repo: "o/r", runKey: "b", mode: "shared", state: "queued", requestedAt: "2" },
    ],
    liveness: async () => "live",
    inFlight: async () => [],
    release: async () => true,
    grant: async ({ runKey }) => {
      tried.push(runKey);
      return false;
    },
    waitOpen: async () => true,
    publishGranted: async () => {},
    markNotified: async () => {},
  });
  assert.deepEqual(tried, ["a"]);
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
  let outcome = "";
  await withHermeticGithub(async () => {
    outcome = (await startFeature(data, engine, RESTART_ISSUE, "main", false, false)).outcome;
  });
  assert.equal(outcome, "already-active");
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
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at,notified_at) VALUES('o/r','o/r#8','exclusive','held','1','1','1')`).run();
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
  db.prepare(`INSERT INTO repo_locks(repo,run_key,mode,state,requested_at,granted_at,notified_at) VALUES('o/r','o/r#9','exclusive','held','1','1','1')`).run();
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

test("a reopen fenced (and even finished) while the pass awaits inFlight blocks grants from the stale snapshot", async () => {
  const { data, db } = fresh();
  seedLock(db, "o/r", "o/r#9", "exclusive", "queued", "2");
  const { engine } = fakeEngine();
  const base = repoLockDeps(data, engine);
  for (const mode of ["open", "closed"] as const) {
    let release: (() => void) | undefined;
    const deps = {
      ...base,
      inFlight: async (repo: string) => {
        const held = new Promise<void>((res) => {
          release = res;
        });
        const fence = withLockFence(data, repo, ["o/r#80"], () => held);
        if (mode === "closed") {
          release?.();
          await fence;
        }
        return [];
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
  const { startMerge } = await import("./service.ts");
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
    assert.deepEqual(r2.granted, [], "the freshly admitted lockless run blocks the exclusive grant");
  });
  assert.deepEqual(locks(db).map((x) => ({ ...x })), [{ run_key: "o/r#900", state: "queued" }]);
}

test("admission mutex: a first submitPr admission interleaved with a pass blocks the exclusive grant", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  await assertNoGrantAcrossAdmission(db, data, (engine) => submitPr(data, engine, { repo: "o/r", number: 91, url: "https://github.com/o/r/pull/91", prKey: "o/r#91" }), "s91");
});

test("admission mutex: a first startFeature admission interleaved with a pass blocks the exclusive grant", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  const issue = { repo: "o/r", number: 92, url: "https://github.com/o/r/issues/92", planKey: "o/r#92" };
  await assertNoGrantAcrossAdmission(db, data, (engine) => startFeature(data, engine, issue, "main", false, false), "f92");
});

test("admission mutex: a submitPr reopen's pre-fence window (instance created, row still terminal) blocks the grant", async () => {
  const { data, db } = fresh();
  seedPr(db, "o/r#93", "converged", "p1");
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  await assertNoGrantAcrossAdmission(db, data, (engine) => submitPr(data, engine, { repo: "o/r", number: 93, url: "https://github.com/o/r/pull/93", prKey: "o/r#93" }), "p2");
});

test("admission mutex: a case-variant repo spelling shares ONE mutex and blocks the grant", async () => {
  const { data, db } = fresh();
  seedRun(db, "o/r#900", "running");
  seedLock(db, "o/r", "o/r#900", "exclusive", "queued", "1");
  await assertNoGrantAcrossAdmission(db, data, (engine) => submitPr(data, engine, { repo: "O/R", number: 94, url: "https://github.com/O/R/pull/94", prKey: "O/R#94" }), "s94");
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
  assert.deepEqual(r.legacy, { "o/r": ["O/R#1"] });
});

test("withRepoAdmission is re-entrant within one async context (a nested admission never self-deadlocks)", async () => {
  const { withRepoAdmission } = await import("./repoLockRows.ts");
  const out = await withRepoAdmission("o/r", () => withRepoAdmission("O/R", async () => "nested"));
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
  assert.deepEqual(
    (await repoLockDeps(data, engine).inFlight("o/r")).map((h) => h.key).sort(),
    ["o/r#3", "o/r#77"],
  );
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

test("tryRepoAdmission skips a repo whose admission is held by a hung admission (never blocks the poller)", async () => {
  let release: () => void = () => {};
  const hung = withRepoAdmission("o/hung", () => new Promise<void>((r) => { release = r; }));
  let ran = false;
  const out = await tryRepoAdmission("O/Hung", async () => { ran = true; return 1; });
  assert.equal(out, undefined);
  assert.equal(ran, false);
  assert.equal(await tryRepoAdmission("o/free", async () => 2), 2, "a free repo runs");
  release();
  await hung;
  await new Promise((r) => setImmediate(r)); // the chain retires on the settled tail
  assert.equal(await tryRepoAdmission("o/hung", async () => 3), 3, "once released the repo runs again");
});

test("tryRepoAdmission is re-entrant within the holding async context", async () => {
  assert.equal(await withRepoAdmission("o/re", () => tryRepoAdmission("o/re", async () => 7)), 7);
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

