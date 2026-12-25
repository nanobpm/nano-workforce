// The durable repo lock (issue #1315, on #1290): acquire/release against the REAL migrated schema,
// implicit shared "legacy" holders, the waiting_lock park, grant publication and the cancel release.
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { freshData } from "../test/reconcileDb.ts";
import { acquireRepoLock, admitRepoLock, LockOwnerUnpublishedError, invalidateTrackedRunsScan, parkPrRunSharedHold, graphRunKeyOfLock, implicitHolders, isGraphNodeLockKey, releaseGraphRunLocksConfirmed, sweepStrandedGraphLocks, LOCK_GRANTED_MESSAGE, lockModeOf, lockRunKeyOf, liveRepoLocksForProcess, releaseRepoLock, releaseRepoLocksConfirmed, releaseRepoLocksForProcess, reacquireParkedPrRunLock, regrantRepoLocks, scanTrackedRuns, transferRepoLockToPr, withRepoLock, withTrackedRunsScanMemo } from "./repoLockStore.ts";
import { isRetryLaterError } from "@nanobpm/urban/runtime";
import lockReleaseWorker from "../workers/lock-release/worker.ts";
import { serialTx } from "./serialTx.ts";

const REPO = "o/r";

function world() {
  const { data, raw } = freshData();
  // The urban runtime provisions the ADR-0065 tracking VIEWs; model their pass-through branch.
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const published: { name: string; correlationKey?: string }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: engine double — only publishMessage is exercised.
  const engine: any = { publishMessage: async (m: { name: string; correlationKey?: string }) => void published.push(m) };
  return { data, raw, engine, published };
}

function feature(raw: DatabaseSync, key: string, status: string, processKey: string, prKey: string | null = null) {
  raw.prepare(
    `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
     VALUES (?, ?, 1, 'u', 'main', ?, ?, ?, 't', 't')`,
  ).run(key, REPO, status, processKey, prKey);
}
function pr(raw: DatabaseSync, key: string, status: string) {
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES (?, ?, 1, 'u', ?, 't', 't')`).run(key, REPO, status);
}
const statusOf = (raw: DatabaseSync, key: string) =>
  (raw.prepare(`SELECT status FROM feature_runs WHERE feature_key = ?`).get(key) as { status: string }).status;

test("lockModeOf: only the literal `exclusive` is exclusive", () => {
  assertEquals(lockModeOf("exclusive"), "exclusive");
  assertEquals(lockModeOf("shared"), "shared");
  assertEquals(lockModeOf(undefined), "shared");
  assertEquals(lockModeOf(true), "shared");
});

test("shared runs are granted side by side; acquire is idempotent", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared" })).granted, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared" })).granted, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared" })).granted, true);
  assertEquals((raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks`).get() as { n: number }).n, 2);
});

test("an exclusive run waits as waiting_lock behind a holder, and the release grants it + publishes lock-granted", async () => {
  const { data, raw, engine, published } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared" });
  const r = await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  assertEquals(r, { granted: false, mode: "exclusive" });
  assertEquals(statusOf(raw, "o/r#2"), "waiting_lock");
  // A shared request behind the queued exclusive waits too (FIFO — no writer starvation).
  feature(raw, "o/r#3", "running", "p3");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#3", mode: "shared" })).granted, false);

  const rel = await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1" });
  assertEquals(rel, { released: true, granted: ["o/r#2"] });
  assertEquals(statusOf(raw, "o/r#2"), "running");
  assertEquals(statusOf(raw, "o/r#3"), "waiting_lock");
  assertEquals(published, [{ name: LOCK_GRANTED_MESSAGE, correlationKey: "o/r#2", variables: { lockGranted: true } }]);
  // The re-check of the granted waiter reads held.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive" })).granted, true);

  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2" });
  assertEquals(statusOf(raw, "o/r#3"), "running");
  // A released run still finishing its process is NOT a legacy holder.
  assertEquals((await implicitHolders(data, REPO)).length, 0);
  // Releasing again is a no-op; a re-run of the same key re-queues its released row.
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2" })).released, false);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#3" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive" })).granted, true);
});

test("the waiting_lock park is fenced on the run's own incarnation", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p-new");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "p-stale" });
  assertEquals(statusOf(raw, "o/r#2"), "running");
});

test("legacy: in-flight runs without a lock row are implicit shared holders that block an exclusive request", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#legacy", "running", "pl"); // started before the lock shipped — no lock row
  pr(raw, "o/r#40", "converging"); // a legacy PR run
  pr(raw, "o/r#41", "merged"); // finished — not a holder
  feature(raw, "o/r#2", "running", "p2");
  assertEquals((await implicitHolders(data, REPO)).sort(), ["o/r#2", "o/r#40", "o/r#legacy"]);
  // A shared request runs alongside legacy holders.
  feature(raw, "o/r#3", "running", "p3");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#3", mode: "shared" })).granted, true);
  // An exclusive one waits until they finish.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive" })).granted, false);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#3" });
  assertEquals(statusOf(raw, "o/r#2"), "waiting_lock");
  raw.exec(`UPDATE feature_runs SET status = 'opened', engine_completed_at = 't' WHERE feature_key = 'o/r#legacy'`);
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#40'`);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive" })).granted, true);
});

test("legacy: a locked feature run's own PR is not counted a second time", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "converging", "p1", "o/r#50");
  pr(raw, "o/r#50", "converging");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared" });
  assertEquals(await implicitHolders(data, REPO), []);
});

test("cancel: releaseRepoLocksForProcess frees the cancelled run's lock and grants the next waiter", async () => {
  const { data, raw, engine, published } = world();
  feature(raw, "o/r#1", "running", "p1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive" });
  feature(raw, "o/r#2", "running", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared" });
  assertEquals(statusOf(raw, "o/r#2"), "waiting_lock");
  raw.exec(`UPDATE feature_runs SET status = 'abandoned' WHERE feature_key = 'o/r#1'`);
  assertEquals(await releaseRepoLocksForProcess(data, engine, "p1"), 1);
  assertEquals(statusOf(raw, "o/r#2"), "running");
  assertEquals(published.map((m) => m.correlationKey), ["o/r#2"]);
  assertEquals(await releaseRepoLocksForProcess(data, engine, "p-unknown"), 0);
});

test("repo case does not split the lock set: an exclusive run on O/R waits behind a shared o/r holder", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  feature(raw, "o/r#2", "running", "p2");
  assertEquals((await acquireRepoLock(data, engine, { repo: "o/r", runKey: "o/r#1", mode: "shared" })).granted, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: " O/R ", runKey: "o/r#2", mode: "exclusive" })).granted, false);
  const rel = await releaseRepoLock(data, engine, { repo: "O/r", runKey: "o/r#1" });
  assertEquals(rel, { released: true, granted: ["o/r#2"] });
});

