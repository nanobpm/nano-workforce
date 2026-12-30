// Issue #1291: batch dispatch end to end. Drives the REAL operations, process and worker (GitHub and the
// footprint agent are stubbed) from `startBatch` to a staged proposal, plus the hit-rate feedback.
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import type { JobHandler } from "@nanobpm/urban";
import type { TestApp } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import { bootPreMigrated, testTmpDir } from "#test-boot";
import {
  type BatchGithub,
  batchGithub,
  type BatchIssueInfo,
  type BatchPolicy,
  BatchInputError,
  failBatch,
  footprintHitRate,
  listBatches,
  parseFootprints,
  pollFootprintActuals,
  readBatch,
  recordBatchPlan,
  recoverUnlinkedBatches,
  setBatchGithubFactory,
  startBatch,
} from "./batchDispatch.ts";
import { markProposalDismissed } from "./deliveryGraphProposals.ts";
import { DEFAULT_OVERLAP_POLICY } from "./overlapPolicy.ts";
import { getRunPriority } from "./priority.ts";
import { changeRunPriority } from "./priorityPasses.ts";
import { withCancelKeyLock } from "./runTerminal.ts";
import { serialTx } from "./serialTx.ts";
import { pollOnce } from "./service.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const REPO = "acme/widgets";
const POLICY: BatchPolicy = { ignore: DEFAULT_OVERLAP_POLICY.ignore, areas: { ui: ["ui/**"] }, editAnywhere: ["src/list.ts"] };

function stubGithub(over: Partial<BatchGithub> = {}): BatchGithub {
  const info = (number: number): BatchIssueInfo => ({ number, title: `Issue ${number}`, labels: [] });
  return {
    issue: async (_repo, number) => ({ ...info(number), open: number !== 99 }),
    select: async () => [info(3), info(4)],
    defaultBranch: async () => "main",
    policy: async () => POLICY,
    mergedPr: async () => null,
    prFiles: async () => [],
    ...over,
  };
}

