// Issue #1316: the repo lock on a PR run (convergence-loop.bpmn) — run key `prKey`, the feature-run
// handoff covered by its parent's lock, the merge-stage rebind, and release on cancel / abandon / merge.
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { assertEquals } from "#test-assert";
import { feature, lockRow, pr, REPO, world } from "../test/lockWorld.ts";
import acquire from "../workers/lock-acquire/worker.ts";
import release from "../workers/lock-release/worker.ts";
import { makeHandler as makeMarkMerged } from "../workers/mark-merged/worker.ts";
import {
  acquireRepoLock,
  coveringRunFor,
  claimMergeWorkLock,
  commitMergeWork,
  parkPrRunSharedHold,
  reacquireParkedPrRunLock,
  lockRunKeyOf,
  rebindRepoLock,
  releasePrRunLock,
  releaseRepoLock,
  releaseRepoLocksForProcess,
} from "./repoLockStore.ts";
import { withKeyLock } from "./autoAccept.ts";
import { abandonClosedPr } from "./prTermination.ts";


// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>, processInstanceKey = "c1"): any => ({ variables, processInstanceKey });

test("lockRunKeyOf: a feature run locks under featureKey, a PR run under prKey", () => {
  assertEquals(lockRunKeyOf({ featureKey: "o/r#1", prKey: "o/r#50" }), "o/r#1");
  assertEquals(lockRunKeyOf({ prKey: "o/r#50" }), "o/r#50");
  assertEquals(lockRunKeyOf({ featureKey: null, prKey: " " }), null);
  assertEquals(lockRunKeyOf({}), null);
  // A plan-fanout run (issue #1317) keeps its `plan:` key even if a prKey is in scope.
  assertEquals(lockRunKeyOf({ planKey: "o/r#3", prKey: "o/r#50" }), "plan:o/r#3");
});

test("lock.acquire/lock.release on a PR run lock under its prKey (shared by default)", async () => {
  const { raw, app } = world();
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c1" });
  assertEquals(await release(job({ prKey: "o/r#50", repo: REPO }), app), {});
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("a PR run behind an exclusive holder waits, and the holder's release publishes lock-granted on its prKey", async () => {
  const { data, raw, engine, published, app } = world();
  feature(raw, "o/r#1", "running", "f1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "f1" });
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: false });
  assertEquals(lockRow(raw, "o/r#50")?.state, "queued");
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1" });
  assertEquals(published, ["o/r#50"], "the convergence loop's wait-lock correlates on prKey");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
});

test("a feature run's own PR handoff runs under the feature's lock — no second request, no self-deadlock", async () => {
  const { data, raw, engine, app } = world();
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "f1" });
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await coveringRunFor(data, REPO, "o/r#50"), "o/r#1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50"), undefined, "no lock row is queued behind its own parent");
  // Once the feature run has released, an unrelated re-converge of the PR locks in its own right.
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#1" });
  assertEquals(await coveringRunFor(data, REPO, "o/r#50"), null);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
});

test("a QUEUED parent lock does not cover its child PR: the child waits, unqueued, until the parent holds", async () => {
  const { data, raw, engine, app } = world();
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "f1" });
  assertEquals(lockRow(raw, "o/r#1")?.state, "queued");
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: false });
  assertEquals(lockRow(raw, "o/r#50"), undefined, "no independent request queued behind its own parent");
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2" });
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
});

test("issue #1529: a plan slice runs under the plan's shared hold — no deadlock behind a queued exclusive run", async () => {
  const { data, raw, engine, app } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  raw
    .prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, created_at, updated_at) VALUES ('o/r#7', 0, 't0', 'opened', 'o/r#50', 't', 't')`)
    .run();
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "shared", processKey: "p1" });
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held");
  // An exclusive run queues BEFORE the slice acquires.
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued");
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await coveringRunFor(data, REPO, "o/r#50"), "plan:o/r#7");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held", "the slice is granted its own parkable hold, never queued behind the exclusive run");
});

test("issue #1529 review: a slice request queued before plan coverage is granted in place, so merge reacquisition does not deadlock", async () => {
  const { data, full, raw, engine, app } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "shared", processKey: "p1" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  pr(raw, "o/r#50", "converging", "c1");
  // The slice queued its own request before the plan recorded it as owned.
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "queued");
  raw
    .prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, created_at, updated_at) VALUES ('o/r#7', 0, 't0', 'opened', 'o/r#50', 't', 't')`)
    .run();
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held", "the slice request is granted under the held cover");
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held", "the plan hold is neither parked nor released");
  raw.exec(`UPDATE pull_requests SET status = 'waiting_merge', process_key = 'm1' WHERE pr_key = 'o/r#50'`);
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#50"), true);
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued");
});

test("issue #1529 review: an EXCLUSIVE slice request under a merely SHARED plan cover is not reported granted", async () => {
  const { data, raw, engine, app } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "shared", processKey: "p1" });
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "exclusive", processKey: "c1" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "queued");
  coveredSlice(raw);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: false }, "a shared cover does not satisfy an exclusive request");
  assertEquals(lockRow(raw, "o/r#50")?.state, "queued");
});

