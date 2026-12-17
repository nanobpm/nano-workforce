// Issue #1316: the repo lock on a PR run (convergence-loop.bpmn) — run key `prKey`, the feature-run
// handoff covered by its parent's lock, the merge-stage rebind, and release on cancel / abandon / merge.
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { noopLog } from "../test/log.ts";
import { freshData } from "../test/reconcileDb.ts";
import acquire from "../workers/lock-acquire/worker.ts";
import release from "../workers/lock-release/worker.ts";
import { makeHandler as makeMarkMerged } from "../workers/mark-merged/worker.ts";
import {
  acquireRepoLock,
  coveringRunFor,
  lockRunKeyOf,
  rebindRepoLock,
  releasePrRunLock,
  releaseRepoLock,
  releaseRepoLocksForProcess,
} from "./repoLockStore.ts";
import { abandonClosedPr } from "./service.ts";

const REPO = "o/r";

function world() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW IF NOT EXISTS feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW IF NOT EXISTS pull_requests__tracking AS SELECT *, status AS derived_status FROM pull_requests`);
  const published: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: engine double — only publishMessage is exercised.
  const engine: any = { publishMessage: async (m: { correlationKey?: string }) => void published.push(String(m.correlationKey)) };
  // A minimal `table()` surface over the same raw DB for the row-level writers (mark-merged, abandon).
  const table = (name: string, key: string) => {
    const where = (q: Record<string, unknown>) => {
      const ks = Object.keys(q);
      return { sql: ks.length ? ` WHERE ${ks.map((k) => `"${k}" = ?`).join(" AND ")}` : "", args: ks.map((k) => q[k]) as never[] };
    };
    const find = async (q: Record<string, unknown> = {}) => {
      const w = where(q);
      return raw.prepare(`SELECT * FROM "${name}"${w.sql}`).all(...w.args).map((r) => ({ ...r }));
    };
    return {
      find,
      findOne: async (q: Record<string, unknown>) => (await find(q))[0] ?? null,
      get: async (k: unknown) => (await find({ [key]: k }))[0],
      insert: async (row: Record<string, unknown>) => {
        const ks = Object.keys(row);
        raw.prepare(`INSERT INTO "${name}" (${ks.map((k) => `"${k}"`).join(",")}) VALUES (${ks.map(() => "?").join(",")})`).run(...(ks.map((k) => row[k]) as never[]));
      },
      update: async (k: unknown, patch: Record<string, unknown>) => {
        const ks = Object.keys(patch);
        raw.prepare(`UPDATE "${name}" SET ${ks.map((c) => `"${c}" = ?`).join(",")} WHERE "${key}" = ?`).run(...(ks.map((c) => patch[c]) as never[]), k as never);
      },
    };
  };
  // biome-ignore lint/suspicious/noExplicitAny: DataLayer double — raw SQL plus the table() surface above.
  const full: any = { open: data.open, table };
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double — data, engine and log only.
  const app: any = { data: full, engine, log: noopLog() };
  return { data, full, raw, engine, published, app };
}
function pr(raw: DatabaseSync, key: string, status: string, processKey: string | null = null) {
  raw
    .prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES (?, ?, ?, 'u', ?, ?, 't', 't')`)
    .run(key, REPO, Number(key.split("#")[1]), status, processKey);
}
function feature(raw: DatabaseSync, key: string, status: string, processKey: string, prKey: string | null = null) {
  raw
    .prepare(
      `INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at)
       VALUES (?, ?, 1, 'u', 'main', ?, ?, ?, 't', 't')`,
    )
    .run(key, REPO, status, processKey, prKey);
}
const lockRow = (raw: DatabaseSync, runKey: string) => {
    const r = raw.prepare(`SELECT state, process_key FROM repo_locks WHERE run_key = ?`).get(runKey) as { state: string; process_key: string | null } | undefined;
    return r ? { state: r.state, process_key: r.process_key } : undefined;
  };
// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>, processInstanceKey = "c1"): any => ({ variables, processInstanceKey });

test("lockRunKeyOf: a feature run locks under featureKey, a PR run under prKey", () => {
  assertEquals(lockRunKeyOf({ featureKey: "o/r#1", prKey: "o/r#50" }), "o/r#1");
  assertEquals(lockRunKeyOf({ prKey: "o/r#50" }), "o/r#50");
  assertEquals(lockRunKeyOf({ featureKey: null, prKey: " " }), null);
  assertEquals(lockRunKeyOf({}), null);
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

test("merge handoff: the lock follows the PR run to its merge-loop instance, so cancelling THAT instance frees it", async () => {
  const { data, raw, engine } = world();
  pr(raw, "o/r#50", "waiting_deps", "m1");
  await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#50", mode: "shared", processKey: "c1" });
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
  assertEquals(published, ["o/r#2"]);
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
  assertEquals(await releasePrRunLock(data, engine, "o/r#50"), true);
  assertEquals(await releasePrRunLock(data, engine, "o/r#50"), false);
});