test("repo case does not hide an implicit legacy holder tracked under a different case", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#9", "converging");
  assertEquals((await implicitHolders(data, "O/R")).includes("o/r#9"), true);
  feature(raw, "o/r#2", "running", "p2");
  assertEquals((await acquireRepoLock(data, engine, { repo: "O/R", runKey: "o/r#2", mode: "exclusive" })).granted, false);
});

test("review #1: a RELEASED feature's linked PR is no longer exempt — it counts as an implicit holder", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "converging", "p1", "o/r#50");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p1" });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p1" });
  pr(raw, "o/r#50", "converging");
  // The released feature itself stays exempt (tombstone); its still-active PR is not.
  assertEquals(await implicitHolders(data, REPO), ["o/r#50"]);
  feature(raw, "o/r#2", "running", "p2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" })).granted, false);
});

test("review #2: an admitted lock-aware run waiting in readiness is not an implicit legacy holder", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#2", "running", "p2"); // B: admitted, parked in readiness before lock-acquire
  await admitRepoLock(data, { repo: REPO, runKey: "o/r#2" });
  assertEquals(await implicitHolders(data, REPO), []);
  feature(raw, "o/r#1", "running", "p1"); // A: exclusive, B waits on it
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" })).granted, true);
  // B's later acquire re-queues its admitted row and waits behind A.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "p2" })).granted, false);
  // Admission is idempotent and never clobbers an existing row.
  await admitRepoLock(data, { repo: REPO, runKey: "o/r#1" });
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state, "held");
});

test("review #3: an acquire that loses the race to a cancel creates no lock for the terminated run", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  raw.exec(`UPDATE feature_runs SET status = 'abandoned' WHERE feature_key = 'o/r#1'`); // cancel landed first
  assertEquals(await releaseRepoLocksForProcess(data, engine, "p1"), 0); // found no row
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" })).granted, false);
  assertEquals((raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks WHERE state IN ('held','queued')`).get() as { n: number }).n, 0);
});

test("review #4: the lock is fenced to its process incarnation on acquire and release", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-old");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-old" });
  // Redispatch: the same feature key re-seeded to a new instance requesting exclusive.
  raw.exec(`UPDATE feature_runs SET process_key = 'p-new' WHERE feature_key = 'o/r#1'`);
  const r = await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-new" });
  assertEquals(r, { granted: true, mode: "exclusive" }); // does not inherit the old shared hold
  // The old instance's late release does not free the replacement's lock.
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-old" })).released, false);
  const row = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string; process_key: string };
  assertEquals({ ...row }, { state: "held", process_key: "p-new" });
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-new" })).released, true);
});

test("review r3: a delayed acquire while redispatch has cleared process_key does not bind the lock", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-old");
  raw.exec(`UPDATE feature_runs SET process_key = NULL WHERE feature_key = 'o/r#1'`); // mid-redispatch
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-old" })).granted, false);
  assertEquals((raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks`).get() as { n: number }).n, 0);
});

test("review r3: cancel releases a bound lock even after redispatch replaced the run's process_key", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-old");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-old" });
  for (const pk of ["NULL", "'p-new'"]) {
    raw.exec(`UPDATE feature_runs SET process_key = ${pk} WHERE feature_key = 'o/r#1'`);
  }
  assertEquals(await releaseRepoLocksForProcess(data, engine, "p-old"), 1);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state, "released");
});

test("review r3: the NOCASE repo lookup is index-backed (no full scan of lock history)", () => {
  const { raw } = world();
  const plan = raw.prepare(`EXPLAIN QUERY PLAN SELECT * FROM repo_locks WHERE repo = ? COLLATE NOCASE`).all("o/r") as { detail: string }[];
  assertEquals(plan.some((p) => /USING INDEX ix_repo_locks_repo_nocase_state/.test(p.detail)), true);
});

test("issue #1595: the coveringLockFor lookups on feature_runs/plan_tasks are index-backed", () => {
  const { raw } = world();
  const uses = (sql: string, idx: string) =>
    (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("k", "k") as { detail: string }[]).some((p) => p.detail.includes(`INDEX ${idx}`));
  assertEquals(uses(`SELECT feature_key FROM feature_runs WHERE pr_key = ? OR pr_key = ?`, "idx_feature_runs_pr_key"), true);
  assertEquals(uses(`SELECT plan_key FROM plan_tasks WHERE pr_key = ? OR draft_pr_key = ?`, "idx_plan_tasks_pr_key"), true);
  assertEquals(uses(`SELECT plan_key FROM plan_tasks WHERE pr_key = ? OR draft_pr_key = ?`, "idx_plan_tasks_draft_pr_key"), true);
});

test("PR #1330: releaseRepoLocksConfirmed confirms no live lock remains, and fails closed when the release cannot land", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" });
  assertEquals(await liveRepoLocksForProcess(data, "p1"), 1);
  // A release whose writes never land (here: the DB refuses every write) must NOT be confirmed.
  // biome-ignore lint/suspicious/noExplicitAny: test-only wrapping of the data layer.
  const broken: any = { ...data, open: () => ({ ...data.open(), exec: async () => { throw new Error("db busy"); } }) };
  const failed = await releaseRepoLocksConfirmed(broken, engine, "p1");
  assertEquals(failed.confirmed, false);
  assertEquals(await liveRepoLocksForProcess(data, "p1"), 1, "the lock is still held");
  assertEquals((await releaseRepoLocksConfirmed(data, engine, "p1")).confirmed, true);
  assertEquals(await liveRepoLocksForProcess(data, "p1"), 0);
});

test("PR #1330 r5: a released row stays final for its bound incarnation — a delayed duplicate acquire cannot revive it", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" });
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p1" })).released, true);
  raw.exec(`UPDATE feature_runs SET status = 'awaiting_operator' WHERE feature_key = 'o/r#1'`); // lock-release-blocked
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p1" })).granted, false);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state, "released");
  assertEquals(statusOf(raw, "o/r#1"), "awaiting_operator");
  // A NEW incarnation (redispatch) may still requeue the released row.
  raw.exec(`UPDATE feature_runs SET process_key = 'p2', status = 'running' WHERE feature_key = 'o/r#1'`);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p2" })).granted, true);
});