for (const ending of ["completed", "cancelled"]) {
  test(`issue #1529 review: plan ${ending} before its granted slice settles keeps the slice protected`, async () => {
    const { data, raw, engine, app } = world();
    raw
      .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
      .run(REPO);
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "shared", processKey: "p1" });
    feature(raw, "o/r#2", "running", "f2");
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
    pr(raw, "o/r#50", "converging", "c1");
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
    raw
      .prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, created_at, updated_at) VALUES ('o/r#7', 0, 't0', 'opened', 'o/r#50', 't', 't')`)
      .run();
    assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
    raw.prepare(`UPDATE plans SET status = ? WHERE plan_key = 'o/r#7'`).run(ending);
    await releaseRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7" });
    assertEquals(lockRow(raw, "plan:o/r#7")?.state, "released");
    assertEquals(lockRow(raw, "o/r#50")?.state, "held", "the converging slice keeps its own hold");
    assertEquals(lockRow(raw, "o/r#2")?.state, "queued", "the exclusive run is not granted alongside the slice");
  });
}


test("issue #1529 review: a QUEUED exclusive plan is not blocked by its own rowless slice counted as a legacy shared holder", async () => {
  const { data, raw, engine, app } = world();
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  coveredSlice(raw);
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "exclusive", processKey: "p1" });
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "queued");
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: false });
  assertEquals(lockRow(raw, "o/r#50"), undefined, "no independent request queued behind its own plan");
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2" });
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held", "the plan's own slice is not a legacy holder blocking it");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
});

test("issue #1529 review: a first-acquired plan-covered slice is parkable — dependency wait then plan release grants the exclusive waiter", async () => {
  const { data, full, raw, engine, app } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  coveredSlice(raw);
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "shared", processKey: "p1" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  raw.exec(`UPDATE pull_requests SET status = 'waiting_deps' WHERE pr_key = 'o/r#50'`);
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#50", { status: "waiting_deps", processKey: "c1" }), "parked");
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held", "the plan hold is not parked");
  raw.prepare(`UPDATE plans SET status = 'completed' WHERE plan_key = 'o/r#7'`).run();
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7" });
  assertEquals(lockRow(raw, "o/r#2")?.state, "held", "the waiting slice does not block the exclusive run");
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#50"), false);
});
test("issue #1529 review: a FIRST exclusive acquisition under a shared plan cover is not granted as shared", async () => {
  const { data, raw, engine, app } = world();
  await planAndExclusiveWaiter(data, raw, engine);
  coveredSlice(raw);
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO, lockMode: "exclusive" }), app), { lockGranted: false });
  assertEquals(lockModeRow(raw, "o/r#50"), "exclusive", "the requested mode is preserved");
  assertEquals(lockRow(raw, "o/r#50")?.state, "queued");
});

test("issue #1529 review: a shared-to-exclusive RESUBMISSION under a shared plan cover is not granted (revived row)", async () => {
  const { data, raw, engine, app } = world();
  await planAndExclusiveWaiter(data, raw, engine);
  coveredSlice(raw);
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", processKey: "c1" });
  raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO, lockMode: "exclusive" }, "c2"), app), { lockGranted: false });
  assertEquals(lockModeRow(raw, "o/r#50"), "exclusive", "the revived row carries the requested mode");
  assertEquals(lockRow(raw, "o/r#50")?.state, "queued");
});

test("issue #1529 review: an exclusive request over its own HELD shared row under a shared plan cover is not reported granted", async () => {
  const { data, raw, engine, app } = world();
  await planAndExclusiveWaiter(data, raw, engine);
  coveredSlice(raw);
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO, lockMode: "exclusive" }), app), { lockGranted: false });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held", "the live shared hold is never dropped or upgraded in place");
  assertEquals(lockModeRow(raw, "o/r#50"), "shared");
});

test("issue #1529 review: a FIRST exclusive acquisition under an exclusive plan cover keeps its exclusive mode", async () => {
  const { data, raw, engine, app } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  coveredSlice(raw);
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7", mode: "exclusive", processKey: "p1" });
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO, lockMode: "exclusive" }), app), { lockGranted: true });
  assertEquals(lockModeRow(raw, "o/r#50"), "exclusive");
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
});

async function exclusivePlan(data: ReturnType<typeof world>["data"], raw: DatabaseSync, engine: unknown) {
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  coveredSlice(raw);
  // biome-ignore lint/suspicious/noExplicitAny: engine double
  await acquireRepoLock(data, engine as any, { repo: REPO, runKey: "plan:o/r#7", mode: "exclusive", processKey: "p1" });
}

test("issue #1529 review: an exclusive request over its own HELD shared row is fenced even under an EXCLUSIVE plan cover", async () => {
  const { data, raw, engine, app } = world();
  await exclusivePlan(data, raw, engine);
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held", "the plan cover is HELD, so only the weaker-own-row guard can refuse");
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO, lockMode: "exclusive" }), app), { lockGranted: false });
  assertEquals(lockModeRow(raw, "o/r#50"), "shared");
  raw.prepare(`UPDATE plans SET status = 'completed' WHERE plan_key = 'o/r#7'`).run();
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
  assertEquals(lockModeRow(raw, "o/r#50"), "shared", "the slice never held exclusive work on its shared row");
});

test("issue #1529 review: a revived PARKED shared row takes the resubmission's EXCLUSIVE mode under an exclusive plan cover", async () => {
  const { data, raw, engine, app } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  raw.exec(`UPDATE repo_locks SET state = 'parked', granted_at = NULL WHERE run_key = 'o/r#50'`);
  await exclusivePlan(data, raw, engine);
  raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO, lockMode: "exclusive" }, "c2"), app), { lockGranted: true });
  assertEquals(lockModeRow(raw, "o/r#50"), "exclusive", "the revived row carries the requested mode");
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c2" });
  raw.prepare(`UPDATE plans SET status = 'completed' WHERE plan_key = 'o/r#7'`).run();
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7" });
  pr(raw, "o/r#60", "converging", "c9");
  assertEquals(await acquire(job({ prKey: "o/r#60", repo: REPO }, "c9"), app), { lockGranted: false }, "no unrelated shared run alongside the exclusive slice");
});

function lockModeRow(raw: DatabaseSync, runKey: string): unknown {
  return raw.prepare(`SELECT mode FROM repo_locks WHERE run_key = ?`).get(runKey)?.mode;
}
function coveredSlice(raw: DatabaseSync) {
  raw
    .prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, created_at, updated_at) VALUES ('o/r#7', 0, 't0', 'opened', 'o/r#50', 't', 't')`)
    .run();
}
async function planAndExclusiveWaiter(data: ReturnType<typeof world>["data"], raw: DatabaseSync, engine: unknown) {
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  // biome-ignore lint/suspicious/noExplicitAny: engine double
  const e: any = engine;
  await acquireRepoLock(data, e, { repo: REPO, runKey: "plan:o/r#7", mode: "shared", processKey: "p1" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, e, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
}

test("issue #1529 review: owner rollover before coverage — the covered grant adopts the new owner so its release frees the hold", async () => {
  const { data, raw, engine, app } = world();
  await planAndExclusiveWaiter(data, raw, engine);
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  coveredSlice(raw);
  raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c2"), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c2" });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", processKey: "c2" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "released", "the successor's release frees the slice hold");
});

