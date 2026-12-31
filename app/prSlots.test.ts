// Issue #2052: the per-repo limit on PRs in flight. Store tests run on the real migrated schema; the
// engine tests run the real pr-slot-gate, workers and poller pass.
import type { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import type { AppApi } from "@nanobpm/urban";
import startHeldPrSlot from "../operations/startHeldPrSlot.ts";
import { world } from "../test/lockWorld.ts";
import { agentStepLockRunKey, runDeliveryGraph } from "./deliveryRunner.ts";
import { fetchQueuedCiRuns } from "./github.ts";
import { opensNewPr } from "./nodePolicy.ts";
import { _clearMergeProtocolCache, PR_LIMIT_INVALID, parseMergeProtocol } from "./mergeProtocol.ts";
import { recordRunPriority } from "./priority.ts";
import { acquirePrSlot, githubLimitReader, heldPrSlots, type LimitReader, planSlots, pollPrSlots, releasePrSlot } from "./prSlots.ts";
import { compileDeliveryGraphSemantic } from "./deliveryGraphCompiler.ts";
import { acquireRepoLock, releaseRepoLock } from "./repoLockStore.ts";

const REPO = "o/r";
const NOW = "2026-01-01T00:00:00.000Z";
const limitOf =
  (inFlight: number, queuedCiRuns?: number, queuedCi: number | null = null): LimitReader =>
  async () => ({ limit: { inFlight, ...(queuedCiRuns === undefined ? {} : { queuedCiRuns }) }, queuedCi });

function slotWorld() {
  const w = world();
  w.raw.exec(`CREATE VIEW IF NOT EXISTS delivery_graph_runs__tracking AS SELECT *, status AS derived_status FROM delivery_graph_runs`);
  return w;
}
function pr(raw: DatabaseSync, n: number, status = "converging") {
  raw.prepare(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES (?, ?, ?, 'u', ?, ?, ?)`).run(`${REPO}#${n}`, REPO, n, status, NOW, NOW);
}
const setPr = (raw: DatabaseSync, n: number, status: string) => raw.prepare(`UPDATE pull_requests SET status = ? WHERE pr_key = ?`).run(status, `${REPO}#${n}`);
function feature(raw: DatabaseSync, key: string, status = "running", prKey: string | null = null) {
  const { changes } = raw.prepare(`UPDATE feature_runs SET status = ?, pr_key = ? WHERE feature_key = ?`).run(status, prKey, key);
  if (changes > 0) return;
  raw
    .prepare(`INSERT INTO feature_runs (feature_key, repo, issue_number, issue_url, base_branch, status, process_key, pr_key, created_at, updated_at) VALUES (?, ?, 1, 'u', 'main', ?, ?, ?, ?, ?)`)
    .run(key, REPO, status, `p-${key}`, prKey, NOW, NOW);
}
type W = ReturnType<typeof slotWorld>;
const ask = (w: W, runKey: string, read: LimitReader, want = 1) => acquirePrSlot(w.data, read, { repo: REPO, runKey, want, processKey: `p-${runKey}`, now: new Date(NOW) });
const poll = (w: W, read: LimitReader) => pollPrSlots(w.data, w.engine, read, new Date(NOW));

test("acceptance: starts beyond the limit are held, and start in order as PRs merge or close", async () => {
  const w = slotWorld();
  const limit = limitOf(2);
  pr(w.raw, 1);
  pr(w.raw, 2);
  for (const k of ["o/r#10", "o/r#11", "o/r#12"]) {
    feature(w.raw, k);
    assertEquals(await ask(w, k, limit), { granted: false, count: 0 });
  }
  assertEquals((await heldPrSlots(w.data)).map((r) => [r.run_key, r.reason]), [
    ["o/r#10", "2 PRs in flight (limit 2)"],
    ["o/r#11", "2 PRs in flight (limit 2)"],
    ["o/r#12", "2 PRs in flight (limit 2)"],
  ]);
  assertEquals(await poll(w, limit), []);
  setPr(w.raw, 1, "merged");
  assertEquals(await poll(w, limit), ["o/r#10"]);
  assertEquals(w.published, ["o/r#10"], "the held start is woken");
  assertEquals(await ask(w, "o/r#10", limit), { granted: true, count: 1 });
  assertEquals(await poll(w, limit), [], "a granted start keeps its slot until its PR exists");
  setPr(w.raw, 2, "abandoned");
  assertEquals(await poll(w, limit), ["o/r#11"]);
  // #10 opens its PR: the PR takes over the slot, so nothing more fits until it merges.
  feature(w.raw, "o/r#10", "converging", "o/r#3");
  pr(w.raw, 3);
  assertEquals(await poll(w, limit), []);
  setPr(w.raw, 3, "merged");
  assertEquals(await poll(w, limit), ["o/r#12"]);
});

test("held starts go by priority, then age; a long wait raises a start's priority (issue #2053)", async () => {
  const w = slotWorld();
  const limit = limitOf(1);
  pr(w.raw, 1);
  const prio = (key: string, p: number) => recordRunPriority(w.full, key, { priority: p, source: "explicit" });
  await prio("o/r#10", -1);
  await prio("o/r#12", 2);
  for (const k of ["o/r#10", "o/r#11", "o/r#12", "o/r#13"]) {
    feature(w.raw, k);
    await ask(w, k, limit);
  }
  const order = async (hours: number) => (await heldPrSlots(w.data, new Date(Date.parse(NOW) + hours * 3_600_000))).map((r) => [r.run_key, r.priority, r.effectivePriority]);
  assertEquals(await order(0), [["o/r#12", 2, 2], ["o/r#11", 0, 0], ["o/r#13", 0, 0], ["o/r#10", -1, -1]]);
  assertEquals(await order(36), [["o/r#10", -1, 2], ["o/r#11", 0, 2], ["o/r#12", 2, 2], ["o/r#13", 0, 2]], "after 36 h only the age counts");
  setPr(w.raw, 1, "merged");
  assertEquals(await poll(w, limit), ["o/r#12"]);
});

test("a new start never overtakes a held one, and an ended run frees its slot", async () => {
  const w = slotWorld();
  feature(w.raw, "o/r#1");
  feature(w.raw, "o/r#2");
  feature(w.raw, "o/r#3");
  assertEquals((await ask(w, "o/r#1", limitOf(1))).granted, true);
  assertEquals((await ask(w, "o/r#2", limitOf(1))).granted, false);
  feature(w.raw, "o/r#1", "failed");
  assertEquals((await ask(w, "o/r#3", limitOf(1))).granted, false, "the older held start goes first");
  assertEquals(await poll(w, limitOf(1)), ["o/r#2"]);
  // A held run that is cancelled leaves the queue.
  feature(w.raw, "o/r#3", "abandoned");
  await poll(w, limitOf(1));
  assertEquals((await heldPrSlots(w.data)).length, 0);
});

test("a finished run keeps its slot while its PR is being submitted", async () => {
  const w = slotWorld();
  feature(w.raw, "o/r#1");
  await ask(w, "o/r#1", limitOf(1));
  feature(w.raw, "o/r#1", "failed", "o/r#50");
  feature(w.raw, "o/r#2");
  assertEquals((await ask(w, "o/r#2", limitOf(1))).granted, false);
  assertEquals(await pollPrSlots(w.data, w.engine, limitOf(1), new Date(Date.parse(NOW) + 10 * 60_000)), ["o/r#2"]);
});

test("a long CI queue holds new starts; an unreadable one falls back to the PR limit", async () => {
  const w = slotWorld();
  feature(w.raw, "o/r#1");
  feature(w.raw, "o/r#2");
  assertEquals((await ask(w, "o/r#1", limitOf(1, 20, 25))).granted, false);
  assertEquals((await heldPrSlots(w.data))[0]?.reason, "25 CI runs queued (limit 20)");
  assertEquals((await ask(w, "o/r#2", limitOf(1, 20, 25))).granted, false);
  assertEquals(await poll(w, limitOf(1, 20, null)), ["o/r#1"], "work goes on, still within the PR limit");
});

test("an unreadable policy lets a new start go and leaves a held one held; no limit keeps no rows", async () => {
  const w = slotWorld();
  pr(w.raw, 1);
  feature(w.raw, "o/r#10");
  feature(w.raw, "o/r#11");
  await ask(w, "o/r#10", limitOf(1));
  const unreadable: LimitReader = async () => null;
  assertEquals(await ask(w, "o/r#11", unreadable), { granted: true, count: null });
  assertEquals((await ask(w, "o/r#10", unreadable)).granted, false);
  assertEquals(await poll(w, unreadable), []);
  const off: LimitReader = async () => ({ limit: undefined, queuedCi: null });
  assertEquals(await poll(w, off), ["o/r#10"], "switching the limit off releases what is held");
  assertEquals(await ask(w, "o/r#10", off), { granted: true, count: null });
  assertEquals(w.raw.prepare(`SELECT count(*) AS n FROM pr_slots`).get()?.n, 0);
});

test("a plan wave starts as many slices as fit; its opened slices count before they are submitted", async () => {
  const w = slotWorld();
  pr(w.raw, 1);
  w.raw.prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES ('o/r#9', ?, 9, 'u', 'dispatched', 'p-plan:o/r#9', ?, ?)`).run(REPO, NOW, NOW);
  assertEquals(await ask(w, "plan:o/r#9", limitOf(3), 5), { granted: true, count: 2 });
  w.raw.prepare(`INSERT INTO plan_tasks (plan_key, task_index, task_id, prompt, status, pr_key, created_at, updated_at) VALUES ('o/r#9', 0, 'a', 'p', 'opened', 'o/r#21', ?, ?)`).run(NOW, NOW);
  await releasePrSlot(w.data, "plan:o/r#9", "p-plan:o/r#9");
  feature(w.raw, "o/r#30");
  feature(w.raw, "o/r#31");
  assertEquals((await ask(w, "o/r#30", limitOf(3))).granted, true);
  assertEquals((await ask(w, "o/r#31", limitOf(3))).granted, false);
});

const plan = (raw: DatabaseSync, key: string, processKey: string) =>
  raw.prepare(`INSERT INTO plans (plan_key, repo, issue_number, issue_url, status, process_key, created_at, updated_at) VALUES (?, ?, 9, 'u', 'dispatched', ?, ?, ?)`).run(key, REPO, processKey, NOW, NOW);
const graphRun = (raw: DatabaseSync, key: string, processKey: string | null, status = "running") => {
  if (raw.prepare(`UPDATE delivery_graph_runs SET process_key = ?, status = ? WHERE run_key = ?`).run(processKey, status, key).changes > 0) return;
  raw.prepare(`INSERT INTO delivery_graph_runs (run_key, process_key, digest, status, created_at, updated_at) VALUES (?, ?, 'd', ?, ?, ?)`).run(key, processKey, status, NOW, NOW);
};
const slots = (w: W) => w.raw.prepare(`SELECT run_key, process_key, state FROM pr_slots ORDER BY id`).all().map((r) => ({ ...r }));

for (const key of ["deploy", "plan:deploy"]) {
  const step0 = `${key}:n0:lock`;
  test(`a relaunched graph's old reservation is dropped before capacity is shared out (${key})`, async () => {
    for (const next of ["p-new", null]) {
      const w = slotWorld();
      graphRun(w.raw, key, `p-${step0}`);
      pr(w.raw, 1);
      assertEquals((await ask(w, step0, limitOf(1))).granted, false);
      feature(w.raw, "o/r#10");
      await ask(w, "o/r#10", limitOf(1));
      graphRun(w.raw, key, next);
      setPr(w.raw, 1, "merged");
      assertEquals(await poll(w, limitOf(1)), ["o/r#10"]);
    }
  });
  test(`an ended graph run frees its slot (${key})`, async () => {
    const w = slotWorld();
    graphRun(w.raw, key, `p-${step0}`);
    assertEquals((await ask(w, step0, limitOf(1))).granted, true);
    graphRun(w.raw, key, `p-${step0}`, "failed");
    await poll(w, limitOf(1));
    assertEquals(slots(w), []);
  });
}

const lock = (raw: DatabaseSync, runKey: string, processKey: string, state: string) =>
  raw
    .prepare(
      `INSERT INTO repo_locks (repo, run_key, mode, state, requested_at, process_key) VALUES (?, ?, 'shared', ?, ?, ?)
       ON CONFLICT (repo, run_key) DO UPDATE SET state = excluded.state, process_key = excluded.process_key`,
    )
    .run(REPO, runKey, state, NOW, processKey);

test("a relaunched graph step's slot is settled by its own repo lock, never by its predecessor's", async () => {
  const key = "deploy:n0:lock";
  // Its own lock settles it, whether or not a pass saw that lock while it was live.
  for (const seenLive of [true, false]) {
    const w = slotWorld();
    graphRun(w.raw, "deploy", `p-${key}`);
    lock(w.raw, key, "p-old", "released");
    assertEquals((await ask(w, key, limitOf(1))).granted, true);
    feature(w.raw, "o/r#10");
    assertEquals((await ask(w, "o/r#10", limitOf(1))).granted, false, "the old release is not this step's end");
    for (const old of ["released", "held", "released"]) {
      lock(w.raw, key, "p-old", old);
      assertEquals(await poll(w, limitOf(1)), [], `the predecessor's lock is ${old}`);
    }
    if (seenLive) {
      lock(w.raw, key, `p-${key}`, "held");
      assertEquals(await poll(w, limitOf(1)), []);
    }
    lock(w.raw, key, `p-${key}`, "released");
    assertEquals(await poll(w, limitOf(1)), ["o/r#10"]);
  }
});

test("a predecessor's queued repo lock does not exempt its replacement's slot from the limit", async () => {
  const key = "deploy:n0:lock";
  for (const [queuedBy, started] of [
    ["p-old", []],
    [`p-${key}`, ["o/r#10"]],
  ] as const) {
    const w = slotWorld();
    graphRun(w.raw, "deploy", `p-${key}`);
    assertEquals((await ask(w, key, limitOf(1))).granted, true);
    feature(w.raw, "o/r#10");
    assertEquals((await ask(w, "o/r#10", limitOf(1))).granted, false);
    lock(w.raw, "o/r#10", "p-o/r#10", "held");
    lock(w.raw, key, queuedBy, "queued");
    assertEquals(await poll(w, limitOf(1)), [...started], queuedBy);
  }
});

test("a blocked feature waiting for an acknowledgement frees its slot", async () => {
  const w = slotWorld();
  feature(w.raw, "o/r#1");
  feature(w.raw, "o/r#2");
  await ask(w, "o/r#1", limitOf(1));
  await ask(w, "o/r#2", limitOf(1));
  feature(w.raw, "o/r#1", "escalated");
  assertEquals(await poll(w, limitOf(1)), [], "an escalated run can still open its PR");
  feature(w.raw, "o/r#1", "awaiting_operator");
  assertEquals(await poll(w, limitOf(1)), ["o/r#2"]);
});

test("a replaced instance can neither take nor release its replacement's slot", async () => {
  const runs: [string, (raw: DatabaseSync) => void][] = [
    ["o/r#1", (raw) => (feature(raw, "o/r#1"), void raw.prepare(`UPDATE feature_runs SET process_key = 'new'`).run())],
    ["plan:o/r#9", (raw) => void plan(raw, "o/r#9", "new")],
    ["plan:deploy:n0:lock", (raw) => void graphRun(raw, "plan:deploy", "new")],
  ];
  for (const [runKey, seed] of runs) {
    const w = slotWorld();
    seed(w.raw);
    const as = (processKey: string, read = limitOf(1)) => acquirePrSlot(w.data, read, { repo: REPO, runKey, want: 1, processKey, now: new Date(NOW) });
    const mine = [{ run_key: runKey, process_key: "new", state: "granted" }];
    // The old instance is paused at its policy read while the replacement gets the slot.
    const paused: LimitReader = async (repo) => {
      assertEquals((await as("new")).granted, true);
      return await limitOf(1)(repo);
    };
    assertEquals(await as("old", paused), { granted: false, count: 0 }, runKey);
    assertEquals(slots(w), mine);
    await as("old", async () => ({ limit: undefined, queuedCi: null }));
    await releasePrSlot(w.data, runKey, "old");
    assertEquals(slots(w), mine);
    await releasePrSlot(w.data, runKey, "new");
    assertEquals(slots(w), []);
  }
});

test("without a limit, a run whose instance key is not published yet starts at once", async () => {
  const w = slotWorld();
  graphRun(w.raw, "deploy", null);
  const ask1 = (read: LimitReader) => acquirePrSlot(w.data, read, { repo: REPO, runKey: "deploy:n0:lock", want: 1, processKey: "new", now: new Date(NOW) });
  assertEquals(await ask1(async () => ({ limit: undefined, queuedCi: null })), { granted: true, count: null });
  assertEquals(await ask1(limitOf(1)), { granted: false, count: 0 });
  graphRun(w.raw, "deploy", "new");
  assertEquals(await ask1(limitOf(1)), { granted: true, count: 1 });
});

test("the caller is looked up only when a limit may apply; a failed lookup takes no slot (issue #2084)", async () => {
  const w = slotWorld();
  feature(w.raw, "o/r#1");
  let lookups = 0;
  const ask1 = (read: LimitReader) =>
    acquirePrSlot(w.data, read, {
      repo: REPO,
      runKey: "o/r#1",
      want: 1,
      now: new Date(NOW),
      processKey: async () => {
        lookups++;
        throw new Error("cannot resolve the caller");
      },
    });
  assertEquals(await ask1(async () => ({ limit: undefined, queuedCi: null })), { granted: true, count: null });
  assertEquals(lookups, 0);
  for (const read of [limitOf(1), (async () => null) as LimitReader]) {
    const err = await ask1(read).catch((e: unknown) => String(e));
    assert(String(err).includes("cannot resolve the caller"), JSON.stringify(err));
  }
  assertEquals(lookups, 2);
  assertEquals(slots(w), []);
});

test("a graph step asks for a slot only when it opens a new PR", async () => {
  const of = (jobType: string, producesPr: boolean, receivesPr = false) => opensNewPr({ jobType, producesPr, receivesPr });
  assertEquals([of("senior:feature", false), of("feature", false), of("senior:feature", true, true), of("senior:bump", true)], [true, true, true, true]);
  assertEquals([of("senior:chore", false), of("senior:review", true), of("senior:pr-review", true), of("senior:fix-ci", true), of("senior:chore", true, true)], [false, false, false, false, false]);

  const emits = [{ name: "pr", type: "pr" as const }];
  const compiled = await compileDeliveryGraphSemantic({
    nodes: [
      { id: "a-bump", kind: "agent", agent: { jobType: "senior:bump", prompt: "p" }, emits },
      { id: "b-land", kind: "connector", connector: { target: "converge-merge", payload: { pr: "a-bump.pr" } } },
      { id: "c-review", kind: "agent", agent: { jobType: "senior:review", converge: true, prompt: "p" }, emits },
      { id: "d-polish", kind: "agent", agent: { jobType: "senior:polish", converge: true, prompt: "p" }, emits },
      { id: "e-chore", kind: "agent", agent: { jobType: "senior:chore", prompt: "p" } },
    ],
    edges: [
      { from: "a-bump.pr", to: "b-land" },
      { from: "a-bump.pr", to: "d-polish" },
    ],
  });
  assert(compiled.ok, JSON.stringify(compiled));
  assertEquals([...JSON.stringify(compiled).matchAll(/callActivity id=\\?"(n\d+)_prSlot/g)].map((m) => m[1]).filter((v, i, all) => all.indexOf(v) === i), ["n0"]);
});

test("a run that holds the repo lock does not wait for work queued on that lock", () => {
  const used = [{ key: "o/r#1", count: 1, lockQueued: true }];
  const held = [
    { runKey: "o/r#2", want: 1, holdsLock: false },
    { runKey: "plan:o/r#9", want: 3, holdsLock: true },
  ];
  assertEquals(planSlots(held, used, { inFlight: 1 }, null).map((d) => d.grant), [0, 1]);
  assertEquals(planSlots(held, [{ ...used[0], lockQueued: false }], { inFlight: 1 }, null).map((d) => d.grant), [0, 0]);
});

test("the operator starts one held item past the limit", async () => {
  const w = slotWorld();
  pr(w.raw, 1);
  feature(w.raw, "o/r#10");
  feature(w.raw, "o/r#11");
  await ask(w, "o/r#10", limitOf(1));
  await ask(w, "o/r#11", limitOf(1));
  const app = { data: w.data, engine: w.engine, log: { info() {}, warn() {}, error() {}, debug() {} } } as unknown as AppApi;
  // biome-ignore lint/suspicious/noExplicitAny: request double.
  const call = (body: unknown): any => ({ req: { headers: new Headers(), query: new URLSearchParams() }, params: {}, query: {}, body });
  assertEquals((await startHeldPrSlot(call({ repo: REPO }), app)).status, 400);
  const res = await startHeldPrSlot(call({ repo: "O/R", runKey: "o/r#11", actor: "alice" }), app);
  assertEquals([res.status, res.body], [200, { repo: "O/R", runKey: "o/r#11", started: true, actor: "alice" }]);
  assertEquals(w.published, ["o/r#11"]);
  assertEquals((await ask(w, "o/r#11", limitOf(1))).granted, true);
  assertEquals((await heldPrSlots(w.data)).map((r) => r.run_key), ["o/r#10"], "only that one");
  assertEquals((await startHeldPrSlot(call({ repo: REPO, runKey: "o/r#11" }), app)).status, 404);
});

test("config: off by default, a number or an object, a bad value warns", () => {
  assertEquals(parseMergeProtocol({}).prLimit, undefined);
  assertEquals(parseMergeProtocol({ prLimit: 3 }).prLimit, { inFlight: 3 });
  assertEquals(parseMergeProtocol({ prLimit: { inFlight: 3, queuedCiRuns: 20 } }).prLimit, { inFlight: 3, queuedCiRuns: 20 });
  for (const bad of [0, 1.5, "3", { queuedCiRuns: 5 }]) {
    const p = parseMergeProtocol({ prLimit: bad });
    assertEquals([p.prLimit, p.warnings], [undefined, [PR_LIMIT_INVALID]]);
  }
  const half = parseMergeProtocol({ prLimit: { inFlight: 2, queuedCiRuns: -1 } });
  assertEquals([half.prLimit, half.warnings], [{ inFlight: 2 }, [PR_LIMIT_INVALID]]);
});

type App = Awaited<ReturnType<typeof bootPreMigrated>>;

/** Boot the app with GitHub stubbed: the repo's descriptor, and a failing Actions API. */
async function withApp(protocol: unknown, fn: (app: App) => Promise<void>): Promise<void> {
  const dir = testTmpDir("nwf-pr-slots-");
  const saved = { NANO_PR_GITHUB_TRANSPORT: process.env.NANO_PR_GITHUB_TRANSPORT, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  const { fetch } = globalThis;
  Object.assign(process.env, { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "test" });
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes("/actions/runs")) return new Response('{"message":"Resource not accessible by integration"}', { status: 403 });
    if (u.includes("merge-protocol.json")) return new Response(JSON.stringify(protocol), { status: 200 });
    return new Response('{"message":"Not Found"}', { status: 404 });
  }) as typeof globalThis.fetch;
  _clearMergeProtocolCache();
  const app = await bootPreMigrated(resolve(import.meta.dirname, ".."), { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    await fn(app);
  } finally {
    await app.stop?.();
    globalThis.fetch = fetch;
    _clearMergeProtocolCache();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test("acceptance: a graph whose run key starts with `plan:` still meets the limit", async () => {
  await withApp({ prLimit: 1 }, async (app) => {
    app.db.source().db.run(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'converging', ?, ?)`, [NOW, NOW]);
    const run = await runDeliveryGraph(app.engine, step("deploy"), { repository: REPO, baseBranch: "main", runKey: "plan:deploy" });
    assert(run.ok, JSON.stringify(run));
    await app.engine.drain();
    assertEquals((await heldPrSlots(app.db)).map((r) => r.run_key), ["plan:deploy:n0:lock"]);
  });
});

const step = (name: string, jobType = "senior:feature") => ({ name, nodes: [{ id: "impl", kind: "agent" as const, agent: { jobType, prompt: name } }], edges: [] });

test("acceptance: graph steps are held at the gate with no repo lock, then start in order, with the CI queue unreadable", async () => {
  await withApp({ prLimit: { inFlight: 1, queuedCiRuns: 5 } }, async (app) => {
    const ran: string[] = [];
    await app.engine.registerWorker("senior:feature", async (job) => {
      ran.push(String(job.variables.appendPrompt).includes("first") ? "first" : "second");
      return { status: "done" };
    });
    const db = app.db.source().db;
    db.run(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'converging', ?, ?)`, [NOW, NOW]);
    const start = async (name: string) => {
      const run = await runDeliveryGraph(app.engine, step(name), { repository: REPO, baseBranch: "main" });
      assert(run.ok, JSON.stringify(run));
      await app.engine.drain();
      return agentStepLockRunKey(run.handle.runKey, "n0");
    };
    const first = await start("first");
    const second = await start("second");
    assertEquals(ran, []);
    assertEquals((await heldPrSlots(app.db)).map((r) => r.run_key), [first, second]);
    assertEquals(db.all(`SELECT * FROM repo_locks`).length, 0, "a held start holds no repo lock");

    // The open PR's own work goes on: its run takes the repo lock without a slot.
    assertEquals((await acquireRepoLock(app.db, app.engine, { repo: REPO, runKey: "o/r#1", mode: "shared" })).granted, true);
    await releaseRepoLock(app.db, app.engine, { repo: REPO, runKey: "o/r#1" });

    const pass = async () => {
      const woken = await pollPrSlots(app.db, app.engine, githubLimitReader("test"));
      await app.engine.drain();
      return woken;
    };
    assertEquals(await pass(), []);
    db.run(`UPDATE pull_requests SET status = 'merged' WHERE pr_key = 'o/r#1'`, []);
    assertEquals(await pass(), [first]);
    assertEquals(ran, ["first"]);
    assertEquals(await pass(), [second], "the finished step gave its slot back");
    assertEquals(ran, ["first", "second"]);
  });
});

test("without prLimit nothing is held and nothing is recorded", async () => {
  await withApp({}, async (app) => {
    let ran = 0;
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, step("free"), { repository: REPO, baseBranch: "main" });
    assert(run.ok);
    await app.engine.drain();
    assertEquals(ran, 1);
    assertEquals(app.db.source().db.all(`SELECT * FROM pr_slots`).length, 0);
  });
});

test("acceptance: with a limit, a gate instance the search does not show yet is waited for (issue #2084)", async () => {
  await withApp({ prLimit: 1 }, async (app) => {
    let hidden = 0;
    const search = app.engine.searchProcessInstances.bind(app.engine);
    app.engine.searchProcessInstances = async (filter) => {
      const rows = await search(filter);
      // Only the caller lookup reads a single gate instance by key.
      if (filter?.processInstanceKeys?.length === 1 && rows[0]?.parentProcessInstanceKey && hidden < 3) {
        hidden++;
        return [];
      }
      return rows;
    };
    let ran = 0;
    await app.engine.registerWorker("senior:feature", async () => {
      ran++;
      return { status: "done" };
    });
    const run = await runDeliveryGraph(app.engine, step("late"), { repository: REPO, baseBranch: "main" });
    assert(run.ok, JSON.stringify(run));
    // The job waits in real time, which `drain` doesn't follow to its end.
    const deadline = Date.now() + 20_000;
    while (ran === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      await app.engine.drain();
    }
    assertEquals(hidden, 3, "as many misses as the job has retries");
    assertEquals((await app.engine.searchIncidents()).length, 0);
    assertEquals(ran, 1);
  });
});

test("acceptance: only starts pass the gate; the processes that work on an open PR never do", async () => {
  const read = (name: string) => readFileSync(`resources/processes/${name}.bpmn`, "utf8");
  for (const name of ["convergence-loop", "converge-cell", "merge-loop", "merge-cell", "integration-fix"]) assert(!read(name).includes("pr-slot"), `${name} must not ask for a slot`);
  // A feature run asks before its repo lock; a plan before each wave.
  assert(/id="f_prSlotGranted" sourceRef="pr-slot-call" targetRef="gw-lock-join"/.test(read("feature")));
  assert(/id="f_prSlotGranted" sourceRef="pr-slot-call" targetRef="select-wave"/.test(read("plan-fanout")));
  // In a graph, only a step that opens a PR asks: a review step on an open PR runs at the limit.
  await withApp({ prLimit: 1 }, async (app) => {
    let ran = 0;
    await app.engine.registerWorker("senior:pr-review", async () => {
      ran++;
      return { status: "done" };
    });
    app.db.source().db.run(`INSERT INTO pull_requests (pr_key, repo, number, url, status, created_at, updated_at) VALUES ('o/r#1', 'o/r', 1, 'u', 'converging', ?, ?)`, [NOW, NOW]);
    const run = await runDeliveryGraph(app.engine, step("review", "senior:pr-review"), { repository: REPO, baseBranch: "main" });
    assert(run.ok);
    await app.engine.drain();
    assertEquals(ran, 1);
  });
});

test("the CI queue length is the total of queued runs, and a response without one is a failed read", async () => {
  const saved = process.env.NANO_PR_GITHUB_TRANSPORT;
  const { fetch } = globalThis;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  let body = '{"total_count":37,"workflow_runs":[]}';
  const urls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    urls.push(String(url));
    return new Response(body, { status: 200 });
  }) as typeof globalThis.fetch;
  try {
    assertEquals(await fetchQueuedCiRuns(REPO, "test"), 37);
    assertEquals(urls, ["https://api.github.com/repos/o/r/actions/runs?status=queued&per_page=1"]);
    body = "{}";
    assertEquals(await fetchQueuedCiRuns(REPO, "test").then(() => "read", () => "failed"), "failed");
  } finally {
    globalThis.fetch = fetch;
    if (saved === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = saved;
  }
});