test("PR #1364 r16: a parent hold in ANOTHER repo is not counted live for the cancelled PR run", async () => {
  const { data, raw, engine } = world();
  feature(raw, "i/x#1", "running", "p-feat", "o/r#2");
  pr(raw, "o/r#2", "reviewing");
  raw.exec(`UPDATE pull_requests SET process_key = 'p-pr' WHERE pr_key = 'o/r#2'`);
  await acquireRepoLock(data, engine, { repo: "i/x", runKey: "i/x#1", mode: "exclusive", processKey: "p-feat" });
  assertEquals((await releaseRepoLocksConfirmed(data, engine, "p-pr")).confirmed, true);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'i/x#1'`).get() as { state: string }).state !== "released", true);
});

function lockRow(raw: DatabaseSync, runKey: string, processKey: string | null) {
  raw.prepare(
    `INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, ?, 'shared', 'held', 't', 't', ?)`,
  ).run(REPO, runKey, processKey);
}
const lockState = (raw: DatabaseSync, runKey: string) =>
  (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(runKey) as { state: string }).state;

test("graph cleanup: isGraphNodeLockKey matches only this graph's node-qualified keys", () => {
  assertEquals(isGraphNodeLockKey("deploy", "deploy:n0:lock"), true);
  assertEquals(isGraphNodeLockKey("deploy", "deploy:child:n0:lock"), false);
  assertEquals(isGraphNodeLockKey("deploy", "deploy::lock"), false);
  assertEquals(isGraphNodeLockKey("release-🚀", "release-🚀:n0:lock"), true);
});

test("graph cleanup: a non-BMP graph run key still finds and releases its locks", async () => {
  const { data, raw, engine } = world();
  lockRow(raw, "release-🚀:n0:lock", "p1");
  assertEquals((await releaseGraphRunLocksConfirmed(data, engine, "release-🚀")).confirmed, true);
  assertEquals(lockState(raw, "release-🚀:n0:lock"), "released");
});

test("graph cleanup: never releases another graph whose key extends this one with a colon", async () => {
  const { data, raw, engine } = world();
  lockRow(raw, "deploy:n0:lock", "p1");
  lockRow(raw, "deploy:child:n0:lock", "p2");
  assertEquals((await releaseGraphRunLocksConfirmed(data, engine, "deploy")).confirmed, true);
  assertEquals(lockState(raw, "deploy:n0:lock"), "released");
  assertEquals(lockState(raw, "deploy:child:n0:lock"), "held");
});

test("graph cleanup: scoped to the observed process key, a replacement incarnation's lock is untouched", async () => {
  const { data, raw, engine } = world();
  lockRow(raw, "g:n0:lock", "p-old");
  lockRow(raw, "g:n1:lock", "p-new");
  assertEquals((await releaseGraphRunLocksConfirmed(data, engine, "g", 3, "p-old")).confirmed, true);
  assertEquals(lockState(raw, "g:n0:lock"), "released");
  assertEquals(lockState(raw, "g:n1:lock"), "held");
});

function graphWorld() {
  const w = world();
  w.raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  return w;
}
const graphRun = (raw: DatabaseSync, runKey: string, status: string, processKey: string | null) =>
  raw.prepare(`INSERT INTO delivery_graph_runs (run_key, process_key, digest, status, created_at, updated_at) VALUES (?, ?, 'd', ?, 't', 't')`).run(runKey, processKey, status);

test("graph lock sweep: an ORPHANED graph run's held and queued step locks are released", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "orphaned", "p1");
  lockRow(raw, "g:n0:lock", "p1");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'g:n1:lock', 'exclusive', 'queued', 't', NULL, 'p1')`).run(REPO);
  assertEquals(await sweepStrandedGraphLocks(data, engine), 2);
  assertEquals(lockState(raw, "g:n0:lock"), "released");
  assertEquals(lockState(raw, "g:n1:lock"), "released");
});

test("graph lock sweep: a delayed acquire that INSERTed after terminal cleanup is reclaimed", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p1");
  // The acquire passed its fence while the run was live; the run then went terminal (cleanup saw no rows)…
  raw.prepare(`UPDATE delivery_graph_runs SET status = 'cancelled' WHERE run_key = 'g'`).run();
  // …and the paused INSERT landed afterwards.
  lockRow(raw, "g:n0:lock", "p1");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 1);
  assertEquals(lockState(raw, "g:n0:lock"), "released");
});

test("graph lock sweep: an active run's locks, a superseded incarnation's lock, and unclaimed keys", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-new");
  lockRow(raw, "g:n0:lock", "p-new");
  lockRow(raw, "g:n1:lock", "p-old");
  lockRow(raw, "other:n0:lock", "p9");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 1);
  assertEquals(lockState(raw, "g:n0:lock"), "held");
  assertEquals(lockState(raw, "g:n1:lock"), "released");
  assertEquals(lockState(raw, "other:n0:lock"), "held");
});

test("graphRunKeyOfLock derives the exact owning graph run key", () => {
  assertEquals(graphRunKeyOfLock("deploy:n0:lock"), "deploy");
  assertEquals(graphRunKeyOfLock("a:b:n0:lock"), "a:b");
  assertEquals(graphRunKeyOfLock("deploy::lock"), null);
  assertEquals(graphRunKeyOfLock("n0:lock"), null);
  assertEquals(graphRunKeyOfLock("deploy:n0"), null);
});

test("issue #1338: the repository-history scan runs before the repo mutex, never under it", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p1");
  const { withKeyLock } = await import("./autoAccept.ts");
  const scans: string[] = [];
  const open = data.open.bind(data);
  // biome-ignore lint/suspicious/noExplicitAny: spy over the DataLayer's query surface.
  (data as any).open = () => {
    const db = open();
    return {
      ...db,
      exec: db.exec.bind(db),
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes("__tracking") && sql.includes(`"repo" = ?`)) scans.push(sql);
        return db.query(sql, params);
      },
    };
  };
  let acquire: Promise<unknown> | undefined;
  let release: Promise<unknown> | undefined;
  await withKeyLock("repo-lock:o/r", async () => {
    acquire = acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared" });
    release = releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#9" });
    await new Promise((r) => setTimeout(r, 20));
    // Both callers are parked on the mutex we hold, yet both already finished their history scans.
    assertEquals(scans.length, 4);
  });
  await acquire;
  await release;
  assertEquals(scans.length, 4);
});

test("lockRunKeyOf: featureKey verbatim, planKey prefixed plan:, neither → null (issue #1317)", () => {
  assertEquals(lockRunKeyOf({ featureKey: "o/r#1" }), "o/r#1");
  assertEquals(lockRunKeyOf({ planKey: "o/r#1" }), "plan:o/r#1");
  assertEquals(lockRunKeyOf({ featureKey: null, planKey: null }), null);
});