test("issue #1529 review: a resubmitted slice with a released row from its previous instance regains its own protection", async () => {
  const { data, raw, engine, app } = world();
  await planAndExclusiveWaiter(data, raw, engine);
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", processKey: "c1" });
  coveredSlice(raw);
  // Same-instance release stays final.
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c1"), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "released", "a same-instance duplicate never revives its released row");
  // Resubmission under a new verified owner restores the row.
  raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c2"), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c2" });
  raw.prepare(`UPDATE plans SET status = 'completed' WHERE plan_key = 'o/r#7'`).run();
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued", "the exclusive waiter is not granted alongside the resubmitted slice");
});

test("issue #1529 review: a resubmitted slice whose previous instance left a PARKED row regains active protection", async () => {
  const { data, raw, engine, app } = world();
  await planAndExclusiveWaiter(data, raw, engine);
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  raw.exec(`UPDATE repo_locks SET state = 'parked', granted_at = NULL WHERE run_key = 'o/r#50'`);
  coveredSlice(raw);
  // Still in a hold-parking stage: the park is preserved.
  raw.exec(`UPDATE pull_requests SET status = 'waiting_deps', process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  await acquire(job({ prKey: "o/r#50", repo: REPO }, "c2"), app);
  assertEquals(lockRow(raw, "o/r#50")?.state, "parked", "a slice in an actual waiting stage stays parked");
  // Resumed work under the verified owner reactivates and adopts the row.
  raw.exec(`UPDATE pull_requests SET status = 'converging', process_key = 'c3' WHERE pr_key = 'o/r#50'`);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c3"), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c3" });
  raw.prepare(`UPDATE plans SET status = 'completed' WHERE plan_key = 'o/r#7'`).run();
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "plan:o/r#7" });
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued", "the exclusive waiter is not granted alongside the resumed slice");
});

test("merge handoff: the lock follows the PR run to its merge-loop instance, so cancelling THAT instance frees it", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  raw.exec(`UPDATE pull_requests SET status = 'waiting_deps', process_key = 'm1' WHERE pr_key = 'o/r#50'`);
  await rebindRepoLock(data, { repo: REPO, runKey: "o/r#50", processKey: "m1" });
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "m1" });
  assertEquals(await releaseRepoLocksForProcess(data, engine, "m1"), 1);
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
  // A released row stays released: a late rebind never revives it.
  await rebindRepoLock(data, { repo: REPO, runKey: "o/r#50", processKey: "m2" });
  assertEquals(lockRow(raw, "o/r#50"), { state: "released", process_key: "m1" });
});

test("cancel: cancelling the convergence-loop instance releases the PR run's lock", async () => {
  const { data, raw, engine, published } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  assertEquals(await releaseRepoLocksForProcess(data, engine, "c1"), 1);
  assertEquals(published, ["o/r#2"]);
});

test("merge: pr.mark-merged releases the PR run's lock and grants the next waiter", async () => {
  const { data, raw, engine, published, app } = world();
  pr(raw, "o/r#50", "waiting_deps", "m1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "m1" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  await makeMarkMerged(async () => true)(job({ prKey: "o/r#50" }, "m1"), app);
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
  // The lock is released (granting the next waiter) first; then the merge wakes the runs waiting on
  // the PR (issue #1808).
  assertEquals(published, ["o/r#2", "dependency:o/r#50"]);
});

test("abandon: abandonClosedPr releases the PR run's lock", async () => {
  const { data, full, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  await abandonClosedPr(full, "o/r#50", "closed on GitHub");
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("releasePrRunLock is idempotent and ignores a malformed key", async () => {
  const { data, raw, engine } = world();
  assertEquals(await releasePrRunLock(data, engine, "not-a-pr"), false);
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#50'`); // callers write the terminal status first
  assertEquals(await releasePrRunLock(data, engine, "o/r#50"), true);
  assertEquals(await releasePrRunLock(data, engine, "o/r#50"), false);
});

// ── PR #1364 review: lock-lifecycle findings (one regression per finding) ─────────────────────────

