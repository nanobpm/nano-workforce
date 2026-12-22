// lock.release (issue #1315): required inputs, idempotent release.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import { freshData } from "../../test/reconcileDb.ts";
import handler from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>): any => ({ variables, processInstanceKey: "p1" });

test("lock.release: rejects a job without featureKey/repo", async () => {
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const a: any = { data: freshData().data, engine: null, log: noopLog() };
  await assertRejects(() => handler(job({ repo: "o/r" }), a));
});

test("lock.release: releasing a run with no lock row is a no-op", async () => {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const a: any = { data, engine: null, log: noopLog() };
  assertEquals(await handler(job({ featureKey: "o/r#1", repo: "o/r" }), a), {});
  assertEquals((raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks`).get() as { n: number }).n, 0);
});

test("lock.release: a predecessor PR instance's delayed release keeps the successor's inherited hold", async () => {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  // The successor instance p2 now owns the PR run; the lock row is still bound to predecessor p1.
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'reviewing', 'p2', 't', 't')`).run();
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('o/r', 'o/r#1', 'shared', 'held', 't', 't', 'p1')`).run();
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const a: any = { data, engine: null, log: noopLog() };
  await handler(job({ prKey: "o/r#1", repo: "o/r" }), a);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state, "held");
});

test("lock.release: the owning PR instance's release still frees its hold", async () => {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, process_key, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'merged', 'p1', 't', 't')`).run();
  raw.prepare(`INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, granted_at, process_key) VALUES ('o/r', 'o/r#1', 'shared', 'held', 't', 't', 'p1')`).run();
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const a: any = { data, engine: null, log: noopLog() };
  await handler(job({ prKey: "o/r#1", repo: "o/r" }), a);
  assertEquals((raw.prepare(`SELECT state FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { state: string }).state, "released");
});