test("nwf cancel of a plan-fanout instance frees its bound plan lock (issue #1317)", async () => {
  const { data, raw, engine } = world();
  const runKey = lockRunKeyOf({ planKey: "o/r#9" }) ?? "";
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey, mode: "exclusive", processKey: "plan-p" })).granted, true);
  assertEquals(await releaseRepoLocksForProcess(data, engine, "plan-p"), 1);
  assertEquals(await liveRepoLocksForProcess(data, "plan-p"), 0);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(runKey) as { state: string }).state, "released");
});

test("PR #1405 review: a plan acquire is fenced on the plan's tracked incarnation (cancel before acquire, stale restart)", async () => {
  const { data, raw, engine } = world();
  const plan = (key: string, status: string, processKey: string | null) =>
    raw
      .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES (?, ?, 9, 'u', ?, ?, 't', 't')`)
      .run(key, REPO, status, processKey);
  const count = () => (raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks WHERE state IN ('held','queued')`).get() as { n: number }).n;
  // Cancelled before its delayed acquire ran: nothing is created.
  plan("o/r#9", "abandoned", "p1");
  const cancelled = lockRunKeyOf({ planKey: "o/r#9" }) ?? "";
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: cancelled, mode: "exclusive", processKey: "p1" })).granted, false);
  assertEquals(count(), 0);
  // Restarted plan: the old instance's stale acquire cannot bind or overwrite the new one's lock.
  plan("o/r#8", "dispatched", "p-new");
  const restarted = lockRunKeyOf({ planKey: "o/r#8" }) ?? "";
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: restarted, mode: "exclusive", processKey: "p-new" })).granted, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: restarted, mode: "shared", processKey: "p-old" })).granted, false);
  const row = raw.prepare(`SELECT state, mode, process_key FROM repo_locks WHERE run_key = ?`).get(restarted) as Record<string, string>;
  assertEquals({ ...row }, { state: "held", mode: "exclusive", process_key: "p-new" });
});

test("lock sweep: a TERMINAL PR run's lock whose best-effort release failed is reclaimed; a live PR's is kept (issue #1364 review)", async () => {
  const { data, raw, engine } = graphWorld();
  pr(raw, "o/r#1", "merged");
  pr(raw, "o/r#2", "abandoned");
  pr(raw, "o/r#3", "waiting_review");
  lockRow(raw, "o/r#1", "p1");
  lockRow(raw, "o/r#2", "p2");
  lockRow(raw, "o/r#3", "p3");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 2);
  assertEquals(lockState(raw, "o/r#1"), "released");
  assertEquals(lockState(raw, "o/r#2"), "released");
  assertEquals(lockState(raw, "o/r#3"), "held");
});

test("lock sweep: a settled child PR's retained PARENT-only hold (no PR-owned row) is reclaimed (issue #1364 review)", async () => {
  const { data, raw, engine } = graphWorld();
  feature(raw, "o/r#10", "running", "pf", "o/r#11");
  pr(raw, "o/r#11", "merged");
  feature(raw, "o/r#20", "running", "pg", "o/r#21");
  pr(raw, "o/r#21", "waiting_review");
  lockRow(raw, "o/r#10", "pf");
  lockRow(raw, "o/r#20", "pg");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 1);
  assertEquals(lockState(raw, "o/r#10"), "released");
  assertEquals(lockState(raw, "o/r#20"), "held");
});

test("lock sweep: PR settledness is read from the canonical tracking view (projected abandoned, orphaned) (issue #1364 review)", async () => {
  const { data, raw, engine } = graphWorld();
  // The tracking VIEW projects a terminated instance as `abandoned` while the base row still reads active.
  raw.exec(`DROP VIEW pull_requests__tracking`);
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, CASE WHEN process_key = 'dead' THEN 'abandoned' ELSE status END AS derived_status FROM pull_requests`);
  pr(raw, "o/r#1", "waiting_review");
  raw.exec(`UPDATE pull_requests SET process_key = 'dead' WHERE pr_key = 'o/r#1'`);
  pr(raw, "o/r#2", "orphaned");
  pr(raw, "o/r#3", "waiting_review");
  lockRow(raw, "o/r#1", "p1");
  lockRow(raw, "o/r#2", "p2");
  lockRow(raw, "o/r#3", "p3");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 2);
  assertEquals(lockState(raw, "o/r#1"), "released");
  assertEquals(lockState(raw, "o/r#2"), "released");
  assertEquals(lockState(raw, "o/r#3"), "held");
});

test("lock sweep: a PR resubmitted between the sweep's settled read and its release keeps its lock and parent cover (issue #1364 review)", async () => {
  const { data, raw, engine } = graphWorld();
  pr(raw, "o/r#1", "merged");
  lockRow(raw, "o/r#1", "p1");
  feature(raw, "o/r#10", "running", "pf", "o/r#11");
  pr(raw, "o/r#11", "merged");
  lockRow(raw, "o/r#10", "pf");
  // Resubmit lands right after the sweep reads settledness from the tracking view (before the mutex).
  let armed = false;
  const db = data.open();
  const wrapped = {
    ...db,
    exec: db.exec.bind(db),
    query: async <T>(sql: string, params: unknown[]): Promise<T[]> => {
      if (armed) {
        armed = false;
        raw.exec(`UPDATE pull_requests SET status = 'waiting_review'`);
      }
      const out = await db.query<T>(sql, params);
      if (sql.includes("pull_requests__tracking") && sql.includes(" IN (")) armed = true;
      return out;
    },
  };
  const racy = { ...data, open: () => wrapped };
  assertEquals(await sweepStrandedGraphLocks(racy, engine), 0);
  assertEquals(lockState(raw, "o/r#1"), "held");
  assertEquals(lockState(raw, "o/r#10"), "held");
});

test("PR #1504 review: while a restarted plan's key is unbound, a delayed OLD acquire cannot take the lock", async () => {
  const { data, raw, engine } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES (?, ?, 9, 'u', 'planning', NULL, 't', 't')`)
    .run("o/r#7", REPO);
  const runKey = lockRunKeyOf({ planKey: "o/r#7" }) ?? "";
  // Keyless window: neither the stale old instance nor the not-yet-bound new one may acquire.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey, mode: "exclusive", processKey: "p-old" })).granted, false);
  assertEquals((raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks WHERE run_key = ?`).get(runKey) as { n: number }).n, 0);
  // Once startPlan binds the new key, the (woken) new incarnation's acquire is granted and owns the row.
  raw.prepare(`UPDATE plans SET process_key = 'p-new' WHERE plan_key = 'o/r#7'`).run();
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey, mode: "exclusive", processKey: "p-new" })).granted, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey, mode: "exclusive", processKey: "p-old" })).granted, false);
  const row = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = ?`).get(runKey) as Record<string, string>;
  assertEquals({ ...row }, { state: "held", process_key: "p-new" });
});

