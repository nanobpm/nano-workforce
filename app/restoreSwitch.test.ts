// The one durable switch after a restore (issue #2041): with it set, no automatic path starts a run or changes a PR.
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, type TestContext, test } from "node:test";
import { type DataLayer, type EngineClient, makeGateway } from "@nanobpm/urban";
import { migratedTemplate, testTmpDir } from "#test-boot";
import endRestorePending from "../operations/endRestorePending.ts";
import startConvergenceLoop from "../operations/startConvergenceLoop.ts";
import { sqliteDb } from "../test/reconcileDb.ts";
import convergeFeature from "../workers/converge-feature/worker.ts";
import { pollFeatureDelivery } from "./deliveryPasses.ts";
import { pollEscalationSteward, pollFrictionSweep } from "./escalationPasses.ts";
import { pollPromotion } from "./gatePasses.ts";
import { dequeuePr, enqueueViaComment, ensureFreshHeadRun, markPullRequestReady, mergePr, reopenPullRequestWithRetry, resetDefaultBranchCache, updatePrBase } from "./github.ts";
import { startReleaseGate } from "./releaseGate.ts";
import { asSubmission, gateStarts, guardPrWrites, RestoreRefusedError, restorePending } from "./restoreSwitch.ts";
import { adoptUnmanagedPr } from "./unmanagedPrPass.ts";

const AT = "2026-01-01T00:00:00.000Z";
const PR = "owner/repo#1";

let dir: string;
let path: string;
let raw: DatabaseSync;
let data: DataLayer;

beforeEach(() => {
  dir = testTmpDir("nwf-switch-");
  path = join(dir, "app.db");
  copyFileSync(migratedTemplate(), path);
  raw = new DatabaseSync(path);
  for (const t of ["feature_runs", "plans", "pull_requests"]) raw.exec(`CREATE VIEW ${t}__tracking AS SELECT *, NULL AS owner_terminated, status AS derived_status FROM ${t}`);
  const gw = makeGateway(sqliteDb(raw));
  data = { open: () => gw, source: () => ({ db: sqliteDb(raw) }), table: (n: string, pk: string) => gw.table(n, pk) } as unknown as DataLayer;
});
afterEach(() => {
  guardPrWrites(undefined);
  raw.close();
  rmSync(dir, { recursive: true, force: true });
});

const restore = () => raw.prepare("INSERT INTO app_restores (backup_at, caught_up_at) VALUES (?, ?)").run(AT, AT);
const clear = () => raw.exec("UPDATE app_restores SET ended_at = '2026-01-02T00:00:00.000Z'");
const lose = () => raw.prepare("INSERT INTO restore_lost_prs (pr_key) VALUES (?)").run(PR);
const lost = () => raw.prepare("SELECT pr_key FROM restore_lost_prs").all().map((r) => r.pr_key);

/** The engine client `main.ts` hands to everything, and the process ids it started. */
function engineWith(): { engine: EngineClient; started: string[] } {
  const started: string[] = [];
  const inner = {
    searchProcessInstances: async () => [],
    searchProcessInstancesPage: async () => ({ items: [], page: { totalItems: 0 } }),
    createInstance: async (i: { processDefinitionId: string }) => ({ processInstanceKey: String(started.push(i.processDefinitionId)) }),
  };
  return { engine: gateStarts(inner as unknown as EngineClient, path), started };
}
const appWith = (engine: EngineClient) => ({ data, engine, log: { info() {}, warn() {}, error() {} } });

function setEnv(t: TestContext, values: Record<string, string>): void {
  const before = Object.keys(values).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}
/** GitHub is read with `fetch`, which the test answers, and never with `gh`. Returns the requests. */
function github(t: TestContext): string[] {
  setEnv(t, { NANO_PR_GITHUB_TRANSPORT: "token", ["GITHUB_" + "TOKEN"]: "" });
  resetDefaultBranchCache();
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    calls.push(`${init?.method ?? "GET"} ${pathname}`);
    if (pathname === "/repos/owner/repo") return Response.json({ default_branch: "main" });
    if (pathname === "/repos/owner/repo/pulls") return Response.json([{ number: 1, html_url: "https://example.com", state: "open", base: { ref: "main" } }]);
    return new Response("", { status: 404 });
  });
  return calls;
}