test("review #1: a merge→convergence continuation adopts the held lock — no requeue behind an exclusive waiter", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  feature(raw, "o/r#2", "running", "f2");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" })).granted, false);
  // Forward to merge (rebind), then BACK to a fresh convergence instance (pr.reconverge / handoff).
  raw.exec(`UPDATE pull_requests SET status = 'waiting_merge', process_key = 'm1' WHERE pr_key = 'o/r#50'`);
  await rebindRepoLock(data, { repo: REPO, runKey: "o/r#50", processKey: "m1" });
  raw.exec(`UPDATE pull_requests SET status = 'converging', process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  const r = await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c2" });
  assertEquals(r.granted, true, "the continuation keeps the run's hold");
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c2" });
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued", "the exclusive waiter does not overtake the in-flight PR");
});

test("review #1: a continuation adopts a QUEUED row in place, keeping its FIFO position", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2", now: "2026-01-01T00:00:00Z" });
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1", now: "2026-01-01T00:00:01Z" });
  raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c2", now: "2026-01-01T00:09:00Z" });
  const r = raw.prepare(`SELECT state, process_key, requested_at FROM repo_locks WHERE run_key = 'o/r#50'`).get() as Record<string, unknown>;
  assertEquals({ ...r }, { state: "queued", process_key: "c2", requested_at: "2026-01-01T00:00:01Z" });
});

test("review #2: cancelling the merge instance in the publish→rebind gap still frees the PR run's lock", async () => {
  const { data, raw, engine, published } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  // startMerge published m1 as owner, but the rebind has not run (or failed): the row is still bound to c1.
  raw.exec(`UPDATE pull_requests SET status = 'waiting_deps', process_key = 'm1' WHERE pr_key = 'o/r#50'`);
  const { releaseRepoLocksConfirmed } = await import("./repoLockStore.ts");
  assertEquals((await releaseRepoLocksConfirmed(data, engine, "m1")).confirmed, true);
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
  assertEquals(published, ["o/r#2"]);
  // A delayed rebind can never re-attach the released lock to the terminated merge instance.
  await rebindRepoLock(data, { repo: REPO, runKey: "o/r#50", processKey: "m1" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("review #2: cancelling a RETIRED predecessor instance does not free the lock its successor now owns", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "waiting_merge", "m1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "m1" });
  raw.exec(`UPDATE pull_requests SET status = 'converging', process_key = 'c2' WHERE pr_key = 'o/r#50'`); // handoff
  assertEquals(await releaseRepoLocksForProcess(data, engine, "m1"), 0);
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
});

test("review #3: an exclusive feature RETAINS its hold until its PR settles (merge), then frees it", async () => {
  const { raw, engine, published, app, data } = world();
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  assertEquals((await acquire(job({ featureKey: "o/r#1", repo: REPO, lockMode: "exclusive" }, "f1"), app)).lockGranted, true);
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals((await acquire(job({ prKey: "o/r#50", repo: REPO }, "c1"), app)).lockGranted, true, "covered by the parent");
  // The feature's converge cell ends: its lock-release RETAINS the hold while the PR is in flight.
  await release(job({ featureKey: "o/r#1", repo: REPO }, "f1"), app);
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  feature(raw, "o/r#3", "running", "f3");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#3", mode: "shared", processKey: "f3" })).granted, false, "a shared run cannot proceed before the PR merges");
  // A stale convergence instance's release while the PR is still live leaves the parent's hold.
  await release(job({ prKey: "o/r#50", repo: REPO }, "c0"), app);
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  raw.exec(`UPDATE pull_requests SET status = 'waiting_deps', process_key = 'm1' WHERE pr_key = 'o/r#50'`);
  await makeMarkMerged(async () => true)(job({ prKey: "o/r#50" }, "m1"), app);
  assertEquals(lockRow(raw, "o/r#1")?.state, "released");
  assertEquals(published.includes("o/r#3"), true);
});

test("review #3: the PR's own terminal lock-release (converged, not merging) frees the retained parent hold", async () => {
  const { raw, app } = world();
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  await acquire(job({ featureKey: "o/r#1", repo: REPO, lockMode: "exclusive" }, "f1"), app);
  pr(raw, "o/r#50", "converging", "c1");
  await release(job({ featureKey: "o/r#1", repo: REPO }, "f1"), app);
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  raw.exec(`UPDATE pull_requests SET status = 'converged' WHERE pr_key = 'o/r#50'`);
  await release(job({ prKey: "o/r#50", repo: REPO }, "c1"), app);
  assertEquals(lockRow(raw, "o/r#1")?.state, "released");
});

test("review #3: a feature whose PR already settled releases normally; abandon and cancel free a retained hold", async () => {
  const { raw, app, data, engine } = world();
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  await acquire(job({ featureKey: "o/r#1", repo: REPO, lockMode: "exclusive" }, "f1"), app);
  pr(raw, "o/r#50", "merged", "m1");
  await release(job({ featureKey: "o/r#1", repo: REPO }, "f1"), app);
  assertEquals(lockRow(raw, "o/r#1")?.state, "released");

  feature(raw, "o/r#3", "running", "f3", "o/r#60");
  await acquire(job({ featureKey: "o/r#3", repo: REPO, lockMode: "exclusive" }, "f3"), app);
  pr(raw, "o/r#60", "converging", "c6");
  await release(job({ featureKey: "o/r#3", repo: REPO }, "f3"), app);
  assertEquals(lockRow(raw, "o/r#3")?.state, "held");
  await abandonClosedPr(app.data, "o/r#60", "closed");
  assertEquals(lockRow(raw, "o/r#3")?.state, "released");

  feature(raw, "o/r#4", "running", "f4", "o/r#70");
  await acquire(job({ featureKey: "o/r#4", repo: REPO, lockMode: "exclusive" }, "f4"), app);
  pr(raw, "o/r#70", "converging", "c7");
  await release(job({ featureKey: "o/r#4", repo: REPO }, "f4"), app);
  const { releaseRepoLocksConfirmed } = await import("./repoLockStore.ts");
  assertEquals((await releaseRepoLocksConfirmed(data, engine, "c7")).confirmed, true, "cancelling the PR run frees its parent's cover");
  assertEquals(lockRow(raw, "o/r#4")?.state, "released");
});

test("review #4: a cancelled PR instance's delayed acquire creates no lock row", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "abandoned", "c1");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" })).granted, false);
  assertEquals(lockRow(raw, "o/r#50"), undefined);
});

test("review #4: a superseded PR instance's delayed acquire neither overwrites nor requeues its successor's hold", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c2" });
  feature(raw, "o/r#2", "running", "f2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" })).granted, false);
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c2" });
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued");
});

test("review #4: a released PR row is not revived by a stale instance after the PR settled", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#50'`);
  await releasePrRunLock(data, engine, "o/r#50");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("review #5: pr.reconverge's already-merged branch frees the PR run's lock", async () => {
  const { raw, app, published } = world();
  pr(raw, "o/r#50", "waiting_merge", "m1");
  await acquire(job({ prKey: "o/r#50", repo: REPO }, "m1"), app);
  feature(raw, "o/r#2", "running", "f2");
  await acquire(job({ featureKey: "o/r#2", repo: REPO, lockMode: "exclusive" }, "f2"), app);
  const { makeHandler: makeReconverge } = await import("../workers/reconverge/worker.ts");
  const submit = (async () => {
    throw new Error("must not reconverge a merged PR");
  }) as never;
  app.data.source = () => ({ on: () => {}, off: () => {}, emit: () => {} });
  await makeReconverge(submit, (async () => null) as never, async () => "merged")(job({ prKey: "o/r#50" }, "m1"), app);
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
  assertEquals(published.includes("o/r#2"), true);
});

test("review #5: the liveness-check merged branch frees the PR run's lock", async () => {
  const { raw, app } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquire(job({ prKey: "o/r#50", repo: REPO }, "c1"), app);
  const { makeHandler: makeLiveness } = await import("../workers/liveness-check/worker.ts");
  await makeLiveness({ readPrState: async () => ({ merged: true, state: "closed" }) as never })(job({ prKey: "o/r#50", repo: REPO, prNumber: 50 }, "c1"), app);
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("review #5: retireTerminalReviewWait's merged branch frees the PR run's lock (the shared terminal helper)", async () => {
  const { raw, app, data, engine } = world();
  pr(raw, "o/r#50", "waiting_review", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  const { releasePrRunLockBestEffort } = await import("./prTermination.ts");
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#50'`);
  await releasePrRunLockBestEffort(app.data, engine, "o/r#50", "test");
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("cancel: a successor that adopts the PR lock during cancellation cleanup keeps it (ownership fenced under the mutex)", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  // Hand the PR to successor c2 right AFTER cancel reads the PR owners, before it takes the repo mutex.
  const db = data.open();
  const racing = {
    ...data,
    open: () => ({
      ...db,
      exec: db.exec.bind(db),
      query: async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
        const rows = await db.query<T>(sql, params as never);
        if (sql.includes(`AS k, "repo" FROM "pull_requests"`)) {
          raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
          raw.exec(`UPDATE repo_locks SET process_key = 'c2' WHERE run_key = 'o/r#50'`);
        }
        return rows;
      },
    }),
  } as typeof data;
  await releaseRepoLocksForProcess(racing, engine, "c1");
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c2" });
});

test("review #6: a shared PR hold is parked in waiting_deps, so A→B→X→A cannot deadlock; it is taken back after", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_deps", "mA"); // A: waits on B
  pr(raw, "o/r#2", "converging", "cB"); // B: A's dependency
  feature(raw, "o/r#900", "running", "fX"); // X: an exclusive run
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA", now: "2026-01-01T00:00:01Z" });
  const x = await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#900", mode: "exclusive", processKey: "fX", now: "2026-01-01T00:00:02Z" });
  assertEquals(x.granted, false);
  const b = await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "cB", now: "2026-01-01T00:00:03Z" });
  assertEquals(b.granted, false, "B queues behind the exclusive X: the deadlock cycle without parking");
  // A enters waiting_deps: its shared hold is set aside, so X runs, then B.
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_deps", processKey: "mA" }, "2026-01-01T00:00:04Z"), "parked");
  assertEquals(lockRow(raw, "o/r#900")?.state, "held");
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1", "2026-01-01T00:00:05Z"), false); // still waits behind X
  await releaseRepoLock(full, engine, { repo: REPO, runKey: "o/r#900", now: "2026-01-01T00:00:06Z" });
  assertEquals(lockRow(raw, "o/r#2")?.state, "held");
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1"), true);
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
});

test("review #6: an exclusive PR hold is kept in waiting_deps; a run with no row reacquires trivially", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_deps", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "mA" });
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_deps", processKey: "mA" }), "kept");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#5"), true);
});

