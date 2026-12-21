// Issue #1411: integration test of the combined plan → slice → convergence repo-lock lifecycle, now that
// the plan-fanout wiring (#1405), the convergence-loop acquire/release (#1364) and the reconciler (#1331)
// have all landed. One plan holds a shared lock across two waves of slices; an unrelated exclusive run
// and an unrelated shared PR run arrive mid-plan. The test drives every run through the real workers and
// store and asserts (a) deadlock freedom — every run is eventually granted and the repo drains — and
// (b) writer priority between waves — the queued exclusive is not overtaken by a later unrelated shared
// request, while the plan's own wave-2 slices still progress under its cover.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { feature, lockRow, pr, REPO, world } from "../test/lockWorld.ts";
import acquire from "../workers/lock-acquire/worker.ts";
import release from "../workers/lock-release/worker.ts";
import { coveringRunFor, releaseRepoLock } from "./repoLockStore.ts";

// biome-ignore lint/suspicious/noExplicitAny: job double
const job = (variables: Record<string, unknown>, processInstanceKey: string): any => ({ variables, processInstanceKey });

test("issue #1411: plan → slice → convergence lock lifecycle is deadlock-free and keeps writer priority between waves", async () => {
  const { data, raw, engine, published, app } = world();
  raw
    .prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#7', ?, 7, 'u', 'planning', 'p1', 't', 't')`)
    .run(REPO);
  const slice = (index: number, prKey: string) =>
    raw
      .prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, status, pr_key, wave, created_at, updated_at) VALUES ('o/r#7', ?, ?, 'opened', ?, ?, 't', 't')`)
      .run(index, `t${index}`, prKey, index < 2 ? 0 : 1);

  // The plan acquires its shared lock through the same worker plan-fanout.bpmn calls.
  assertEquals(await acquire(job({ planKey: "o/r#7", repo: REPO }, "p1"), app), { lockGranted: true });
  assertEquals(lockRow(raw, "plan:o/r#7")?.state, "held");

  // Wave 0: two slices open PRs; their convergence loops acquire under the plan's cover.
  for (const [i, k, c] of [[0, "o/r#50", "c50"], [1, "o/r#51", "c51"]] as const) {
    slice(i, k);
    pr(raw, k, "converging", c);
    assertEquals(await coveringRunFor(data, REPO, k), "plan:o/r#7");
    assertEquals(await acquire(job({ prKey: k, repo: REPO }, c), app), { lockGranted: true });
    assertEquals(lockRow(raw, k)?.state, "held");
  }

  // Mid-plan an unrelated exclusive feature run queues, then an unrelated shared PR run arrives.
  feature(raw, "o/r#2", "running", "f2");
  assertEquals(await acquire(job({ featureKey: "o/r#2", repo: REPO, lockMode: "exclusive" }, "f2"), app), { lockGranted: false });
  assertEquals({ ...(raw.prepare(`SELECT mode, state FROM repo_locks WHERE run_key = 'o/r#2'`).get() as object) }, { mode: "exclusive", state: "queued" });
  pr(raw, "o/r#90", "converging", "c90");
  assertEquals(await acquire(job({ prKey: "o/r#90", repo: REPO }, "c90"), app), { lockGranted: false });
  assertEquals(lockRow(raw, "o/r#90")?.state, "queued", "writer priority: a later shared request does not overtake the queued exclusive");

  // Wave 0 merges: each slice's convergence loop releases.
  for (const [k, c] of [["o/r#50", "c50"], ["o/r#51", "c51"]] as const) {
    assertEquals(await release(job({ prKey: k, repo: REPO }, c), app), {});
    assertEquals(lockRow(raw, k)?.state, "released");
  }
  assertEquals(lockRow(raw, "o/r#2")?.state, "queued", "the plan still holds: the exclusive waits between waves");

  // Wave 1: the plan's next slice still progresses under its cover — no deadlock behind the exclusive.
  slice(2, "o/r#52");
  pr(raw, "o/r#52", "converging", "c52");
  assertEquals(await acquire(job({ prKey: "o/r#52", repo: REPO }, "c52"), app), { lockGranted: true });
  assertEquals(lockRow(raw, "o/r#90")?.state, "queued");
  assertEquals(await release(job({ prKey: "o/r#52", repo: REPO }, "c52"), app), {});

  // The plan completes and releases: the exclusive is granted first, the unrelated shared after it.
  raw.exec(`UPDATE plans SET status = 'completed' WHERE plan_key = 'o/r#7'`);
  published.length = 0;
  assertEquals(await release(job({ planKey: "o/r#7", repo: REPO }, "p1"), app), {});
  assertEquals(lockRow(raw, "o/r#2")?.state, "held");
  assertEquals(lockRow(raw, "o/r#90")?.state, "queued");
  assertEquals(published, ["o/r#2"]);
  await releaseRepoLock(data, engine, { repo: REPO, runKey: "o/r#2" });
  assertEquals(lockRow(raw, "o/r#90")?.state, "held");
  assertEquals(published, ["o/r#2", "o/r#90"]);
  assertEquals(await release(job({ prKey: "o/r#90", repo: REPO }, "c90"), app), {});

  // The repo drains: no live lock row is left behind.
  const live = raw.prepare(`SELECT run_key FROM repo_locks WHERE state IN ('held','queued')`).all();
  assertEquals(live, []);
});