function seed(table: string, values: Record<string, string | number>): void {
  const all = { created_at: AT, updated_at: AT, ...values };
  raw.prepare(`INSERT INTO ${table} (${Object.keys(all).join(", ")}) VALUES (${Object.keys(all).map(() => "?").join(", ")})`).run(...Object.values(all));
}
const seedFeature = (status: string) =>
  seed("feature_runs", { feature_key: "owner/repo#5", repo: "owner/repo", issue_number: 5, issue_url: "https://example.com", base_branch: "main", status, process_key: "10", pr_key: PR });

const parsed = { repo: "owner/repo", number: 1, prKey: PR, url: "https://github.com/owner/repo/pull/1" };

/** Every kind of automatic start. `pr`: it starts the run of PR 1. */
const STARTS: { name: string; pr: boolean; setup?: () => void; run: (engine: EngineClient) => Promise<unknown> }[] = [
  {
    name: "the promotion of a finished epic",
    pr: true,
    setup: () => {
      seed("plans", { plan_key: "owner/repo#14", repo: "owner/repo", issue_number: 14, issue_url: "https://example.com", status: "done", process_key: "14", task_count: 1, base_branch: "epic/x" });
      seed("pull_requests", { pr_key: "owner/repo#7", repo: "owner/repo", number: 7, url: "https://example.com", status: "merged", process_key: "7" });
      seed("plan_tasks", { plan_key: "owner/repo#14", task_id: "a", task_index: 0, title: "a", status: "opened", pr_key: "owner/repo#7" });
    },
    run: (engine) => pollPromotion(data, engine, "token"),
  },
  {
    name: "the hand-over of a feature run's PR",
    pr: true,
    setup: () => seedFeature("opened"),
    run: async (engine) =>
      convergeFeature(
        { variables: { featureKey: "owner/repo#5", prKey: PR, autoMerge: true } } as unknown as Parameters<typeof convergeFeature>[0],
        appWith(engine) as unknown as Parameters<typeof convergeFeature>[1],
      ),
  },
  { name: "the delivery poller", pr: true, setup: () => seedFeature("converging"), run: (engine) => pollFeatureDelivery(data, engine) },
  { name: "the adoption of an unmanaged PR", pr: true, run: (engine) => adoptUnmanagedPr(data, engine, parsed, true, async () => "a".repeat(40) as never, async () => false as never, true) },
  { name: "the escalation steward", pr: false, run: (engine) => pollEscalationSteward(engine) },
  { name: "the friction sweep", pr: false, run: (engine) => pollFrictionSweep(data, engine) },
  { name: "a release gate", pr: false, run: (engine) => startReleaseGate({ data, engine }, "owner/repo") },
];

for (const { name, pr, setup, run } of STARTS) {
  test(`with the switch set, ${name} starts nothing; once it is cleared, it does`, async (t) => {
    github(t);
    setEnv(t, { NANO_FRICTION_REPO: "owner/repo" });
    t.mock.method(console, "error", () => {});
    setup?.();
    restore();
    const { engine, started } = engineWith();
    // Some report the refusal and some log it. Neither starts anything.
    await run(engine).catch((err) => assert.match(String(err), /restored from a backup and starts nothing/));
    assert.deepEqual(started, []);
    clear();
    const forget = () => raw.prepare("DELETE FROM pull_requests WHERE pr_key = ?").run(PR); // the row a refused start leaves
    if (pr) {
      forget();
      lose();
      await run(engine).catch((err) => assert.match(String(err), /was lost in a restore/));
      assert.deepEqual(started, [], "its run was lost: only the operator submits it again");
      raw.exec("DELETE FROM restore_lost_prs");
      forget();
    }
    await run(engine);
    assert.equal(started.length, 1);
  });
}

test("with the switch set, every write to a PR is refused before a request is made; a merge above all", async (t) => {
  const calls = github(t);
  restore();
  const writes: Record<string, () => Promise<unknown>> = {
    merge: () => mergePr("owner/repo", 1, "token", { method: "merge" } as never),
    dequeue: () => dequeuePr("owner/repo", 1, "token"),
    enqueue: () => enqueueViaComment("owner/repo", 1, "token", "queue"),
    base: () => updatePrBase("owner/repo", 1, "main", "token"),
    ready: () => markPullRequestReady("owner/repo", 1, "token"),
    reopen: () => reopenPullRequestWithRetry("owner/repo", 1),
    rerun: () => ensureFreshHeadRun("owner/repo", 1, "close_reopen" as never),
  };
  guardPrWrites(path);
  for (const [name, write] of Object.entries(writes)) await assert.rejects(write, RestoreRefusedError, name);
  assert.deepEqual(calls, []);
  clear();
  await writes.merge().catch(() => undefined);
  assert.notDeepEqual(calls, [], "cleared: the merge is requested");
});