test("review #1392: a run that PARKS its lock (prerequisite wait) re-acquires it with the same incarnation", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1" })).granted, true);
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true })).released, true);
  const parked = raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string };
  assertEquals(parked.state, "parked");
  // A parked row is not a live hold: another exclusive run is granted while this one waits on its parent.
  feature(raw, "o/r#2", "running", "p-2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p-2" })).granted, true);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", processKey: "p-2" });
  // Parent settled: the SAME incarnation re-acquires its parked lock instead of wedging in waiting_lock.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1" })).granted, true);
  assertEquals(statusOf(raw, "o/r#1"), "running");
});

test("review #1392: a FINAL release stays final for its incarnation, and cancel frees a parked lock", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-1" });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true });
  assertEquals(await liveRepoLocksForProcess(data, "p-1"), 1);
  assertEquals(await releaseRepoLocksForProcess(data, engine, "p-1"), 1);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state, "released");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-1" })).granted, false);
});

test("review #1392 r5: a delayed duplicate of a PRE-park acquire cannot regrant a parked lock; the post-wait resume can", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "100" })).granted, true);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "200" });
  const stateOf = () => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state;
  // The replayed pre-park job (older key), and a job with no/garbled key, leave the row parked.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "100" })).granted, false);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1" })).granted, false);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "x" })).granted, false);
  assertEquals(stateOf(), "parked");
  // No lock request is queued, so the replay must not report a repo-lock wait (review #1392 r9).
  assertEquals(statusOf(raw, "o/r#1"), "running");
  // Likewise a FINAL-released row's stray acquire is not a queued wait.
  feature(raw, "o/r#9", "running", "p-9");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#9", mode: "shared", processKey: "p-9" });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#9", processKey: "p-9" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#9", mode: "shared", processKey: "p-9" })).granted, false);
  assertEquals(statusOf(raw, "o/r#9"), "running");
  // Another run is free to take the lock meanwhile.
  feature(raw, "o/r#2", "running", "p-2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p-2", jobKey: "150" })).granted, true);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", processKey: "p-2", jobKey: "250" });
  // The resume acquire (minted after the park) re-queues and is granted.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "300" })).granted, true);
});

test("review #1392 r7: a delayed duplicate PARK release cannot re-park a resumed hold", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  const stateOf = () => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state;
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "100" })).granted, true);
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "200" })).released, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "300" })).granted, true);
  // Replayed (already-applied), older, keyless and garbled park releases all leave the resumed hold alone.
  for (const jobKey of ["200", "150", null, "x"]) {
    assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey })).released, false);
    assertEquals(stateOf(), "held");
  }
  // Conflicting work therefore stays queued behind the resumed hold.
  feature(raw, "o/r#2", "running", "p-2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p-2", jobKey: "310" })).granted, false);
  // A genuinely newer park (a later prerequisite wait) still parks.
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "400" })).released, true);
  assertEquals(stateOf(), "parked");
});

test("review #1392 r8: a takeover by a NEW incarnation drops the old park fence (engine keys can rewind); a same-incarnation resume keeps it", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  const rowOf = () => raw.prepare(`SELECT state, park_fence FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string; park_fence: string | null };
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "150" })).granted, true);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "200" });
  // Same-incarnation resume keeps the fence (replay protection).
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "300" })).granted, true);
  assertEquals(rowOf().park_fence, "200");
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "400" });
  // A replacement incarnation after an engine reset (lower keys) takes the row over...
  raw.prepare(`UPDATE feature_runs SET process_key = 'p-2' WHERE feature_key = 'o/r#1'`).run();
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-2", jobKey: "50" })).granted, true);
  assertEquals(rowOf().park_fence, null);
  // ...and its own parking release (key 100 < the old fence 400) parks, freeing the lock.
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-2", park: true, jobKey: "100" })).released, true);
  assertEquals(rowOf().state, "parked");
});

test("#1494 graph locks: a flagged engine-mismatch run (derived terminal, gates still ACTIVE) keeps and can acquire its step locks", async () => {
  const { data, raw, engine } = world();
  // The tracking VIEW's cached terminal edge reads TERMINATED while the poller holds the base row
  // `running` with the mismatch flag set.
  raw.exec(`DROP VIEW delivery_graph_runs__tracking`);
  raw.exec(`CREATE VIEW delivery_graph_runs__tracking AS SELECT *, CASE WHEN engine_mismatch IS NOT NULL THEN 'abandoned' ELSE status END AS derived_status FROM delivery_graph_runs`);
  graphRun(raw, "g", "running", "p1");
  raw.prepare(`UPDATE delivery_graph_runs SET engine_mismatch = 'TERMINATED: n3-probe' WHERE run_key = 'g'`).run();
  lockRow(raw, "g:n0:lock", "p1");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 0);
  assertEquals(lockState(raw, "g:n0:lock"), "held");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n1:lock", mode: "shared", processKey: "p1" })).granted, true);
});

test("#1494 graph locks: an owner whose engine check was inconclusive this pass keeps its locks", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "abandoned", "p1");
  lockRow(raw, "g:n0:lock", "p1");
  assertEquals(await sweepStrandedGraphLocks(data, engine, new Set(["g"])), 0);
  assertEquals(lockState(raw, "g:n0:lock"), "held");
  assertEquals(await sweepStrandedGraphLocks(data, engine), 1);
  assertEquals(lockState(raw, "g:n0:lock"), "released");
});

test("issue #1540: N parked PRs re-checking their lock in one poll pass cost ONE tracking-history scan", async () => {
  const { data, raw, engine } = world();
  let scans = 0;
  // Count the history-sized scan (the feature tracking view read) on a DataLayer double.
  const counted = {
    ...data,
    open: () => {
      const db = data.open();
      return {
        ...db,
        exec: db.exec.bind(db),
        query: <T,>(sql: string, params?: unknown[]) => {
          if (sql.includes('FROM "feature_runs__tracking"')) scans++;
          return db.query<T>(sql, params as never);
        },
      };
    },
  } as typeof data;
  feature(raw, "o/r#100", "running", "px");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#100", mode: "exclusive", processKey: "px" })).granted, true);
  const keys = ["o/r#1", "o/r#2", "o/r#3"];
  for (const k of keys) {
    pr(raw, k, "waiting_deps");
    raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at) VALUES (?, ?, 'shared', 'parked', 't')`).run(REPO, k);
  }
  const recheck = async () => {
    for (const k of keys) assertEquals(await reacquireParkedPrRunLock(counted, engine, k), false, "blocked behind the exclusive holder");
  };
  await recheck();
  assertEquals(scans, keys.length, "outside a pass every re-check scans (no stale cross-pass cache)");
  raw.exec(`UPDATE repo_locks SET state = 'parked' WHERE run_key IN ('o/r#1','o/r#2','o/r#3')`);
  scans = 0;
  await withTrackedRunsScanMemo(recheck);
  assertEquals(scans, 1, "one scan per repo per pass, not one per parked PR");
});