async function withApp(github: BatchGithub, footprints: unknown, fn: (app: TestApp) => Promise<void>): Promise<void> {
  const dir = testTmpDir("batch-dispatch-");
  const restore = setBatchGithubFactory(() => github);
  const agent: JobHandler = async () => ({ footprints });
  const app = await bootPreMigrated(APP_ROOT, {
    env: { NANO_APP_DB_URL: `file:${resolve(dir, "app.db")}`, NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" },
  });
  if (footprints !== undefined) await app.engine.registerWorker("senior:footprint", agent);
  try {
    await fn(app);
  } finally {
    await app.stop();
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
}

// biome-ignore lint/suspicious/noExplicitAny: test projection over an untyped response body
async function call(app: TestApp, operation: string, input: { body?: unknown; query?: Record<string, string> } = {}): Promise<{ status: number; body: any }> {
  assert(app.api, "the app exposes its OpenAPI operations");
  const res = await app.api.call(operation, input);
  return { status: res.status, body: res.body };
}
const post = (app: TestApp, body: unknown) => call(app, "startBatch", { body });
const fp = (issue: number, files: string[]) => ({ issue, files, areas: [], confidence: 0.9 });

test("start batch stages one graph whose waves match the conflict graph", async () => {
  await withApp(stubGithub(), [fp(1, ["src/a.ts"]), fp(2, ["src/a.ts", "src/list.ts"]), fp(5, ["src/list.ts"])], async (app) => {
    const res = await post(app, { issues: [`${REPO}#1`, `${REPO}#2`, `${REPO}#5`] });
    const started = res.body;
    assertEquals(res.status, 200, JSON.stringify(started));
    assertEquals(started.issues, [1, 2, 5]);
    await app.settle();
    const { body: run } = await call(app, "getBatch", { query: { run: started.runId } });
    assertEquals(run.status, "staged", run.error);
    assertEquals(run.waves, [[1, 5], [2]], "the edit-anywhere file does not serialise #2 and #5");
    assertEquals(run.edges.map((e: { why: string }) => e.why), ["#2 waits for #1: both touch src/a.ts"]);
    assert(run.reviewUrl.includes(run.digest));
    const proposals = await app.db.open().query<{ status: string }>("SELECT status FROM delivery_graph_proposals WHERE digest = ?", [run.digest]);
    assertEquals(proposals.map((p) => p.status), ["staged"], "staged, not dispatched");
    assertEquals((await call(app, "getBatch")).body.runs.length, 1);
    assertEquals((await call(app, "getBatch", { query: { run: "nope" } })).status, 404);
  });
});

test("one quoted argument still names several issues, separated by spaces or commas", async () => {
  await withApp(stubGithub(), [], async (app) => {
    const started = await begin(app, { issues: [`${REPO}#1 ${REPO}#2,${REPO}#5`] });
    assertEquals(started.issues, [1, 2, 5]);
  });
});

test("planOnly records the waves of a label selection and stages nothing", async () => {
  await withApp(stubGithub(), [fp(3, ["src/a.ts"]), fp(4, ["src/b.ts"])], async (app) => {
    const started = (await post(app, { repo: REPO, label: "ready", planOnly: true })).body;
    await app.settle();
    const run = await readBatch(app.db, started.runId);
    assertEquals(run?.status, "planned");
    assertEquals(run?.waves, [[3, 4]]);
    assertEquals(await app.db.open().query("SELECT digest FROM delivery_graph_proposals"), []);
    assertEquals(await app.db.open().query("SELECT issue_key FROM issue_footprints"), [], "an unstaged prediction is not measured");
  });
});

test("an answer without a usable prediction fails the run", async () => {
  await withApp(stubGithub(), "nonsense", async (app) => {
    const started = (await post(app, { issues: [`${REPO}#1`] })).body;
    await app.settle();
    const run = await readBatch(app.db, started.runId);
    assertEquals(run?.status, "failed");
    assert(run?.error?.includes("no usable prediction"));
  });
});

test("bad requests are 400 and an unreadable GitHub is 503; neither starts a run", async () => {
  await withApp(stubGithub({ policy: async () => null }), [], async (app) => {
    for (const body of [{}, { issues: ["nope"] }, { issues: [] }, { issues: `${REPO}#1` }, { issues: [`${REPO}#1`, "acme/other#2"] }, { issues: [`${REPO}#99`] }, { label: "ready" }, { issues: [`${REPO}#1`], maxParallel: 0 }, { issues: [`${REPO}#1`], priority: 1.5 }]) {
      const res = await post(app, body);
      assertEquals(res.status, 400, JSON.stringify(body));
    }
    const res = await post(app, { issues: [`${REPO}#1`] });
    assertEquals(res.status, 503);
    assertEquals(await app.db.open().query("SELECT run_id FROM batch_runs"), []);
  });
});

test("a failed process start leaves a failed run, not a planning one", async () => {
  await withApp(stubGithub(), [], async (app) => {
    const engine = { createInstance: () => Promise.reject(new Error("engine down")) };
    let message = "";
    try {
      await startBatch({ data: app.db, engine, github: stubGithub(), origin: "http://localhost" }, { issues: [`${REPO}#1`] });
    } catch (err) {
      assert(!(err instanceof BatchInputError));
      message = String(err);
    }
    assert(message.includes("engine down"));
    assertEquals((await app.db.open().query<{ status: string }>("SELECT status FROM batch_runs")).map((r) => r.status), ["failed"]);
  });
});

/** Leave a run as an app stop inside `startBatch` does: the row exists, its process key was never written. */
async function interruptedStart(app: TestApp, processStarted: boolean): Promise<{ runId: string; key: string | null }> {
  const { runId, processInstanceKey } = await begin(app, { issues: [`${REPO}#1`] });
  const lostId = processStarted ? runId : `${runId}-lost`;
  await app.db.open().exec("UPDATE batch_runs SET run_id = ?, process_key = NULL WHERE run_id = ?", [lostId, runId]);
  return { runId: lostId, key: processStarted ? processInstanceKey : null };
}
const HOUR = 60 * 60_000;
/** Age every run onto the test engine's clock, which starts at the epoch: the search is bounded by start date. */
const ageRuns = (app: TestApp) => app.db.open().exec("UPDATE batch_runs SET created_at = ?", [new Date(5 * 60_000).toISOString()]);

test("a run whose process never started ends failed on the poll", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId } = await interruptedStart(app, false);
    await pollOnce(app.db, app.engine, "", undefined, { github: false });
    assertEquals((await readBatch(app.db, runId))?.status, "planning", "a recent start may still be in flight");
    await ageRuns(app);
    await pollOnce(app.db, app.engine, "", undefined, { github: false });
    const run = await readBatch(app.db, runId);
    assertEquals([run?.status, run?.error], ["failed", "the planning process was never started"]);
  });
});

