// lock.acquire (issue #1315): the job edge over acquireRepoLock — required inputs, mode default, result.
import { test } from "node:test";
import { assertEquals, assertRejects } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import { freshData } from "../../test/reconcileDb.ts";
import release from "../lock-release/worker.ts";
import handler from "./worker.ts";

function app() {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  const published: string[] = [];
  const engine = { publishMessage: async (m: { correlationKey?: string }) => void published.push(String(m.correlationKey)) };
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double — data, engine and log only.
  return { a: { data, engine, log: noopLog() } as any, raw, published };
}
// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>, processInstanceKey = "p1"): any => ({ variables, processInstanceKey });

test("lock.acquire: rejects a job without featureKey/repo (an incident, never a blank lock)", async () => {
  const { a } = app();
  await assertRejects(() => handler(job({ repo: "o/r" }), a));
  await assertRejects(() => handler(job({ featureKey: "o/r#1" }), a));
});

test("lock.acquire defaults to shared; an exclusive run waits; lock.release grants it", async () => {
  const { a, raw, published } = app();
  assertEquals(await handler(job({ featureKey: "o/r#1", repo: "o/r" }), a), { lockGranted: true });
  assertEquals((raw.prepare(`SELECT mode FROM repo_locks WHERE run_key = 'o/r#1'`).get() as { mode: string }).mode, "shared");
  assertEquals(await handler(job({ featureKey: "o/r#2", repo: "o/r", lockMode: "exclusive" }, "p2"), a), { lockGranted: false });
  await release(job({ featureKey: "o/r#1", repo: "o/r" }), a);
  assertEquals(published, ["o/r#2"]);
  assertEquals(await handler(job({ featureKey: "o/r#2", repo: "o/r", lockMode: "exclusive" }, "p2"), a), { lockGranted: true });
});