test("issue #1540 review: regrant never trusts a pass-cached snapshot — a PR turned active later in the pass still blocks an exclusive grant", async () => {
  const { data, raw } = world();
  feature(raw, "o/r#200", "running", "px");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at) VALUES (?, 'o/r#200', 'exclusive', 'queued', 't')`).run(REPO);
  pr(raw, "o/r#60", "merged"); // inactive when the pass first scans
  await withTrackedRunsScanMemo(async () => {
    await scanTrackedRuns(data, REPO); // cached snapshot: no implicit holder
    raw.exec(`UPDATE pull_requests SET status = 'converging' WHERE pr_key = 'o/r#60'`); // e.g. healFalseMerges / pollPromotion
    assertEquals(await regrantRepoLocks(data, null, REPO), [], "lockless active PR is an implicit shared holder");
  });
  const row = raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#200'`).get() as { state: string };
  assertEquals(row.state, "queued");
});

test("issue #1540 review: parking never trusts a pass-cached snapshot — cached scan, restore, park, then no exclusive grant", async () => {
  const { data, raw } = world();
  feature(raw, "o/r#300", "running", "px");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at) VALUES (?, 'o/r#300', 'exclusive', 'queued', 't')`).run(REPO);
  pr(raw, "o/r#70", "waiting_deps");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, granted_at, requested_at) VALUES (?, 'o/r#70', 'shared', 'held', 't', 't')`).run(REPO);
  await withTrackedRunsScanMemo(async () => {
    await scanTrackedRuns(data, REPO); // cached snapshot: o/r#61 not yet tracked
    pr(raw, "o/r#61", "waiting_deps"); // restored lockless waiter (reconcileStrandedDepsWaiters)
    assertEquals(await parkPrRunSharedHold(data, null, "o/r#70", { status: "waiting_deps", processKey: null }), "parked");
  });
  const row = raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#300'`).get() as { state: string };
  assertEquals(row.state, "queued", "the restored lockless PR is an implicit shared holder");
});

test("issue #1540 review: invalidateTrackedRunsScan drops the pass snapshot so the next consumer rescans", async () => {
  const { data, raw } = world();
  await withTrackedRunsScanMemo(async () => {
    const a = await scanTrackedRuns(data, REPO);
    pr(raw, "o/r#62", "waiting_deps");
    assertEquals(await scanTrackedRuns(data, REPO), a, "memoised within the pass");
    invalidateTrackedRunsScan(data, REPO);
    const b = await scanTrackedRuns(data, REPO);
    assertEquals(b.prs.some((p) => p.pr_key === "o/r#62"), true);
  });
});

test("issue #1540 closer look: owner repair (process_key rewrite) mid-pass must invalidate the snapshot — no exclusive grant beside the now-implicit PR holder", async () => {
  const run = async (invalidate: boolean) => {
    const { data, raw, engine } = world();
    feature(raw, "o/r#500", "running", "px");
    pr(raw, "o/r#90", "waiting_deps");
    raw.exec(`UPDATE pull_requests SET process_key = 'pk-old' WHERE pr_key = 'o/r#90'`);
    // A lock row keyed by the PR's old owner (a rebind alias) makes the PR run lock-aware.
    raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at) VALUES (?, 'pk-old', 'shared', 'released', 't')`).run(REPO);
    return withTrackedRunsScanMemo(async () => {
      assertEquals((await implicitHolders(data, REPO)).includes("o/r#90"), false, "cached snapshot: PR is lock-aware via its old owner");
      raw.exec(`UPDATE pull_requests SET process_key = 'pk-new' WHERE pr_key = 'o/r#90'`); // repairDepsWaiterOwner
      if (invalidate) invalidateTrackedRunsScan(data, REPO);
      return (await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#500", mode: "exclusive", processKey: "px" })).granted;
    });
  };
  assertEquals(await run(false), true, "without invalidation the snapshot is stale and the exclusive is wrongly granted");
  assertEquals(await run(true), false, "after invalidation the repaired PR is an implicit holder and blocks the exclusive");
});

test("PR #1788 review: a graph step's hold TRANSFERS atomically to its enrolled PR even when an exclusive queued before the PR's own acquire", async () => {
  const setup = async () => {
    const w = world();
    feature(w.raw, "o/r#2", "running", "p2");
    pr(w.raw, "o/r#7", "converging");
    assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: "rk:a", mode: "shared" })).granted, true);
    assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" })).granted, false);
    // The enrolled PR's own acquire queues behind the exclusive, so it is NOT an implicit holder.
    assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: "o/r#7", mode: "shared" })).granted, false);
    return w;
  };
  const stateOf = (raw: DatabaseSync, k: string) => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(k) as { state: string }).state;
  // Control: a bare release opens the gap the review cited — the exclusive is granted while the PR is in flight.
  const bare = await setup();
  await releaseRepoLock(bare.data, bare.engine, { repo: REPO, runKey: "rk:a" });
  assertEquals(stateOf(bare.raw, "o/r#2"), "held", "control: a plain release lets the exclusive in");
  // The transfer keeps the PR protected: its row inherits the step's GRANTED hold, the exclusive stays queued.
  const w = await setup();
  assertEquals(await transferRepoLockToPr(w.data, w.engine, { repo: REPO, runKey: "rk:a", processKey: null, prKey: "o/r#7" }), { transferred: true, released: true });
  assertEquals(stateOf(w.raw, "rk:a"), "released");
  assertEquals(stateOf(w.raw, "o/r#7"), "held");
  assertEquals(stateOf(w.raw, "o/r#2"), "queued");
});

test("PR #1788 review: the hand-off transfer is fenced on the graph incarnation and falls back to a release for a settled PR", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#7", "merged");
  const stateOf = (k: string) => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(k) as { state: string } | undefined)?.state;
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'rk:a', 'shared', 'held', 't', 't', 'g1')`).run(REPO);
  assertEquals((await transferRepoLockToPr(data, engine, { repo: REPO, runKey: "rk:a", processKey: "g1", prKey: "o/r#7" })).transferred, false);
  assertEquals(stateOf("rk:a"), "released", "a settled PR has nothing to protect: the step's hold is released");
  assertEquals(stateOf("o/r#7"), undefined);
  pr(raw, "o/r#8", "converging");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'rk:b', 'shared', 'held', 't', 't', 'g1')`).run(REPO);
  assertEquals(await transferRepoLockToPr(data, engine, { repo: REPO, runKey: "rk:b", processKey: "g-stale", prKey: "o/r#8" }), { transferred: false, released: false });
  assertEquals(stateOf("rk:b"), "held", "a superseded instance never moves its successor's hold");
});

test("PR #1788 review: the hand-off fallback release re-checks PR liveness under its own mutex (resubmission interleaving)", async () => {
  const { data, raw, engine } = world();
  const stateOf = (k: string) => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(k) as { state: string } | undefined)?.state;
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'rk:a', 'shared', 'held', 't', 't', 'g1')`).run(REPO);
  // The PR was read settled, then resubmitted before the fallback release took the mutex.
  pr(raw, "o/r#7", "converging");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" })).granted, false);
  const rel = await releaseRepoLock(data, engine, { repo: REPO, runKey: "rk:a", processKey: "g1", unlessPrLive: "o/r#7" });
  assertEquals(rel.released, false);
  assertEquals(rel.prLive, true);
  assertEquals(stateOf("rk:a"), "held", "the step keeps its hold for the live resubmission");
  assertEquals(stateOf("o/r#2"), "queued", "the exclusive is never granted while the PR is live");
  // The transfer then routes to the hand-off path instead of releasing.
  assertEquals(await transferRepoLockToPr(data, engine, { repo: REPO, runKey: "rk:a", processKey: "g1", prKey: "o/r#7" }), { transferred: true, released: true });
  assertEquals(stateOf("o/r#2"), "queued");
});