test("a run whose process started without its key recorded is linked, not failed", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId, key } = await interruptedStart(app, true);
    await ageRuns(app);
    assertEquals(await recoverUnlinkedBatches(app.db, app.engine), 1);
    const run = await readBatch(app.db, runId);
    assertEquals([run?.status, run?.processInstanceKey], ["planning", key]);
    assertEquals(await recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"])]), "staged");
  });
});

const page = (totalItems: number) => ({ items: [], page: { totalItems, hasMoreTotalItems: false, startCursor: null, endCursor: null } });

test("an unlinked run is left alone when the engine can't answer or the start records its key meanwhile", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId } = await interruptedStart(app, false);
    const later = new Date(Date.now() + HOUR);
    const searchVariables = async () => [];
    assertEquals(await recoverUnlinkedBatches(app.db, { searchVariables, searchProcessInstancesPage: () => Promise.reject(new Error("engine down")) }, later), 0);
    assertEquals((await readBatch(app.db, runId))?.status, "planning");
    assertEquals(await recoverUnlinkedBatches(app.db, { searchVariables, searchProcessInstancesPage: async () => page(1) }, later), 0);
    assertEquals((await readBatch(app.db, runId))?.status, "planning", "a truncated search does not prove absence");
    const searchProcessInstancesPage = async () => {
      await app.db.open().exec("UPDATE batch_runs SET process_key = '42' WHERE run_id = ?", [runId]);
      return page(0);
    };
    assertEquals(await recoverUnlinkedBatches(app.db, { searchVariables, searchProcessInstancesPage }, later), 0);
    const run = await readBatch(app.db, runId);
    assertEquals([run?.status, run?.processInstanceKey], ["planning", "42"]);
  });
});

test("the recovery search never scans the engine's whole variable store", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId, key } = await interruptedStart(app, true);
    await ageRuns(app);
    const searched: (string | undefined)[] = [];
    const engine: Parameters<typeof recoverUnlinkedBatches>[1] = {
      searchProcessInstancesPage: (q) => app.engine.searchProcessInstancesPage(q),
      searchVariables: (f) => {
        searched.push(f.processInstanceKey);
        return app.engine.searchVariables(f);
      },
    };
    assertEquals(await recoverUnlinkedBatches(app.db, engine), 1);
    assertEquals((await readBatch(app.db, runId))?.processInstanceKey, key);
    assertEquals(searched, [key ?? undefined], "one read, keyed by the candidate process");
  });
});

test("batches started later are not searched, so they can't keep an interrupted run planning", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId, key } = await interruptedStart(app, true);
    await ageRuns(app);
    await app.advanceTime(HOUR);
    await begin(app, { issues: [`${REPO}#2`] });
    const searched: (string | undefined)[] = [];
    const engine: Parameters<typeof recoverUnlinkedBatches>[1] = {
      searchProcessInstancesPage: (q) => app.engine.searchProcessInstancesPage(q),
      searchVariables: (f) => {
        searched.push(f.processInstanceKey);
        return app.engine.searchVariables(f);
      },
    };
    assertEquals(await recoverUnlinkedBatches(app.db, engine), 1);
    assertEquals([(await readBatch(app.db, runId))?.processInstanceKey, searched], [key, [key]]);
  });
});