test("review #6: a parked hold is finalised by the PR's terminal release", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_deps", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
  await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_deps", processKey: "mA" });
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#1'`);
  await releasePrRunLock(full, engine, "o/r#1");
  assertEquals(lockRow(raw, "o/r#1")?.state, "released");
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1"), true);
  assertEquals(lockRow(raw, "o/r#1")?.state, "released");
});

test("review #7: a feature-owned PR parks its parent's shared hold in waiting_deps, breaking the A→B→X→A cycle", async () => {
  const { full, raw, engine } = world();
  feature(raw, "o/r#800", "running", "fA", "o/r#1"); // parent feature of PR A (retains its shared hold)
  pr(raw, "o/r#1", "waiting_deps", "mA");
  pr(raw, "o/r#2", "converging", "cB");
  feature(raw, "o/r#900", "running", "fX");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#800", mode: "shared", processKey: "fA", now: "2026-01-01T00:00:01Z" });
  assertEquals(await coveringRunFor(full, REPO, "o/r#1"), "o/r#800"); // PR A has no row of its own
  assertEquals((await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#900", mode: "exclusive", processKey: "fX", now: "2026-01-01T00:00:02Z" })).granted, false);
  assertEquals((await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#2", mode: "shared", processKey: "cB", now: "2026-01-01T00:00:03Z" })).granted, false);
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_deps", processKey: "mA" }, "2026-01-01T00:00:04Z"), "parked");
  assertEquals(lockRow(raw, "o/r#800")?.state, "parked");
  assertEquals(lockRow(raw, "o/r#900")?.state, "held", "X runs: the parked parent is not live and PR A is not an implicit holder");
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1", "2026-01-01T00:00:05Z"), false);
  await releaseRepoLock(full, engine, { repo: REPO, runKey: "o/r#900", now: "2026-01-01T00:00:06Z" });
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1"), true);
  assertEquals(lockRow(raw, "o/r#800")?.state, "held");
});

test("review #7: a parked parent hold is freed when its PR settles", async () => {
  const { full, raw, engine } = world();
  feature(raw, "o/r#800", "running", "fA", "o/r#1");
  pr(raw, "o/r#1", "waiting_deps", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#800", mode: "shared", processKey: "fA" });
  await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_deps", processKey: "mA" });
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#1'`);
  await releasePrRunLock(full, engine, "o/r#1");
  assertEquals(lockRow(raw, "o/r#800")?.state, "released");
});

test("review #7: cancel of a predecessor whose PR a successor owns (row not yet adopted) keeps the hold — fenced under the mutex", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
  // Successor c2 is published as PR owner right after the cancel reads the bound rows (row still bound to c1).
  const db = data.open();
  const racing = {
    ...data,
    open: () => ({
      ...db,
      exec: db.exec.bind(db),
      query: async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
        const rows = await db.query<T>(sql, params as never);
        if (sql.includes(`FROM "repo_locks" l WHERE l."process_key" = ?`)) raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
        return rows;
      },
    }),
  } as typeof data;
  await releaseRepoLocksForProcess(racing, engine, "c1");
  assertEquals(lockRow(raw, "o/r#50"), { state: "held", process_key: "c1" });
});

test("review #8: cancelling a feature whose PR is live in its own instance keeps the parent hold until the PR settles", async () => {
  const { raw, app, data, engine } = world();
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  await acquire(job({ featureKey: "o/r#1", repo: REPO, lockMode: "exclusive" }, "f1"), app);
  pr(raw, "o/r#50", "converging", "c1");
  const { releaseRepoLocksConfirmed } = await import("./repoLockStore.ts");
  assertEquals((await releaseRepoLocksConfirmed(data, engine, "f1")).confirmed, true, "a retained cover is not a leak of the cancelled feature");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held", "the live PR stays protected by its parent's exclusive hold");
  feature(raw, "o/r#3", "running", "f3");
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#3", mode: "shared", processKey: "f3" })).granted, false);
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#50'`);
  await releasePrRunLock(data, engine, "o/r#50");
  assertEquals(lockRow(raw, "o/r#1")?.state, "released");
});

test("review #10: a delayed park is fenced on the owner — a successor owner's active hold is never parked", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "converging", "c2"); // successor c2 owns the PR now; the stale pass read waiting_deps under mA
  feature(raw, "o/r#900", "running", "fX");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "c2", now: "2026-01-01T00:00:01Z" });
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#900", mode: "exclusive", processKey: "fX", now: "2026-01-01T00:00:02Z" });
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_deps", processKey: "mA" }), "stale");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  assertEquals(lockRow(raw, "o/r#900")?.state, "queued", "the exclusive run is not admitted alongside the successor");
  // Same owner, but the stage moved on (resumed): also stale.
  raw.exec(`UPDATE pull_requests SET status = 'waiting_merge', process_key = 'mA' WHERE pr_key = 'o/r#1'`);
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_lane", processKey: "mA" }), "stale");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
});

