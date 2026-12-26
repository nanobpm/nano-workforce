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
  type BatchIssueInfo,
  type BatchPolicy,
  BatchInputError,
  footprintHitRate,
  parseFootprints,
  pollFootprintActuals,
  readBatch,
  setBatchGithubFactory,
  startBatch,
} from "./batchDispatch.ts";
import { DEFAULT_OVERLAP_POLICY } from "./overlapPolicy.ts";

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
    const res = await post(app, { issues: `${REPO}#1 ${REPO}#2,${REPO}#5` });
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
    const started = (await post(app, { issues: `${REPO}#1` })).body;
    await app.settle();
    const run = await readBatch(app.db, started.runId);
    assertEquals(run?.status, "failed");
    assert(run?.error?.includes("no usable prediction"));
  });
});

test("bad requests are 400 and an unreadable GitHub is 503; neither starts a run", async () => {
  await withApp(stubGithub({ policy: async () => null }), [], async (app) => {
    for (const body of [{}, { issues: "nope" }, { issues: `${REPO}#1 acme/other#2` }, { issues: `${REPO}#99` }, { label: "ready" }, { issues: `${REPO}#1`, maxParallel: 0 }]) {
      const res = await post(app, body);
      assertEquals(res.status, 400, JSON.stringify(body));
    }
    const res = await post(app, { issues: `${REPO}#1` });
    assertEquals(res.status, 503);
    assertEquals(await app.db.open().query("SELECT run_id FROM batch_runs"), []);
  });
});

test("a failed process start leaves a failed run, not a planning one", async () => {
  await withApp(stubGithub(), [], async (app) => {
    const engine = { createInstance: () => Promise.reject(new Error("engine down")) };
    let message = "";
    try {
      await startBatch({ data: app.db, engine, github: stubGithub(), origin: "http://localhost" }, { issues: `${REPO}#1` });
    } catch (err) {
      assert(!(err instanceof BatchInputError));
      message = String(err);
    }
    assert(message.includes("engine down"));
    assertEquals((await app.db.open().query<{ status: string }>("SELECT status FROM batch_runs")).map((r) => r.status), ["failed"]);
  });
});

test("a footprint agent that never answers fails the run at its SLA", async () => {
  await withApp(stubGithub(), undefined, async (app) => {
    const { runId } = await startBatch({ data: app.db, engine: app.engine, github: stubGithub(), origin: "http://localhost", agentSlaTimeout: "PT5M" }, { issues: `${REPO}#1` });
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
    await post(app, { issues: `${REPO}#1 ${REPO}#2` });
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

test("parseFootprints keeps only usable entries for the batch's issues", () => {
  const got = parseFootprints(
    [{ issue: `${REPO}#2`, files: ["./src/b.ts", "src/b.ts", 7], areas: ["ui", "undeclared"], confidence: 3 }, { issue: 1, files: [], areas: ["undeclared"] }, fp(8, ["x"]), null],
    [1, 2],
    POLICY,
  );
  assertEquals(got, [{ issue: 2, files: ["src/b.ts"], areas: ["ui"], confidence: null }]);
  assertEquals(parseFootprints("{", [1], POLICY), []);
});