test("a footprint agent that never answers fails the run at its SLA", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId } = await startBatch({ data: app.db, engine: app.engine, github: stubGithub(), origin: "http://localhost", agentSlaTimeout: "PT5M" }, { issues: [`${REPO}#1`] });
    await app.settle();
    assertEquals((await readBatch(app.db, runId))?.status, "planning");
    await app.advanceTime(6 * 60_000);
    const run = await readBatch(app.db, runId);
    assertEquals(run?.status, "failed");
    assert(run?.error?.includes("SLA"));
  });
});

test("the merged PR's files are compared with the prediction, and nwf status reports the hit rate", async () => {
  const merged = new Map<number, number>();
  const github = stubGithub({
    mergedPr: async (_repo, number) => {
      if (number === 2) throw new Error("unreadable");
      return merged.get(number) ?? null;
    },
    prFiles: async () => ["src/a.ts", "src/new.ts", "ui/x.ts"],
  });
  await withApp(github, [fp(1, ["src/a.ts", "ui/button.ts", "src/gone.ts", "src/gone2.ts"]), fp(2, ["src/b.ts"])], async (app) => {
    await post(app, { issues: [`${REPO}#1`, `${REPO}#2`] });
    await app.settle();
    assertEquals(await footprintHitRate(app.db), { compared: 0, hitRate: null, precision: null });
    const t0 = Date.now() + 1000;
    assertEquals(await pollFootprintActuals(app.db, github, new Date(t0)), 0, "not merged yet");
    merged.set(1, 77);
    assertEquals(await pollFootprintActuals(app.db, github, new Date(t0 + 60_000)), 0, "looked at recently");
    assertEquals(await pollFootprintActuals(app.db, github, new Date(t0 + 60 * 60_000)), 1);
    // Predicted a.ts, area:ui, gone, gone2; changed a.ts, new.ts, area:ui.
    const { body } = await call(app, "listActivePrs");
    assertEquals(body.footprints, { compared: 1, hitRate: 0.667, precision: 0.5 });
    assertEquals(await pollFootprintActuals(app.db, github, new Date(t0 + 120 * 60_000)), 0, "compared once");
  });
});

test("a reopened issue is measured against the latest PR merged after its prediction", async () => {
  const pr = (number: number, mergedAt: string | null, nameWithOwner = REPO) => ({ number, state: mergedAt === null ? "OPEN" : "MERGED", mergedAt, repository: { nameWithOwner } });
  const before = pr(10, "2020-01-01T00:00:00Z");
  let nodes = [before];
  const prevFetch = globalThis.fetch;
  const prevTransport = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  globalThis.fetch = async () => Response.json({ data: { repository: { issue: { closedByPullRequestsReferences: { nodes } } } } });
  try {
    const real = batchGithub("t");
    const since = "2026-01-01T00:00:00.000Z";
    assertEquals(await real.mergedPr(REPO, 1, since), null, "merged before the prediction");
    nodes = [before, pr(11, "2026-02-01T00:00:00Z"), pr(13, "2026-04-01T00:00:00Z"), pr(12, "2026-03-01T00:00:00Z"), pr(14, null), pr(15, "2026-05-01T00:00:00Z", "acme/other")];
    assertEquals(await real.mergedPr(REPO, 1, since), 13);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevTransport === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prevTransport;
  }
});

test("the comparison asks for PRs merged after the prediction", async () => {
  const asked: string[] = [];
  const github = stubGithub({
    mergedPr: async (_repo, _number, since) => {
      asked.push(since);
      return null;
    },
  });
  await withApp(github, undefined, async (app) => {
    const { runId } = await begin(app, { issues: [`${REPO}#1`] });
    const predictedAt = new Date();
    await recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"])], predictedAt);
    await pollFootprintActuals(app.db, github, new Date(predictedAt.getTime() + 1000));
    assertEquals(asked, [predictedAt.toISOString()]);
  });
});