test("review #10: merge-stall remediation cannot claim the lock while the PR is lane- or deps-parked", async () => {
  for (const stage of ["waiting_lane", "waiting_deps"]) {
    const { full, raw, engine } = world();
    pr(raw, "o/r#1", stage, "mA");
    await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
    assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: stage, processKey: "mA" }), "parked");
    assertEquals(await claimMergeWorkLock(full, engine, "o/r#1"), false, `${stage}: probe keeps waiting`);
    assertEquals(lockRow(raw, "o/r#1")?.state, "parked", `${stage}: the probe did not take the hold back`);
    raw.exec(`UPDATE pull_requests SET status = 'waiting_merge' WHERE pr_key = 'o/r#1'`);
    assertEquals(await claimMergeWorkLock(full, engine, "o/r#1"), true);
    assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  }
});

test("review #11: a stale merge-stall probe cannot touch a successor owner's holds before its ownership fence", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "converging", "c2"); // successor c2 owns the PR; the probe belongs to retired merge loop mA
  feature(raw, "o/r#900", "running", "fX");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "c2", now: "2026-01-01T00:00:01Z" });
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#900", mode: "exclusive", processKey: "fX", now: "2026-01-01T00:00:02Z" });
  raw.exec(`UPDATE repo_locks SET state = 'queued' WHERE run_key = 'o/r#1'`); // a reacquire would requeue + regrant
  assertEquals(await claimMergeWorkLock(full, engine, "o/r#1", undefined, "mA"), false, "stale owner is refused");
  assertEquals(lockRow(raw, "o/r#1")?.state, "queued", "the successor's row is untouched");
  assertEquals(lockRow(raw, "o/r#900")?.state, "queued", "no exclusive grant alongside the successor");
  await claimMergeWorkLock(full, engine, "o/r#1", undefined, "c2"); // the true owner still may reacquire
});

// Human decision on PR #1364 (option c): a parent's hold covers its child PR only in the PR's own repo.
// A cross-repository child locks its repo in its own right; the parent keeps no hold elsewhere.
test("decision (c): a cross-repository feature PR does not retain its parent's hold — release and cancel free it", async () => {
  const { raw, app, data, engine, published } = world();
  const ISSUE = "i/x";
  const xfeature = (key: string, pk: string, prKey: string) =>
    raw
      .prepare(
        `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
         VALUES (?, ?, 1, 'u', 'main', 'running', ?, ?, 't', 't')`,
      )
      .run(key, ISSUE, pk, prKey);
  xfeature("i/x#1", "f1", "o/r#50");
  assertEquals((await acquire(job({ featureKey: "i/x#1", repo: ISSUE, lockMode: "exclusive" }, "f1"), app)).lockGranted, true);
  pr(raw, "o/r#50", "converging", "c1");
  assertEquals(await coveringRunFor(data, REPO, "o/r#50"), null, "the issue-repo hold does not cover a PR in another repo");
  feature(raw, "i/x#9", "running", "f9");
  raw.exec(`UPDATE feature_runs SET repo = '${ISSUE}' WHERE feature_key = 'i/x#9'`);
  assertEquals((await acquireRepoLock(data, engine, { repo: ISSUE, runKey: "i/x#9", mode: "shared", processKey: "f9" })).granted, false);
  await release(job({ featureKey: "i/x#1", repo: ISSUE }, "f1"), app);
  assertEquals(lockRow(raw, "i/x#1")?.state, "released", "not retained while the cross-repo PR is live");
  assertEquals(published.includes("i/x#9"), true, "the issue repo's waiter is granted");
  await releaseRepoLock(data, engine, { repo: ISSUE, runKey: "i/x#9" });
  // Cancel of a feature whose cross-repo PR is live frees its hold too, and confirms.
  xfeature("i/x#2", "f2", "o/r#60");
  await acquire(job({ featureKey: "i/x#2", repo: ISSUE, lockMode: "exclusive" }, "f2"), app);
  pr(raw, "o/r#60", "converging", "c6");
  const { releaseRepoLocksConfirmed } = await import("./repoLockStore.ts");
  assertEquals((await releaseRepoLocksConfirmed(data, engine, "f2")).confirmed, true);
  assertEquals(lockRow(raw, "i/x#2")?.state, "released");
});

test("decision (c): exclusive features in repos A and B handing PRs into each other's repo no longer deadlock", async () => {
  const { raw, app, published } = world();
  const A = "i/x";
  const B = REPO;
  // Feature A (issue in A) opens a PR in B; feature B (issue in B) opens a PR in A.
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
       VALUES ('i/x#1', ?, 1, 'u', 'main', 'running', 'fA', 'o/r#50', 't', 't')`,
    )
    .run(A);
  feature(raw, "o/r#2", "running", "fB", "i/x#60");
  assertEquals((await acquire(job({ featureKey: "i/x#1", repo: A, lockMode: "exclusive" }, "fA"), app)).lockGranted, true);
  assertEquals((await acquire(job({ featureKey: "o/r#2", repo: B, lockMode: "exclusive" }, "fB"), app)).lockGranted, true);
  pr(raw, "o/r#50", "converging", "cB");
  raw
    .prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('i/x#60', ?, 60, 'u', 'converging', 'cA', 't', 't')`)
    .run(A);
  // Each child PR locks its own repo in its own right, queueing behind the other feature's hold.
  assertEquals((await acquire(job({ prKey: "o/r#50", repo: B }, "cB"), app)).lockGranted, false);
  assertEquals((await acquire(job({ prKey: "i/x#60", repo: A }, "cA"), app)).lockGranted, false);
  // The features' converge cells end: neither retains a hold for a PR in another repo, so both PRs are granted.
  await release(job({ featureKey: "i/x#1", repo: A }, "fA"), app);
  await release(job({ featureKey: "o/r#2", repo: B }, "fB"), app);
  assertEquals(lockRow(raw, "i/x#1")?.state, "released");
  assertEquals(lockRow(raw, "o/r#2")?.state, "released");
  assertEquals(published.includes("o/r#50") && published.includes("i/x#60"), true, "both child PRs are woken");
  assertEquals((await acquire(job({ prKey: "o/r#50", repo: B }, "cB"), app)).lockGranted, true);
  assertEquals((await acquire(job({ prKey: "i/x#60", repo: A }, "cA"), app)).lockGranted, true);
});

