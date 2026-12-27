// pr.delivery-connector-handoff (PR #1788 review): a converge connector that timed out AFTER enrolling its
// PR must hand its feeding step's hold to that live PR on the escalation Continue — never release it
// bare, which would grant an exclusive queued ahead of the PR's own acquire while the PR is in flight.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { acquireRepoLock } from "../../app/repoLockStore.ts";
import { noopLog } from "../../test/log.ts";
import { freshData } from "../../test/reconcileDb.ts";
import { handoffPrKey } from "../delivery-connector/worker.ts";
import handler from "./worker.ts";

const REPO = "o/r";

async function world(prStatus: string | null) {
  const { data, raw } = freshData();
  raw.exec(`CREATE VIEW feature_runs__tracking AS SELECT *, status AS derived_status FROM feature_runs`);
  raw.exec(`CREATE VIEW pull_requests__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM pull_requests`);
  raw.exec(`CREATE VIEW plans__tracking AS SELECT *, status AS derived_status FROM plans`);
  raw.exec(`CREATE VIEW delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  // biome-ignore lint/suspicious/noExplicitAny: engine double — only publishMessage is exercised.
  const engine: any = { publishMessage: async () => {} };
  raw
    .prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, created_at, updated_at) VALUES ('o/r#2', ?, 1, 'u', 'main', 'running', 'p2', 't', 't')`)
    .run(REPO);
  if (prStatus) raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', ?, 't', 't')`).run(REPO, prStatus);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "rk:a", mode: "shared", processKey: "g1" })).granted, true);
  assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#2", mode: "exclusive", processKey: "p2" })).granted, false);
  // The enrolled PR's own acquire queues behind the exclusive, so it is NOT an implicit holder.
  if (prStatus) assertEquals((await acquireRepoLock(data, engine, { repo: REPO, runKey: "o/r#7", mode: "shared" })).granted, false);
  const stateOf = (k: string) => (raw.prepare(`SELECT state FROM repo_locks WHERE run_key = ?`).get(k) as { state: string } | undefined)?.state;
  // biome-ignore lint/suspicious/noExplicitAny: AppApi double
  const app: any = { data, engine, log: noopLog() };
  return { app, stateOf };
}

// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>): any => ({ variables, processInstanceKey: "g1" });
const vars = (pr: unknown) => ({
  target: "converge-merge",
  payload: { pr: "a.pr" },
  boundFacts: [{ from: "a", name: "pr", value: pr }],
  handoffLocks: [{ repo: REPO, runKey: "rk:a" }],
});

test("connector hand-off: a post-enrollment timeout Continue transfers the hold to the live PR (the exclusive stays queued)", async () => {
  const { app, stateOf } = await world("converging");
  assertEquals(await handler(job(vars("o/r#7")), app), {});
  assertEquals(stateOf("rk:a"), "released");
  assertEquals(stateOf("o/r#7"), "held", "the live PR inherits the step's granted hold");
  assertEquals(stateOf("o/r#2"), "queued", "the exclusive is never granted while the PR is live");
});

test("connector hand-off: with no live PR (timed out before enrollment) the hold is released outright", async () => {
  const { app, stateOf } = await world(null);
  await handler(job(vars("o/r#7")), app);
  assertEquals(stateOf("rk:a"), "released");
  assertEquals(stateOf("o/r#2"), "held", "nothing to protect: the exclusive proceeds");
});

test("connector hand-off: a skipped upstream or an unresolvable PR releases outright (never throws)", async () => {
  for (const v of [
    { ...vars("o/r#7"), boundFacts: [{ from: "a", name: "pr", value: null, skipped: true }] },
    { ...vars("not a pr") },
    { ...vars("o/r#7"), target: "" },
  ]) {
    const { app, stateOf } = await world("converging");
    await handler(job(v), app);
    assertEquals(stateOf("rk:a"), "released");
  }
  assertEquals(handoffPrKey("webhook", { pr: "o/r#7" }, null), null, "a non-converge target protects no PR");
  assertEquals(handoffPrKey("converge", { pr: "o/r#7" }, null), "o/r#7");
});