test("parseFootprints keeps only complete entries for the batch's issues", () => {
  const got = parseFootprints([{ issue: `${REPO}#2`, files: ["./src/b.ts", "src/b.ts"], areas: ["ui"], confidence: 3 }, { issue: 1, files: [] }, fp(8, ["x"]), null], [1, 2], POLICY);
  assertEquals(got, [{ issue: 2, files: ["src/b.ts"], areas: ["ui"], confidence: null }]);
  assertEquals(parseFootprints("{", [1], POLICY), []);
});

test("a prediction that may be incomplete is unknown, never a partial footprint", () => {
  const many = Array.from({ length: 500 }, (_, i) => `src/f${i}.ts`);
  assertEquals(parseFootprints([fp(1, many)], [1], POLICY)[0]?.files.length, 500, "the limit itself is usable");
  const partial: Record<string, unknown[]> = {
    "too many files": [fp(1, [...many, "src/shared.ts"])],
    "too many areas": [{ issue: 1, files: ["a"], areas: many }],
    "an unreadable file": [{ issue: 1, files: ["src/a.ts", 7], areas: [] }],
    "files is not a list": [{ issue: 1, files: "src/a.ts", areas: ["ui"] }],
    "an undeclared area": [{ issue: 1, files: ["src/a.ts"], areas: ["nope"] }],
    "two entries for one issue": [fp(1, ["src/a.ts"]), fp(1, ["src/shared.ts"])],
    "three entries for one issue": [fp(1, ["src/a.ts"]), fp(1, ["src/b.ts"]), fp(1, ["src/shared.ts"])],
  };
  for (const [why, answer] of Object.entries(partial)) assertEquals(parseFootprints(answer, [1], POLICY), [], why);
});

/** Run `fn` while another handler's transaction is open on the shared connection, then roll that back. */
async function duringRollback<T>(app: TestApp, fn: () => Promise<T>): Promise<T> {
  const gate = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const other = serialTx(app.db.open(), async () => {
    opened.resolve();
    await gate.promise;
    throw new Error("rolled back");
  }).catch(() => undefined);
  await opened.promise;
  const running = fn();
  // Give an unqueued write every chance to join the open transaction.
  await Promise.race([running, new Promise((r) => setTimeout(r, 100))]);
  gate.resolve();
  await other;
  return running;
}

const begin = (app: TestApp, req: Parameters<typeof startBatch>[1]) => startBatch({ data: app.db, engine: app.engine, github: stubGithub(), origin: "http://localhost" }, req);

test("another handler's rollback never undoes a batch write", async () => {
  const github = stubGithub({ mergedPr: async () => 77, prFiles: async () => ["src/a.ts"] });
  await withApp(github, undefined, async (app) => {
    const { runId, processInstanceKey } = await duringRollback(app, () => begin(app, { issues: [`${REPO}#1`], planOnly: true }));
    assertEquals((await readBatch(app.db, runId))?.processInstanceKey, processInstanceKey);
    assertEquals(await duringRollback(app, () => recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"])])), "planned");
    assertEquals((await readBatch(app.db, runId))?.status, "planned");

    const failed = await begin(app, { issues: [`${REPO}#1`] });
    await duringRollback(app, () => failBatch(app.db, failed.runId, "boom"));
    assertEquals((await readBatch(app.db, failed.runId))?.error, "boom");

    const staged = await begin(app, { issues: [`${REPO}#1`] });
    await duringRollback(app, () => recordBatchPlan(app.db, staged.runId, [fp(1, ["src/a.ts"])]));
    assertEquals(await duringRollback(app, () => pollFootprintActuals(app.db, github, new Date(Date.now() + 1000))), 1);
    assertEquals(await footprintHitRate(app.db), { compared: 1, hitRate: 1, precision: 1 });
  });
});

const proposals = (app: TestApp) => app.db.open().query<{ digest: string; status: string; stage_seq: number }>("SELECT digest, status, stage_seq FROM delivery_graph_proposals");

test("a redelivered planning job replays its outcome instead of staging again", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const answer = [fp(1, ["src/a.ts"])];
    const { runId } = await begin(app, { issues: [`${REPO}#1`] });
    assertEquals(await recordBatchPlan(app.db, runId, answer), "staged");
    const before = await readBatch(app.db, runId);
    assert(before?.digest);
    assert(await markProposalDismissed(app.db, before.digest));
    const dismissed = await proposals(app);
    assertEquals(await recordBatchPlan(app.db, runId, answer), "staged");
    assertEquals(await failBatch(app.db, runId, "late SLA"), "staged", "a settled run keeps its outcome");
    assertEquals(await proposals(app), dismissed, "the dismissed proposal stays dismissed");
    assertEquals(await readBatch(app.db, runId), before);
  });
});