test("PR #1788 review: the hand-off never revives a PR lock explicitly released for its current incarnation", async () => {
  const { data, raw, engine } = world();
  const stateOf = (k: string) => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(k) as { state: string } | undefined)?.state;
  pr(raw, "o/r#7", "converging");
  raw.exec(`UPDATE pull_requests SET process_key = 'pk7' WHERE pr_key = 'o/r#7'`);
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'rk:a', 'shared', 'held', 't', 't', 'g1')`).run(REPO);
  // `nwf lock release` of the PR, after enrollment and before the connector's hand-off.
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'o/r#7', 'shared', 'released', 't', NULL, 'pk7')`).run(REPO);
  assertEquals(await transferRepoLockToPr(data, engine, { repo: REPO, runKey: "rk:a", processKey: "g1", prKey: "o/r#7" }), { transferred: false, released: true });
  assertEquals(stateOf("o/r#7"), "released", "the operator's release stays final for this incarnation");
  assertEquals(stateOf("rk:a"), "released", "the feeding hold is released instead of moved");
});

test("issue #1362 review: a park with NO live row records a fenced parked row; a stale acquire cannot take it, a newer one can", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "200" });
  const stateOf = () => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string } | undefined)?.state;
  assertEquals(stateOf(), "parked");
  // The interrupted first acquire (older job key) lands late: it must neither queue nor hold.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-1", jobKey: "100" })).granted, false);
  assertEquals(stateOf(), "parked");
  // A later Retry (a job minted after the park) re-queues and is granted.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-1", jobKey: "300" })).granted, true);
});

test("issue #1362 review: a second park advances the fence on an already parked row, so a delayed Retry acquire between them cannot hold", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-1");
  const rowOf = () => raw.prepare(`SELECT state, park_fence FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string; park_fence: string | null };
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "200" });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "400" });
  assertEquals(rowOf().state, "parked");
  assertEquals(rowOf().park_fence, "400");
  // The Retry acquire minted between the two parks lands late: it must not take the lock.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-1", jobKey: "300" })).granted, false);
  assertEquals(rowOf().state, "parked");
  // An older park replayed afterwards cannot rewind the fence.
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "200" })).released, false);
  assertEquals(rowOf().park_fence, "400");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-1", jobKey: "500" })).granted, true);
});

test("PR #1981 review: a park by the CURRENT owner replaces a predecessor's released row; a same-incarnation release stays final", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-2");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'o/r#1', 'shared', 'released', 't', NULL, 'p-1')`).run(REPO);
  const rowOf = () => raw.prepare(`SELECT state, park_fence, process_key FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string; park_fence: string | null; process_key: string };
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-2", park: true, jobKey: "200" });
  assertEquals({ ...rowOf() }, { state: "parked", park_fence: "200", process_key: "p-2" });
  // The relaunched step's delayed first acquire (minted before the park) cannot take the repo.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-2", jobKey: "100" })).granted, false);
  assertEquals(rowOf().state, "parked");
});

test("PR #1981 review: a park from a NON-owner incarnation leaves a predecessor's released row alone", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-3");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'o/r#1', 'shared', 'released', 't', NULL, 'p-1')`).run(REPO);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-2", park: true, jobKey: "200" });
  const row = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = 'o/r#1'`).get();
  assertEquals({ ...(row as object) }, { state: "released", process_key: "p-1" });
});

test("PR #1981 review: a relaunched graph step's park replaces the PREVIOUS instance's released step lock", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-2");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'g:n0:lock', 'shared', 'released', 't', NULL, 'p-1')`).run(REPO);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  const rowOf = () => ({ ...(raw.prepare(`SELECT state, park_fence, process_key FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as object) });
  assertEquals(rowOf(), { state: "parked", park_fence: "200", process_key: "p-2" });
  // The skipped step's delayed first acquire cannot hold the repo for it.
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", mode: "shared", processKey: "p-2", jobKey: "100" })).granted, false);
});

test("PR #1981 closer look: a predecessor incarnation's late park never parks the live row its relaunch holds", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "running", "p-2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-2", jobKey: "300" })).granted, true);
  const res = await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", processKey: "p-1", park: true, jobKey: "400" });
  assertEquals(res.released, false);
  const row = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = 'o/r#1'`).get() as Record<string, string>;
  assertEquals({ ...row }, { state: "held", process_key: "p-2" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "p-1", jobKey: "500" })).granted, false);
});

