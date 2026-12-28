// The app machine is lost and the database comes back from a backup (issue #2041).
//
// One app runs against the engine; a backup is taken with the real `backupDatabase`; more work starts,
// moves on and finishes; then the backup is restored with the real `restoreDatabase` and caught up through
// the step `main.ts` runs at boot, against the SAME engine. The restored database must agree with the
// engine (live runs, finished ones, open questions), and every live run is held for the operator.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { createUrbanApp, type EngineClient, selectHost } from "@nanobpm/urban";
import type { TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated, relativeDbUrl, testTmpDir } from "#test-boot";
import { backupDatabase, restoreDatabase } from "../app/dbBackup.ts";
import { pollFeatureDelivery } from "../app/deliveryPasses.ts";
import { reconcileVanishedInstances } from "../app/reconcile.ts";
import { type CatchUpReport, catchUpBeforeStart, describeCatchUp, keepOpen } from "../app/restoreCatchUp.ts";
import { gateStarts, restorePending } from "../app/restoreSwitch.ts";
import { admitGithubState, installAdmitGithub } from "./support/github-admit.ts";
import { settleFully } from "./support/time.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const TASKS = [
  { id: "first", title: "First", prompt: "do the first" },
  { id: "second", title: "Second", prompt: "do the second", dependsOn: ["first"] },
];