test("review #11: committed merge work records its claim, so lane parking can't strip the hold from in-flight remediation", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_merge", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
  assertEquals(await commitMergeWork(full, engine, "o/r#1"), true, "CI-fix / rebase claim");
  const status = () => (raw.prepare(`SELECT status FROM pull_requests WHERE pr_key = 'o/r#1'`).get() as { status: string }).status;
  assertEquals(status(), "merging", "the claim is recorded as the merging stage");
  // The poller's delayed lane park (read waiting_merge before the claim) is now stale.
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_merge", processKey: "mA", moveTo: "waiting_lane" }), "stale");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
  assertEquals(status(), "merging");
});

test("review #11: lane parking moves the stage atomically; a merge claim then refuses, and a held lane refuses a merge", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_merge", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_merge", processKey: "mA", moveTo: "waiting_lane" }), "parked");
  assertEquals((raw.prepare(`SELECT status FROM pull_requests WHERE pr_key = 'o/r#1'`).get() as { status: string }).status, "waiting_lane");
  assertEquals(await commitMergeWork(full, engine, "o/r#1"), false, "no work while lane-parked");
  assertEquals(lockRow(raw, "o/r#1")?.state, "parked");
  raw.exec(`UPDATE pull_requests SET status = 'waiting_merge' WHERE pr_key = 'o/r#1'`);
  assertEquals(await commitMergeWork(full, engine, "o/r#1", async () => true), false, "a held lane refuses a merge claim");
  assertEquals(await commitMergeWork(full, engine, "o/r#1", async () => false), true);
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
});

test("decision (c): parking and reacquiring a cross-repo PR never touches a hold in the issue repo", async () => {
  const { raw, app, data, engine } = world();
  const ISSUE = "i/x";
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
       VALUES ('i/x#1', ?, 1, 'u', 'main', 'running', 'f1', 'o/r#50', 't', 't')`,
    )
    .run(ISSUE);
  // The feature still holds the issue repo (its converge cell has not ended); its PR locks its own repo.
  await acquire(job({ featureKey: "i/x#1", repo: ISSUE, lockMode: "shared" }, "f1"), app);
  pr(raw, "o/r#50", "waiting_deps", "c6");
  assertEquals((await acquire(job({ prKey: "o/r#50", repo: REPO }, "c6"), app)).lockGranted, true);
  assertEquals(await parkPrRunSharedHold(data, engine, "o/r#50", { status: "waiting_deps", processKey: "c6" }), "parked");
  assertEquals(lockRow(raw, "o/r#50")?.state, "parked");
  assertEquals(lockRow(raw, "i/x#1")?.state, "held", "the parent's issue-repo hold is not the PR's to park");
  assertEquals(await reacquireParkedPrRunLock(data, engine, "o/r#50"), true);
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
  // The PR settling does not strip the still-running parent's issue-repo hold.
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#50'`);
  await releasePrRunLock(data, engine, "o/r#50");
  assertEquals(lockRow(raw, "i/x#1")?.state, "held");
});