test("concurrent deliveries of one planning job stage once", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId } = await begin(app, { issues: [`${REPO}#1`, `${REPO}#2`] });
    // Different answers, so each delivery would stage its own digest.
    const got = await Promise.all([recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"]), fp(2, ["src/a.ts"])]), recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"]), fp(2, ["src/b.ts"])])]);
    assertEquals(got, ["staged", "staged"]);
    const rows = await proposals(app);
    assertEquals(rows.map((r) => [r.status, r.stage_seq]), [["staged", 1]]);
    assertEquals(rows[0]?.digest, (await readBatch(app.db, runId))?.digest);
  });
});

test("a run that failed is never staged by a late planning job", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId } = await begin(app, { issues: [`${REPO}#1`] });
    await failBatch(app.db, runId, "SLA");
    assertEquals(await recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"])]), "failed");
    assertEquals(await proposals(app), []);
  });
});

/** What the reconciler records when the engine terminates an instance; the base row is never touched. */
const terminate = (app: TestApp, key: string) =>
  app.db.open().exec("INSERT OR REPLACE INTO _urban_instance_state (process_instance_key, state, waiting_on_human, updated_at) VALUES (?, 'TERMINATED', 0, 't')", [key]);

test("a planning job for a cancelled run stages nothing and keeps the run cancelled", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    for (const planOnly of [false, true]) {
      const { runId, processInstanceKey } = await begin(app, { issues: [`${REPO}#1`], planOnly });
      const cancelled = await call(app, "cancelInstance", { body: { processInstanceKey } });
      assertEquals(cancelled.status, 200, JSON.stringify(cancelled.body));
      assertEquals(await recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"])]), "abandoned");
      assertEquals(await failBatch(app.db, runId, "late SLA"), "abandoned");
      const run = await readBatch(app.db, runId);
      assertEquals([run?.status, run?.digest, run?.error, run?.waves], ["abandoned", null, null, []]);
    }
    assertEquals(await proposals(app), []);
  });
});

test("a cancel that lands while the job waits to commit wins, whatever the outcome", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const cases = [{ planOnly: false, answer: [fp(1, ["src/a.ts"])] }, { planOnly: true, answer: [fp(1, ["src/a.ts"])] }, { planOnly: false, answer: "nonsense" }];
    for (const { planOnly, answer } of cases) {
      const { runId, processInstanceKey } = await begin(app, { issues: [`${REPO}#1`], planOnly });
      // The job's first read is queued before the termination, its commit after it.
      const job = recordBatchPlan(app.db, runId, answer);
      await serialTx(app.db.open(), () => terminate(app, processInstanceKey));
      assertEquals(await job, "abandoned");
      const [base] = await app.db.open().query<{ status: string }>("SELECT status FROM batch_runs WHERE run_id = ?", [runId]);
      assertEquals(base?.status, "planning", "no outcome was written");
    }
    assertEquals(await proposals(app), []);
    assertEquals(await app.db.open().query("SELECT issue_key FROM issue_footprints"), []);
  });
});