test("PR #1981 review: a superseded graph instance's delayed park writes nothing; the owner's park then fences a skipped step", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-2");
  const rowOf = () => raw.prepare(`SELECT state, park_fence, process_key FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string> | undefined;
  // The OLD instance's Abandon lands late with a high job key: it must not plant a parked row.
  assertEquals((await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-1", park: true, jobKey: "900" })).released, false);
  assertEquals(rowOf(), undefined);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  assertEquals({ ...rowOf() }, { state: "parked", park_fence: "200", process_key: "p-2" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", mode: "shared", processKey: "p-2", jobKey: "100" })).granted, false);
});

test("PR #1981 review: the current owner's park replaces a predecessor's PARKED row regardless of its job-key fence", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-2");
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key, park_fence) VALUES (?, 'g:n0:lock', 'shared', 'parked', 't', NULL, 'p-1', '900')`).run(REPO);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  const row = raw.prepare(`SELECT state, park_fence, process_key FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string>;
  assertEquals({ ...row }, { state: "parked", park_fence: "200", process_key: "p-2" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", mode: "shared", processKey: "p-2", jobKey: "100" })).granted, false);
});

test("PR #1981 review: a park before the relaunched graph's instance key is published fails (retried), then fences once it is", async () => {
  const { data, raw, engine } = graphWorld();
  // The relaunch claimed the run (running, no key yet); the predecessor's released step row survives.
  graphRun(raw, "g", "running", null);
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'g:n0:lock', 'shared', 'released', 't', NULL, 'p-1')`).run(REPO);
  let threw: unknown = null;
  try {
    await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  } catch (err) {
    threw = err;
  }
  assertEquals(threw instanceof LockOwnerUnpublishedError, true);
  // The dispatch publishes the key; the retried park now records the owner's fence.
  raw.prepare(`UPDATE delivery_graph_runs SET process_key = 'p-2' WHERE run_key = 'g'`).run();
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  const row = raw.prepare(`SELECT state, park_fence, process_key FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string>;
  assertEquals({ ...row }, { state: "parked", park_fence: "200", process_key: "p-2" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", mode: "shared", processKey: "p-2", jobKey: "100" })).granted, false);
});

test("PR #1981 review: a park waits for an open transaction on the shared connection, so its rollback cannot erase the fence", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-2");
  let rollback: () => void = () => {};
  const gate = new Promise<void>((r) => {
    rollback = r;
  });
  const tx = serialTx(data.open(), async (q) => {
    await q.exec(`UPDATE delivery_graph_runs SET updated_at = 'x' WHERE run_key = 'g'`);
    await gate;
    throw new Error("rolled back");
  }).catch(() => undefined);
  const park = releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  await new Promise((r) => setTimeout(r, 20));
  rollback();
  await tx;
  await park;
  const row = raw.prepare(`SELECT state, park_fence FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string> | undefined;
  assertEquals({ ...row }, { state: "parked", park_fence: "200" });
});

test("PR #1981 review: a park overlapping a section that holds the repo mutex and then queues a transaction completes (one lock order: mutex, then queue)", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-2");
  lockRow(raw, "g:n0:lock", "p-2");
  let enterTx: () => void = () => {};
  const gate = new Promise<void>((r) => {
    enterTx = r;
  });
  let holding: () => void = () => {};
  const held = new Promise<void>((r) => {
    holding = r;
  });
  // The graph→PR handoff's shape: the repo mutex first, then a serialTx under it.
  const handoff = withRepoLock(REPO, async () => {
    holding();
    await gate;
    await serialTx(data.open(), async (q) => q.exec(`UPDATE delivery_graph_runs SET updated_at = 'h' WHERE run_key = 'g'`));
  });
  await held;
  const park = releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
  await new Promise((r) => setTimeout(r, 20));
  enterTx();
  const timeout = new Promise<string>((r) => setTimeout(() => r("deadlock"), 2000));
  assertEquals(await Promise.race([Promise.all([handoff, park]).then(() => "done"), timeout]), "done");
  const row = raw.prepare(`SELECT state, park_fence FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string>;
  assertEquals({ ...row }, { state: "parked", park_fence: "200" });
});

test("PR #1981 review: an acquire waits for an open transaction on the shared connection, so the grant it reports is committed", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", "p-2");
  let rollback: () => void = () => {};
  const gate = new Promise<void>((r) => {
    rollback = r;
  });
  const tx = serialTx(data.open(), async (q) => {
    await q.exec(`UPDATE delivery_graph_runs SET updated_at = 'x' WHERE run_key = 'g'`);
    await gate;
    throw new Error("rolled back");
  }).catch(() => undefined);
  const acquire = acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", mode: "shared", processKey: "p-2", jobKey: "100" });
  await new Promise((r) => setTimeout(r, 20));
  rollback();
  await tx;
  assertEquals((await acquire).granted, true);
  const row = raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string> | undefined;
  assertEquals(row?.state, "held");
});

test("PR #1981 review: an unpublished owner fails the park retry-later (no retry spent), so a slow publication cannot exhaust Abandon", async () => {
  const { data, raw, engine } = graphWorld();
  graphRun(raw, "g", "running", null);
  // Through the actual lock.release worker, as the engine runs it.
  const app = { data, engine, log: { info() {}, warn() {}, error() {} } };
  const job = { jobType: "lock.release", jobKey: "200", processInstanceKey: "p-2", variables: { repo: REPO, park: true, featureKey: "g:n0:lock" } };
  let threw: unknown = null;
  try {
    // biome-ignore lint/suspicious/noExplicitAny: worker double — only the fields the handler reads.
    await (lockReleaseWorker as any)(job, app);
  } catch (err) {
    threw = err;
  }
  assertEquals(threw instanceof LockOwnerUnpublishedError, true, `threw ${threw}`);
  assertEquals(isRetryLaterError(threw), true);
});

for (const state of ["held", "queued"] as const) {
  test(`PR #1981 review: the current graph owner's park rebinds a predecessor's ${state} step row and fences a delayed acquire`, async () => {
    const { data, raw, engine } = graphWorld();
    graphRun(raw, "g", "running", "p-2");
    // The relaunch happened before the lock sweep freed the old instance's row.
    raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES (?, 'g:n0:lock', 'shared', ?, 't', NULL, 'p-1')`).run(REPO, state);
    await releaseRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", processKey: "p-2", park: true, jobKey: "200" });
    const row = raw.prepare(`SELECT state, park_fence, process_key FROM repo_locks WHERE run_key = 'g:n0:lock'`).get() as Record<string, string>;
    assertEquals({ ...row }, { state: "parked", park_fence: "200", process_key: "p-2" });
    // The skipped step's delayed acquire (minted before the Abandon) cannot take the lock.
    assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "g:n0:lock", mode: "shared", processKey: "p-2", jobKey: "100" })).granted, false);
  });
}
