// `nwf lock status` / `nwf lock release` (issue #1320): the lock read model and the operator override,
// against the REAL migrated schema and the real acquire/release primitives.
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import listRepoLocks from "../operations/listRepoLocks.ts";
import releaseRepoLockOperator from "../operations/releaseRepoLockOperator.ts";
import { freshData } from "../test/reconcileDb.ts";
import { acquireRepoLock, withRepoLock } from "./repoLockStore.ts";
import { buildRepoLockView, repoLockViews } from "./repoLockView.ts";

const REPO = "o/r";

function world() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW IF NOT EXISTS plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const published: { name: string; correlationKey?: string }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: engine double — only publishMessage is exercised.
  const engine: any = { publishMessage: async (m: { name: string; correlationKey?: string }) => void published.push(m) };
  return { data, raw, engine, published };
}

function feature(raw: DatabaseSync, key: string, processKey: string) {
  raw.prepare(
    `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
     VALUES (?, ?, 1, 'u', 'main', 'running', ?, NULL, 't', 't')`,
  ).run(key, REPO, processKey);
}

function call(body: unknown, query = "") {
  return {
    // biome-ignore lint/suspicious/noExplicitAny: request double.
    req: { method: "GET", path: "/", query: new URLSearchParams(query), headers: new Headers(), text: async () => "" } as any,
    params: {},
    query: {},
    body,
  };
}

test("buildRepoLockView: exclusive pending drains behind holders, queue is FIFO with positions", () => {
  const v = buildRepoLockView(
    REPO,
    [
      { repo: REPO, run_key: "a", mode: "shared", state: "held", requested_at: "1", granted_at: "1", process_key: "pa" },
      { repo: REPO, run_key: "c", mode: "shared", state: "queued", requested_at: "3", granted_at: null, process_key: "pc" },
      { repo: REPO, run_key: "b", mode: "exclusive", state: "queued", requested_at: "2", granted_at: null, process_key: "pb" },
    ],
    ["legacy", "a"],
  );
  assertEquals(v.holders.map((h) => [h.runKey, h.implicit]), [["a", false], ["legacy", true]]);
  assertEquals(v.queue.map((q) => [q.runKey, q.position, q.waitingFor]), [["b", 1, ["a", "legacy"]], ["c", 2, ["b"]]]);
  assertEquals(v.exclusivePending, "b");
  assertEquals(v.draining, 2);
  assertEquals(v.summary, "exclusive pending: b, draining 2 runs");
});

test("buildRepoLockView: a held exclusive is not 'pending'", () => {
  const v = buildRepoLockView(REPO, [{ repo: REPO, run_key: "x", mode: "exclusive", state: "held", requested_at: "1", granted_at: "1", process_key: null }], []);
  assertEquals([v.exclusivePending, v.draining, v.summary], [null, 0, "exclusive held: x"]);
});