test("review #13: a parent-covered PR run is granted only once this instance is the PR's published owner", async () => {
  const { data, raw, engine, app } = world();
  feature(raw, "o/r#1", "running", "f1", "o/r#50");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "exclusive", processKey: "f1" });
  // Before submitPr publishes ownership: no PR row yet.
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c1"), app), { lockGranted: false }, "unpublished: no grant");
  pr(raw, "o/r#50", "converging", null);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c1"), app), { lockGranted: false }, "null owner: no grant");
  raw.exec(`UPDATE pull_requests SET process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c1"), app), { lockGranted: false }, "another owner: no grant");
  assertEquals(await acquire(job({ prKey: "o/r#50", repo: REPO }, "c2"), app), { lockGranted: true }, "the published owner is covered");
  assertEquals(lockRow(raw, "o/r#50"), undefined, "no second lock row behind its own parent");
});

test("review #13: a merge-work claim is fenced on the PR owner and stage; a zero-row update is not a claim", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_merge", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
  const status = () => (raw.prepare(`SELECT status FROM pull_requests WHERE pr_key = 'o/r#1'`).get() as { status: string }).status;
  // A successor took ownership at `converging`: the retired loop's probe must not claim.
  raw.exec(`UPDATE pull_requests SET status = 'converging', process_key = 'cB' WHERE pr_key = 'o/r#1'`);
  assertEquals(await commitMergeWork(full, engine, "o/r#1", undefined, undefined, "mA"), false, "retired owner refused");
  raw.exec(`UPDATE pull_requests SET process_key = 'mA' WHERE pr_key = 'o/r#1'`);
  assertEquals(await commitMergeWork(full, engine, "o/r#1", undefined, undefined, "mA"), false, "converging stage refused");
  assertEquals(status(), "converging");
  raw.exec(`UPDATE pull_requests SET status = 'waiting_merge' WHERE pr_key = 'o/r#1'`);
  assertEquals(await commitMergeWork(full, engine, "o/r#1", undefined, undefined, "mB"), false, "a non-owner refused");
  assertEquals(await commitMergeWork(full, engine, "o/r#1", undefined, undefined, "mA"), true, "the owner claims");
  assertEquals(status(), "merging");
  assertEquals(await commitMergeWork(full, engine, "o/r#1", undefined, undefined, "mA"), true, "an idempotent re-claim by the owner");
});

test("review #1364: reacquiring an already-held PR hold skips the repository-history scan", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_merge", "mA");
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
  let scans = 0;
  const open = full.open;
  full.open = () => {
    const db = open();
    return {
      ...db,
      exec: db.exec.bind(db),
      query: (sql: string, args?: unknown[]) => {
        if (sql.includes("__tracking")) scans++;
        return db.query(sql, args);
      },
    };
  };
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1"), true);
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#7"), true); // no row at all
  assertEquals(scans, 0, "nothing parked or queued → no tracking-view scan");
  assertEquals(await parkPrRunSharedHold(full, engine, "o/r#1", { status: "waiting_merge", processKey: "mA" }), "parked");
  scans = 0;
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1"), true);
  assertEquals(scans > 0, true, "a parked hold still scans before regranting");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
});

test("review #6: abandonClosedPr's release spares a resubmitted live successor's lock (settled fence under the mutex)", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c2" });
  const { releasePrRunLockBestEffort } = await import("./prTermination.ts");
  await releasePrRunLockBestEffort(data, engine, "o/r#50", "abandonClosedPr", { onlyIfPrSettled: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
  raw.exec(`UPDATE pull_requests SET status = 'abandoned' WHERE pr_key = 'o/r#50'`);
  await releasePrRunLockBestEffort(data, engine, "o/r#50", "abandonClosedPr", { onlyIfPrSettled: true });
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

for (const variant of ["late association", "restart from a parked parent"] as const) {
  test(`review #6: a PR holding its own row AND a parent hold collapses to one hold on reacquire (${variant})`, async () => {
    const { data, raw, engine } = world();
    pr(raw, "o/r#50", "converging", "c1");
    feature(raw, "o/r#1", "running", "f1", variant === "restart from a parked parent" ? "o/r#50" : null);
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "f1" });
    if (variant === "restart from a parked parent") raw.exec(`UPDATE repo_locks SET state = 'parked' WHERE run_key = 'o/r#1'`);
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
    if (variant === "late association") {
      raw.exec(`UPDATE feature_runs SET pr_key = 'o/r#50' WHERE feature_key = 'o/r#1'`);
      raw.exec(`UPDATE repo_locks SET state = 'parked' WHERE run_key IN ('o/r#1','o/r#50')`);
    }
    feature(raw, "o/r#2", "running", "f2");
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "f2" });
    // Re-acquire loop: must converge on the single parent hold, never wait on two rows forever.
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) ok = await reacquireParkedPrRunLock(data, engine, "o/r#50");
    assertEquals(lockRow(raw, "o/r#50")?.state, "released");
    const states = [lockRow(raw, "o/r#1")?.state, lockRow(raw, "o/r#2")?.state];
    // Exactly one of the parent / exclusive waiter holds; progress is possible (no two-row wait).
    assertEquals(states.filter((s) => s === "held").length, 1);
  });
}

test("review #8: releasePrRunLock is settledness-fenced by default (merged write then a resubmitted successor)", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "converging", "c2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c2" });
  assertEquals(await releasePrRunLock(data, engine, "o/r#50"), false);
  const { releasePrRunLockBestEffort } = await import("./prTermination.ts");
  await releasePrRunLockBestEffort(data, engine, "o/r#50", "mark-merged");
  assertEquals(lockRow(raw, "o/r#50")?.state, "held");
  raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#50'`);
  assertEquals(await releasePrRunLock(data, engine, "o/r#50"), true);
  assertEquals(lockRow(raw, "o/r#50")?.state, "released");
});

test("review #8: reacquiring an already-held PR hold never reads the repo's whole lock history", async () => {
  const { full, raw, engine } = world();
  pr(raw, "o/r#1", "waiting_merge", "mA");
  for (let i = 0; i < 5; i++) {
    pr(raw, `o/r#${100 + i}`, "converging", `t${i}`);
    await acquireRepoLock(full, engine, { repo: REPO, runKey: `o/r#${100 + i}`, mode: "shared", processKey: `t${i}` });
    raw.exec(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#${100 + i}'`);
    await releasePrRunLock(full, engine, `o/r#${100 + i}`);
  }
  await acquireRepoLock(full, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "mA" });
  let historyReads = 0;
  const open = full.open;
  full.open = () => {
    const db = open();
    return {
      ...db,
      exec: db.exec.bind(db),
      query: (sql: string, args?: unknown[]) => {
        if (/FROM "repo_locks" WHERE "repo" = \? COLLATE NOCASE$/.test(sql.trim())) historyReads++;
        return db.query(sql, args);
      },
    };
  };
  assertEquals(await reacquireParkedPrRunLock(full, engine, "o/r#1"), true);
  assertEquals(historyReads, 0, "only the PR's own live rows are read");
  assertEquals(lockRow(raw, "o/r#1")?.state, "held");
});

test("poller reacquire is fenced on the observed owner+stage: a successor that took the PR mid-pass keeps its holds (issue #1364 review)", async () => {
  const { raw, data, engine, app } = world();
  pr(raw, "o/r#50", "waiting_merge", "m1");
  assertEquals((await acquire(job({ prKey: "o/r#50", repo: REPO }, "m1"), app)).lockGranted, true);
  // A successor converge run adopts the PR (owner + stage change) after the poller read its row.
  raw.exec(`UPDATE pull_requests SET status = 'converging', process_key = 'c2' WHERE pr_key = 'o/r#50'`);
  const before = lockRow(raw, "o/r#50");
  for (const status of ["waiting_merge", "waiting_deps", "waiting_lane"]) {
    assertEquals(await reacquireParkedPrRunLock(data, engine, "o/r#50", undefined, { status, processKey: "m1" }), false, `${status}: stale pass refused`);
  }
  assertEquals(lockRow(raw, "o/r#50"), before, "no lock mutation on a stale pass");
  // Same owner but moved stage is also stale.
  assertEquals(await reacquireParkedPrRunLock(data, engine, "o/r#50", undefined, { status: "waiting_merge", processKey: "c2" }), false);
  // The matching expectation proceeds.
  assertEquals(await reacquireParkedPrRunLock(data, engine, "o/r#50", undefined, { status: "converging", processKey: "c2" }), true);
});