test("the planning job waits for a cancel in progress", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId, processInstanceKey } = await begin(app, { issues: [`${REPO}#1`] });
    let settled: Promise<unknown> = Promise.resolve();
    await withCancelKeyLock(processInstanceKey, async () => {
      await app.engine.registerWorker("senior:footprint", async () => ({ footprints: [fp(1, ["src/a.ts"])] }));
      settled = app.settle();
      // Give an unlocked job every chance to stage before the cancel is recorded.
      await new Promise((r) => setTimeout(r, 200));
      await terminate(app, processInstanceKey);
    });
    await settled;
    assertEquals((await readBatch(app.db, runId))?.status, "abandoned");
    assertEquals(await proposals(app), []);
  });
});

test("status and the batch list aggregate in SQL instead of loading every row", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const db = app.db.open();
    for (let i = 0; i < 60; i++) {
      await db.exec(
        `INSERT INTO batch_runs (run_id, repo, name, base_branch, max_parallel, status, issues, policy, origin, created_at, updated_at)
         VALUES (?, 'o/r', 'n', 'main', 1, 'planned', '[]', '{}', '', ?, '')`,
        [`r${i}`, new Date(i * 1000).toISOString()],
      );
    }
    const seen: number[] = [];
    const counting = new Proxy(app.db, {
      get(target, key) {
        if (key === "table") throw new Error("a whole-table read");
        if (key !== "open") return Reflect.get(target, key);
        return () => ({
          query: async (sql: string, params?: unknown[]) => {
            const rows = await db.query(sql, params);
            seen.push(rows.length);
            return rows;
          },
        });
      },
    });
    assertEquals((await listBatches(counting)).map((r) => r.runId)[0], "r59");
    assertEquals(await footprintHitRate(counting), { compared: 0, hitRate: null, precision: null });
    assertEquals(seen, [50, 1]);
  });
});

test("a batch runs at the most urgent priority label among its issues, unless one is given (issue #2053)", async () => {
  const github = stubGithub({ issue: async (_repo, number) => ({ number, title: `Issue ${number}`, labels: number === 2 ? ["priority:high"] : ["priority:low"], open: true }) });
  await withApp(github, undefined, async (app) => {
    const start = async (priority?: number) => {
      const res = await post(app, { issues: [`${REPO}#1`, `${REPO}#2`], ...(priority === undefined ? {} : { priority }) });
      assertEquals(res.status, 200, JSON.stringify(res.body));
      return (await getRunPriority(app.db, res.body.runId))?.priority;
    };
    assertEquals(await start(), 1);
    assertEquals(await start(-1), -1);
  });
});

test("a graph takes its priority from the batch that staged it, not from another with the same graph (issue #2053)", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const batch = async (priority: number) => (await post(app, { issues: [`${REPO}#1`], priority })).body.runId as string;
    const [critical, low] = [await batch(2), await batch(-1)];
    const launch = async (runId: string, idempotencyKey: string, extra: object = {}) => {
      assertEquals(await recordBatchPlan(app.db, runId, [fp(1, ["src/a.ts"])]), "staged");
      const digest = (await readBatch(app.db, runId))?.digest;
      const res = await call(app, "dispatchDeliveryGraph", { body: { digest, idempotencyKey, ...extra } });
      assertEquals(res.status, 202, JSON.stringify(res.body));
      return digest;
    };
    const digest = await launch(low, "run-low");
    assertEquals(await launch(critical, "run-critical"), digest, "both batches stage the same graph");
    assertEquals(await getRunPriority(app.db, "run-low"), { priority: -1, source: "inherited" });
    assertEquals(await getRunPriority(app.db, "run-critical"), { priority: 2, source: "inherited" }, "the older batch staged this one");

    const before = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({ items: [] }), { status: 200 });
    try {
      const change = await changeRunPriority(app.db, { base: "http://localhost/v2", headers: {} }, critical, 1);
      assertEquals(change?.keys, [critical, "run-critical"]);
    } finally {
      globalThis.fetch = before;
    }
    assertEquals((await getRunPriority(app.db, "run-low"))?.priority, -1);

    await launch(await batch(2), "run-given", { priority: 0 });
    assertEquals(await getRunPriority(app.db, "run-given"), { priority: 0, source: "explicit" }, "the given priority wins");
  });
});
