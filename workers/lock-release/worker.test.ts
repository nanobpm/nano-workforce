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
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, status AS derived_status FROM pull_requests`);
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const a: any = { data, engine: null, log: noopLog() };
  assertEquals(await handler(job({ featureKey: "o/r#1", repo: "o/r" }), a), {});
  assertEquals((raw.prepare(`SELECT COUNT(*) AS n FROM repo_locks`).get() as { n: number }).n, 0);
});