test("the switch survives a restart, and a database that was never restored has none", async () => {
  assert.equal(restorePending(path), false);
  assert.equal(restorePending(":memory:"), false);
  assert.equal(restorePending(join(dir, "none.db")), false);
  restore();
  for (let boot = 0; boot < 2; boot++) {
    const { engine, started } = engineWith(); // what a new process builds
    guardPrWrites(path);
    assert.equal(restorePending(path), true);
    await assert.rejects(engine.createInstance({ processDefinitionId: "feature" }), RestoreRefusedError);
    // Not even the operator's own submission starts a run before the recovery has ended.
    await assert.rejects(asSubmission(PR, () => engine.createInstance({ processDefinitionId: "convergence-loop", variables: { prKey: PR } })), RestoreRefusedError);
    assert.deepEqual(started, []);
  }
});

test("only the command ends the recovery, and it refuses while a held run is undecided", async (t) => {
  setEnv(t, { CAMUNDA_REST_ADDRESS: "http://localhost:1/v2" });
  t.mock.method(globalThis, "fetch", async () => Response.json({ items: [], state: "SUSPENDED" }));
  const { engine } = engineWith();
  const end = async (db: DataLayer | undefined = data) =>
    await endRestorePending({ req: new Request("http://localhost/"), body: { actor: "me" } } as never, { ...appWith(engine), data: db } as never);
  assert.equal((await end()).status, 409, "no recovery is pending");
  restore();
  raw
    .prepare("INSERT INTO restore_holds (root_key, process_id, reason, resumable, held_at) VALUES ('10', 'feature', 'why', 1, ?)")
    .run(AT);
  const refused = await end();
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /resume or cancel 10 first/);
  assert.equal(restorePending(path), true);
  raw.exec("UPDATE restore_holds SET resolution = 'resumed'");
  assert.equal(restorePending(path), true, "deciding about the last run does not end it");
  assert.equal((await endRestorePending({ req: new Request("http://localhost/"), body: {} } as never, { ...appWith(engine), data: undefined } as never)).status, 503);
  assert.deepEqual((await end()).body, { ended: true, actor: "me" });
  assert.equal(restorePending(path), false);
});

test("a lost PR is started again only by its explicit submission, which takes it off the list", async (t) => {
  github(t);
  restore();
  lose();
  const { engine, started } = engineWith();
  const submit = async () => await startConvergenceLoop({ req: new Request("http://localhost/"), body: { pr: PR } } as never, appWith(engine) as never);
  await assert.rejects(submit, /starts nothing until/, "nor does the submission, before the recovery has ended");
  assert.deepEqual([started, lost()], [[], [PR]]);
  clear();
  const start = (prKey: string) => engine.createInstance({ processDefinitionId: "convergence-loop", variables: { prKey } });
  await assert.rejects(start("Owner/Repo#1"), /was lost in a restore/);
  await assert.rejects(asSubmission("owner/repo#2", () => start(PR)), /was lost in a restore/, "the submission of another PR");
  await start("owner/repo#2");
  assert.deepEqual([started.length, lost()], [1, [PR]]);
  const res = await submit();
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual([started.length, lost()], [2, []]);
});

test("main.ts starts every loop, worker and collector only when no recovery is pending", () => {
  const main = readFileSync(new URL("../main.ts", import.meta.url), "utf8");
  assert.match(main, /recovering \? \{ mount: \{ workers: false, triggers: false, instanceTracking: false \} \}/);
  // A line at the top level that starts a loop of its own.
  const loops = main.split("\n").filter((l) => /^(if .*)?(\w+Timer = setTimeout|void \w+Loop\(\))|^if .*\bvoid \w+Loop\(\)/.test(l));
  assert.ok(loops.length >= 5, loops.join("\n"));
  for (const l of loops) assert.match(l, l.includes("recoveryLoop") ? /^if \(recovering\)/ : /!recovering/);
  assert.match(main, /^const engine = gateStarts\(/m);
  assert.match(main, /^guardPrWrites\(DB_PATH\);$/m);
});