test("listRepoLocks + releaseRepoLockOperator: operator release frees the holder and grants the waiter", async () => {
  const { data, raw, engine, published } = world();
  feature(raw, "o/r#1", "p1");
  feature(raw, "o/r#2", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p1" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  const logs: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double.
  const app: any = { data, engine, log: { info: (m: string) => logs.push(m), warn: () => {}, error: () => {}, debug: () => {} } } as AppApi;

  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const st: any = await listRepoLocks(call(undefined, "repo=O/R"), app);
  assertEquals(st.status, 200);
  assertEquals(st.body.items[0].exclusivePending, "o/r#2");
  assertEquals(st.body.items[0].queue[0].waitingFor, ["o/r#1"]);

  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const bad: any = await releaseRepoLockOperator(call({ repo: REPO }), app);
  assertEquals(bad.status, 400);

  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const rel: any = await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#1", actor: "alice", reason: "stuck" }), app);
  assertEquals([rel.status, rel.body.released, rel.body.granted], [200, true, ["o/r#2"]]);
  assertEquals(published.some((m) => m.correlationKey === "o/r#2"), true);
  assertEquals(logs.some((l) => l.includes("audit: lock release") && l.includes("actor=alice")), true);
  const after = await repoLockViews(data, REPO);
  assertEquals(after[0].summary, "exclusive held: o/r#2");

  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const again: any = await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#1" }), app);
  assertEquals([again.status, again.body.released], [404, false]);
});

test("releaseRepoLockOperator: an implicit legacy holder is released (tombstoned) and the exclusive waiter granted", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#9", "p9"); // legacy run: tracked in flight, no lock row
  feature(raw, "o/r#2", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  const before = await repoLockViews(data, REPO);
  assertEquals(before[0].holders.map((h) => [h.runKey, h.implicit]), [["o/r#9", true]]);
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double.
  const app: any = { data, engine, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as AppApi;
  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const rel: any = await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#9" }), app);
  assertEquals([rel.status, rel.body.released, rel.body.granted], [200, true, ["o/r#2"]]);
  // A run key that is neither a row nor an implicit holder is still a 404 (no phantom tombstone).
  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const none: any = await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#404" }), app);
  assertEquals([none.status, none.body.released], [404, false]);
});

test("releaseRepoLockOperator: releasing a feature hold that covers a live child PR frees the repo for an exclusive waiter", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "p1");
  raw.exec(`UPDATE feature_runs SET pr_key = 'o/r#50' WHERE feature_key = 'o/r#1'`);
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES ('o/r#50', ?, 50, 'u', 'converging', 't', 't')`).run(REPO);
  feature(raw, "o/r#2", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p1" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  const before = await repoLockViews(data, REPO);
  assertEquals(before[0].holders.map((h) => [h.runKey, h.implicit]), [["o/r#1", false]]);
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double.
  const app: any = { data, engine, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as AppApi;
  // biome-ignore lint/suspicious/noExplicitAny: response double.
  const rel: any = await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#1" }), app);
  assertEquals([rel.status, rel.body.released, rel.body.granted], [200, true, ["o/r#2"]]);
  const after = await repoLockViews(data, REPO);
  assertEquals(after[0].summary, "exclusive held: o/r#2");
});

test("operator tombstones are fenced to the run's incarnation: a redelivered acquire cannot revive them (#1320 review)", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "p1");
  raw.exec(`UPDATE feature_runs SET pr_key = 'o/r#50' WHERE feature_key = 'o/r#1'`);
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('o/r#50', ?, 50, 'u', 'converging', 'p50', 't', 't')`).run(REPO);
  feature(raw, "o/r#9", "p9"); // implicit legacy holder
  feature(raw, "o/r#2", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p1" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double.
  const app: any = { data, engine, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as AppApi;
  await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#1" }), app);
  await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#9" }), app);
  assertEquals((await repoLockViews(data, REPO))[0].summary, "exclusive held: o/r#2");
  // Duplicate acquires from the SAME incarnations (child PR + legacy holder) must not requeue the tombstones.
  for (const [runKey, processKey] of [["o/r#50", "p50"], ["o/r#9", "p9"]]) {
    const r = await acquireRepoLock(data, engine, { repo: REPO, runKey, mode: "shared", processKey });
    assertEquals(r.granted, false, `${runKey} duplicate acquire is not granted`);
  }
  const rows = raw.prepare(`SELECT run_key, state FROM repo_locks WHERE run_key IN ('o/r#50','o/r#9') ORDER BY run_key`).all();
  assertEquals(rows.map((r) => [r.run_key, r.state]), [["o/r#50", "released"], ["o/r#9", "released"]]);
  assertEquals((await repoLockViews(data, REPO))[0].summary, "exclusive held: o/r#2");
});

test("operator release binds an existing NULL- or predecessor-bound row to the current owner, so its next acquire cannot revive it (#1320 review)", async () => {
  for (const bound of [null, "p-old"]) {
    const { data, raw, engine } = world();
    feature(raw, "o/r#1", "p1");
    feature(raw, "o/r#2", "p2");
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p1" });
    await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
    raw.prepare(`UPDATE repo_locks SET process_key = ? WHERE run_key = 'o/r#1'`).run(bound);
    // biome-ignore lint/suspicious/noExplicitAny: AppApi double.
    const app: any = { data, engine, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as AppApi;
    await releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#1" }), app);
    assertEquals((await repoLockViews(data, REPO))[0].summary, "exclusive held: o/r#2", `bound=${bound}`);
    const r = await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p1" });
    assertEquals(r.granted, false, `bound=${bound}: the current owner's acquire is not granted`);
    const row = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = 'o/r#1'`).get();
    assertEquals([row?.state, row?.process_key], ["released", "p1"], `bound=${bound}`);
  }
});

test("operator release resolves the tombstone owner UNDER the repo mutex: an ownership handoff that lands before the mutex binds to the NEW owner (#1320 review)", async () => {
  const { data, raw, engine } = world();
  feature(raw, "o/r#1", "p-old");
  feature(raw, "o/r#2", "p2");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-old" });
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" });
  raw.prepare(`UPDATE repo_locks SET process_key = NULL WHERE run_key = 'o/r#1'`).run();
  // Hold the repo mutex so the release scans before it, then hand the run to a new incarnation.
  let unblock: () => void = () => {};
  const gate = new Promise<void>((r) => {
    unblock = r;
  });
  let entered: () => void = () => {};
  const inMutex = new Promise<void>((r) => {
    entered = r;
  });
  const holder = withRepoLock(REPO, async () => {
    entered();
    await gate;
  });
  await inMutex;
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double.
  const app: any = { data, engine, log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } } as AppApi;
  const release = releaseRepoLockOperator(call({ repo: REPO, runKey: "o/r#1" }), app);
  await new Promise((r) => setTimeout(r, 20)); // let the release take its pre-mutex scan
  raw.prepare(`UPDATE feature_runs SET process_key = 'p-new' WHERE feature_key = 'o/r#1'`).run();
  unblock();
  await holder;
  await release;
  const row = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = 'o/r#1'`).get();
  assertEquals([row?.state, row?.process_key], ["released", "p-new"]);
  const r = await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#1", mode: "shared", processKey: "p-new" });
  assertEquals(r.granted, false, "the new owner's acquire cannot revive the operator tombstone");
});
