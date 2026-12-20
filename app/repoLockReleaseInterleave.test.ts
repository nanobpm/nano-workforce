// Interleaving stress for the operator lock release (issue #1619, deferred from PR #1612's review):
// an operator release racing a PR handoff (the PR run moving to a successor incarnation), then a
// redelivered `lock.acquire`. Whatever the order, the release must stay final for the incarnation
// that owned the run when it landed, and the exclusive waiter must be granted.
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { freshData } from "../test/reconcileDb.ts";
import { acquireRepoLock, LOCK_GRANTED_MESSAGE, rebindRepoLock, releaseRepoLock, withRepoLock } from "./repoLockStore.ts";

const REPO = "o/r";
const PR = "o/r#2";
const WAITER = "o/r#3";

function world() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const published: { name: string; correlationKey?: string }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: engine double — only publishMessage is exercised.
  const engine: any = { publishMessage: async (m: { name: string; correlationKey?: string }) => void published.push(m) };
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, ?, 2, 'u', 'converging', 'p-pr1', 't', 't')`).run(PR, REPO);
  return { data, raw, engine, published };
}

// The waiter's run row is written after the PR acquires, so it is not yet an implicit (row-less) holder.
function waiterRun(raw: DatabaseSync) {
  raw.prepare(
    `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at)
     VALUES (?, ?, 3, 'u', 'main', 'running', 'p-w', 't', 't')`,
  ).run(WAITER, REPO);
}

const row = (raw: DatabaseSync, key: string) => raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = ?`).get(key) as { state: string; process_key: string | null };

/** A PR handoff: the successor incarnation takes ownership of the PR run and adopts its hold. */
async function handoff(w: ReturnType<typeof world>, to: string, observe?: (releasedFirst: boolean) => void): Promise<void> {
  await withRepoLock(REPO, async () => {
    // Observed inside the repo mutex, independently of the tombstone's binding: did the release land first?
    observe?.(row(w.raw, PR).state === "released");
    w.raw.prepare(`UPDATE pull_requests SET process_key = ? WHERE pr_key = ?`).run(to, PR);
  });
  await rebindRepoLock(w.data, { repo: REPO, runKey: PR, processKey: to });
}

async function setup() {
  const w = world();
  assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, mode: "shared", processKey: "p-pr1" })).granted, true);
  waiterRun(w.raw);
  assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: WAITER, mode: "exclusive", processKey: "p-w" })).granted, false);
  return w;
}

function assertReleaseHolds(w: ReturnType<typeof world>) {
  assertEquals(row(w.raw, PR).state, "released");
  assertEquals(row(w.raw, WAITER).state, "held");
  assertEquals(w.published.some((m) => m.name === LOCK_GRANTED_MESSAGE && m.correlationKey === WAITER), true);
}

test("issue #1619: handoff BEFORE the operator release — the tombstone binds the successor, whose redelivered acquire cannot revive it", async () => {
  const w = await setup();
  await handoff(w, "p-pr2");
  assertEquals((await releaseRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, releaseImplicit: true })).released, true);
  assertEquals(row(w.raw, PR).process_key, "p-pr2");
  for (const pk of ["p-pr2", "p-pr1"]) {
    assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, mode: "shared", processKey: pk })).granted, false);
  }
  assertReleaseHolds(w);
});

test("issue #1619: operator release BEFORE the handoff — the late rebind cannot resurrect the tombstone and the predecessor's redelivered acquire is refused", async () => {
  const w = await setup();
  assertEquals((await releaseRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, releaseImplicit: true })).released, true);
  assertEquals(row(w.raw, PR).process_key, "p-pr1");
  await handoff(w, "p-pr2");
  assertEquals(row(w.raw, PR).state, "released");
  assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, mode: "shared", processKey: "p-pr1" })).granted, false);
  assertReleaseHolds(w);
});

test("issue #1619: release, handoff and a redelivered acquire fired CONCURRENTLY — the release still holds and the waiter is granted", async () => {
  for (let i = 0; i < 25; i++) {
    const w = await setup();
    // Interleave start order across iterations; the repo mutex serialises them in some order.
    let releasedFirst: boolean | undefined;
    const ops = [
      () => releaseRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, releaseImplicit: true }),
      () => handoff(w, "p-pr2", (r) => (releasedFirst = r)),
    ];
    if (i % 2) ops.reverse();
    await Promise.all(ops.map((f) => f()));
    // The release-time owner is established from the observed order, NOT read back from the tombstone,
    // so an incorrect binding fails here instead of being replayed as if it were correct.
    assertEquals(typeof releasedFirst, "boolean");
    const owner = releasedFirst ? "p-pr1" : "p-pr2";
    assertEquals(row(w.raw, PR).process_key, owner);
    // Redeliveries from BOTH incarnations (the release-time owner and the other) must be refused.
    for (const pk of [owner, owner === "p-pr1" ? "p-pr2" : "p-pr1"]) {
      assertEquals((await acquireRepoLock(w.data, w.engine, { repo: REPO, runKey: PR, mode: "shared", processKey: pk })).granted, false);
    }
    assertReleaseHolds(w);
  }
});