/** The WASM engine cannot suspend: an engine client that reports the instances in `suspended` as suspended. */
function withSuspension(engine: EngineClient, suspended: ReadonlySet<string>): EngineClient {
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === "searchProcessInstancesPage") {
        return async (req: Parameters<EngineClient["searchProcessInstancesPage"]>[0]) => {
          const state = req?.filter?.state;
          const page = await target.searchProcessInstancesPage(state === "SUSPENDED" ? { ...req, filter: { ...req?.filter, state: "ACTIVE" } } : req);
          const items = page.items.map((i) => (i.state === "ACTIVE" && suspended.has(i.processInstanceKey) ? { ...i, state: "SUSPENDED" as const } : i));
          return { ...page, items: state === undefined ? items : items.filter((i) => i.state === state) };
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type UrbanApp = Awaited<ReturnType<typeof createUrbanApp>>;

describe("a restored database catches up with the engine (#2041)", () => {
  const savedEnv = new Map<string, string | undefined>();
  const dir = testTmpDir("nwf-2041-");
  const lost = join(dir, "lost.db");
  const restored = join(dir, "restored.db");
  let restoreGithub: (() => void) | undefined;
  let app: TestApp;
  /** The restored database behind the app's data layer, for the poller passes. */
  let restoredApp: UrbanApp | undefined;
  let restoredData: UrbanApp["data"];
  let report: CatchUpReport | null = null;
  const suspended = new Set<string>();
  let db: DatabaseSync;
  /** The rows of the lost database, just before it was lost. */
  let truth: DatabaseSync;

  const setEnv = (k: string, v: string) => {
    if (!savedEnv.has(k)) savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  };
  const row = (from: DatabaseSync, table: string, pk: string, key: string) => from.prepare(`SELECT * FROM ${table} WHERE ${pk} = ?`).get(key);
  const startPr = async (pr: string) => {
    const res = await app.api?.call("startConvergenceLoop", { body: { pr, convergeOnly: true } });
    assert.equal(res?.status, 201, JSON.stringify(res?.body));
  };
  const startFeature = async (issue: string) => {
    const res = await app.api?.call("startFeature", { body: { issue, baseBranch: "epic/e2e" } });
    assert.equal(res?.status, 202, JSON.stringify(res?.body));
  };

  before(async () => {
    setEnv("NANO_PR_GITHUB_TRANSPORT", "token");
    setEnv("GITHUB_TOKEN", "");
    restoreGithub = installAdmitGithub(admitGithubState("owner/repo", "main"));
    app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${lost}` }, captureLogs: true });
    await app.engine.registerWorker("pr.capture-head", () => ({ roundEntryHead: "" }));
    await app.engine.registerWorker("pr.converge-gate", () => ({ convergeBlocked: false, convergeBlockReason: "" }));
    await app.engine.registerWorker("senior:scope-classify", () => ({ scopeBlocked: false, scopeBlockReason: "" }));

    // Before the backup: three PRs under review and two features in work, no agent has answered yet.
    for (const n of [1, 2, 3]) await startPr(`owner/repo#${n}`);
    for (const n of [11, 12]) await startFeature(`owner/repo#${n}`);
    await settleFully(app);
    await backupDatabase(lost, join(dir, "backup.db"));

    // After it: PR 1 asks a question, PR 2 converges and ends, PR 3 stays with its agent.
    const review: Record<string, Record<string, unknown>> = {
      "owner/repo#1": { status: "needs_input", summary: "a decision is needed", question: "Which retry cap?" },
      "owner/repo#2": { status: "converged", summary: "all good" },
      "owner/repo#5": { status: "needs_input", summary: "a decision is needed", question: "Which colour?" },
    };
    const feature: Record<string, Record<string, unknown>> = {
      "issue-11": { status: "opened", pr: "owner/repo#111", summary: "built" },
      "issue-13": { status: "escalated", question: "Which database?", summary: "stuck" },
      first: { status: "opened", pr: "owner/repo#121", summary: "built the first" },
    };
    await app.engine.registerWorker("senior:pr-review", (job) => review[String((job.variables as any).prKey)] ?? Promise.reject(new Error("still working")));
    await app.engine.registerWorker("senior:feature", (job) => feature[String((job.variables as any).task?.id)] ?? Promise.reject(new Error("still working")));
    // An agent without an answer above fails its attempt: the run stays live.
    // New work: a PR waiting for its agent, one with a question, a feature with a question, an epic.
    for (const n of [4, 5]) await startPr(`owner/repo#${n}`);
    await startFeature("owner/repo#13");
    await app.engine.registerWorker("senior:plan", () => ({ tasks: TASKS }));
    const epic = await app.api?.call("startPlanFanout", { body: { issue: "owner/repo#14", baseBranch: "epic/e2e" } });
    assert.equal(epic?.status, 202, JSON.stringify(epic?.body));
    await settleFully(app);
    truth = new DatabaseSync(lost, { readOnly: true });

    setEnv("NANO_APP_DB_URL", relativeDbUrl(`file:${restored}`, APP_ROOT) ?? "");
    restoreDatabase(join(dir, "backup.db"), restored);
    report = await catchUpBeforeStart({
      host: selectHost({ cwd: APP_ROOT }),
      engine: withSuspension(app.engine, suspended),
      dbPath: restored,
      root: APP_ROOT,
      readsCurrent: () => Promise.resolve(), // the WASM engine's reads are never behind
      suspension: async (key, action) => {
        // As the engine answers: it has no live instance with the key of a run that ended.
        const { items } = await app.engine.searchProcessInstancesPage({ filter: { processInstanceKeys: [key] } });
        if (items[0]?.state !== "ACTIVE") return false;
        if (action === "suspension") suspended.add(key);
        else suspended.delete(key);
        return true;
      },
    });
    db = new DatabaseSync(restored, { readOnly: true });
    restoredApp = await createUrbanApp({
      host: selectHost({ cwd: APP_ROOT }),
      engine: keepOpen(app.engine),
      root: APP_ROOT,
      mount: { data: true, deploy: false, workers: false, surfaces: false, triggers: false, security: false, instanceTracking: false },
    });
    await restoredApp.start();
    restoredData = restoredApp.data;
  });

  after(async () => {
    db?.close();
    truth?.close();
    await restoredApp?.stop();
    await app?.stop();
    restoreGithub?.();
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  test("every live run has its true state again, and is held: suspended, and listed until the operator decides", () => {
    for (const [table, pk, key] of [
      ["pull_requests", "pr_key", "owner/repo#1"], // asked a question since the backup
      ["pull_requests", "pr_key", "owner/repo#3"], // unchanged
      ["pull_requests", "pr_key", "owner/repo#4"], // started since the backup
      ["pull_requests", "pr_key", "owner/repo#5"], // the same, and asked a question
      ["feature_runs", "feature_key", "owner/repo#12"],
      ["feature_runs", "feature_key", "owner/repo#13"], // started since the backup, and asked a question
    ] as const) {
      const want = row(truth, table, pk, key);
      const got = row(db, table, pk, key);
      assert.ok(want && got, `${table} ${key}`);
      const run = String(want.process_key);
      assert.deepEqual({ status: got.status, process_key: got.process_key }, { status: want.status, process_key: run }, `${table} ${key}`);
      assert.ok(suspended.has(run), key);
      assert.equal(row(db, "restore_holds", "root_key", run)?.resolution, null, key);
      assert.ok(report?.held.some((h) => h.key === run), key);
    }
  });

  test("an epic started since the backup is held, and nothing is guessed", () => {
    const epic = String(row(truth, "plans", "plan_key", "owner/repo#14")?.process_key);
    assert.match(report?.held.find((h) => h.key === epic)?.detail ?? "", /the app has no record of it/);
    assert.ok(suspended.has(epic));
    assert.equal(row(db, "plans", "plan_key", "owner/repo#14"), undefined);
    const hold = row(db, "restore_holds", "root_key", epic);
    assert.deepEqual({ resolution: hold?.resolution, repo: hold?.repo }, { resolution: null, repo: "owner/repo" });
  });

  // The WASM engine does not list the end event a run has reached, so this one is not known to have converged.
  // e2e/gateway/app-recovery.gateway.ts covers the run that is.
  test("a run that ended since the backup, without proof of how, is held", () => {
    const hold = db.prepare("SELECT resolution, resumable FROM restore_holds WHERE row_key = 'owner/repo#2'").get();
    assert.deepEqual({ ...hold }, { resolution: null, resumable: 0 });
  });

  test("the restored app is restore-pending: it starts nothing", async () => {
    assert.equal(restorePending(restored), true);
    await assert.rejects(gateStarts(app.engine, restored).createInstance({ processDefinitionId: "feature", variables: {} }), /starts nothing/);
  });

  test("open questions are open again", () => {
    const questions = (from: DatabaseSync) => [
      from.prepare("SELECT pr_key, status, question FROM escalations ORDER BY pr_key").all(),
      from.prepare("SELECT feature_key, question FROM feature_escalations").all(),
    ];
    assert.deepEqual(questions(db), questions(truth));
    assert.equal(questions(db).flat().length, 3);
  });

  // A run that also ENDED since the backup is covered by e2e/gateway/app-recovery.gateway.ts: finding it
  // needs start dates, which the WASM engine does not report.
  test("the catch-up is recorded and runs once", async () => {
    assert.ok(report);
    assert.deepEqual(report.notRecoverable, []);
    assert.match(describeCatchUp(report).summary, /8 held, 0 not recoverable/);
    assert.equal(row(db, "app_restores", "id", "1")?.report, JSON.stringify(report));
    assert.equal(await catchUpBeforeStart({ host: selectHost({ cwd: APP_ROOT }), engine: app.engine, dbPath: restored, root: APP_ROOT }), null);
  });

  test("once the recovery has ended, the delivery poller settles a feature run that ended since the backup", async () => {
    const at = (from: DatabaseSync) => {
      const r = row(from, "feature_runs", "feature_key", "owner/repo#11");
      return { status: r?.status, pr_key: r?.pr_key };
    };
    assert.deepEqual(at(db), { status: "running", pr_key: "owner/repo#111" });
    assert.ok(restoredData);
    await pollFeatureDelivery(restoredData, app.engine, { github: false });
    assert.deepEqual(at(db), at(truth));
  });

  test("the vanished-instance reconcile orphans none of the live runs", async () => {
    assert.ok(restoredData);
    const statuses = () => db.prepare("SELECT pr_key, status FROM pull_requests ORDER BY pr_key").all();
    const before = statuses();
    const res = await reconcileVanishedInstances(restoredData, {
      now: () => new Date(Date.now() + 30 * 24 * 3_600_000), // long past the grace window
      engineActive: async (key) => (await app.engine.searchProcessInstances({ processInstanceKeys: [key] })).some((i) => i.state === "ACTIVE"),
    });
    // PR 2 has ended. The operator must decide about its hold before any reconcile runs in the app.
    assert.deepEqual(res.orphaned.map((o) => o.pk), ["owner/repo#2"]);
    const live = (rows: ReturnType<typeof statuses>) => rows.filter((r) => r.pr_key !== "owner/repo#2");
    assert.deepEqual(live(statuses()), live(before));
  });
});
