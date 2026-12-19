// Integration coverage for POST /app/api/actions/delivery-graph/compile-and-dispatch → operationId
// `compileAndDispatchDeliveryGraph` (issue #1061) — the OPERATOR-ONLY one-call compile + stage +
// dispatch. Drives the REAL door through `bootTestApp`'s api driver against the WASM engine: a ready
// graph is staged AND dispatched in one call (preview + dispatch result returned); a not-ready graph
// dispatches nothing; a dispatch-side refusal leaves the proposal staged. The non-operator refusal
// (it is off the agent MCP surface and an operator-audience CLI command) is pinned at the spec level
// in `app/mcpExclusions.test.ts` / `app/cliExtension.test.ts`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { AppApi } from "@nanobpm/urban";
import { type TestApp } from "@nanobpm/urban-testkit";
import { bootPreMigrated } from "#test-boot";
import { compileAndStageDeliveryGraph } from "../app/deliveryGraphStage.ts";
import { noopLog } from "../test/log.ts";
import { dispatchStagedProposal } from "./dispatchDeliveryGraph.ts";
import { deliveryGraphProposals } from "../app/deliveryGraphProposals.ts";
import { deliveryGraphRuns } from "../app/deliveryGraphRun.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const GITHUB_ENV: Record<string, string> = { NANO_PR_GITHUB_TRANSPORT: "token", GITHUB_TOKEN: "" };

const HUMAN_ONLY = {
  name: "manual gate",
  nodes: [{ id: "ack", kind: "human", human: { prompt: "click done when the release is out" } }],
};

interface Result {
  dispatched: boolean;
  compile: { status?: string; digest?: string; ok?: boolean; errors?: unknown[]; preview?: { humanNodes?: unknown[]; sideEffects?: unknown[] } };
  dispatch?: { ok: boolean; status?: string; error?: string };
}

describe("compileAndDispatchDeliveryGraph — operator one-call compile + dispatch", () => {
  const dirs: string[] = [];
  const apps: TestApp[] = [];
  after(async () => {
    for (const app of apps) await app.stop?.();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const boot = async (): Promise<TestApp> => {
    const d = mkdtempSync(join(tmpdir(), "nwf-compile-dispatch-"));
    dirs.push(d);
    const app = await bootPreMigrated(APP_ROOT, { env: { ...GITHUB_ENV, NANO_APP_DB_URL: `file:${join(d, "app.db")}` } });
    apps.push(app);
    return app;
  };

  test("a ready graph is compiled, staged and dispatched in one call — preview + dispatch result returned", async () => {
    const app = await boot();
    assert.ok(app.api);
    const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", { body: { graph: HUMAN_ONLY, dispatch: { repoless: true } } });
    assert.equal(res.status, 202);
    assert.equal(res.body.dispatched, true);
    assert.equal(res.body.compile.status, "ready");
    assert.equal(res.body.compile.preview?.humanNodes?.length, 1);
    assert.ok(Array.isArray(res.body.compile.preview?.sideEffects));
    assert.equal(res.body.dispatch?.ok, true);
    assert.equal(res.body.dispatch?.status, "running");
    await app.settle();
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 1);
    const digest = res.body.compile.digest ?? "";
    assert.equal((await deliveryGraphProposals(app.db).get(digest))?.status, "dispatched");
  });

  test("a not-ready graph (fails compile) dispatches NOTHING and stages nothing", async () => {
    const app = await boot();
    assert.ok(app.api);
    const broken = { ...HUMAN_ONLY, edges: [{ from: "ack", to: "ghost" }] };
    const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", { body: { graph: broken, dispatch: { repoless: true } } });
    assert.equal(res.status, 400);
    assert.equal(res.body.dispatched, false);
    assert.equal(res.body.compile.ok, false);
    assert.ok((res.body.compile.errors ?? []).length > 0);
    assert.equal(res.body.dispatch, undefined);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).all()).length, 0);
  });

  test("a dispatch-side refusal (repoless + repository) is a 400, launches nothing, and leaves the proposal staged", async () => {
    const app = await boot();
    assert.ok(app.api);
    const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", {
      body: { graph: HUMAN_ONLY, dispatch: { repoless: true, repository: "o/r", baseBranch: "main" } },
    });
    assert.equal(res.status, 400);
    assert.equal(res.body.dispatched, false);
    assert.equal(res.body.compile.status, "ready");
    assert.equal(res.body.dispatch?.ok, false);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(res.body.compile.digest ?? ""))?.status, "staged");
  });

  for (const partial of [{ repository: "o/r" }, { baseBranch: "main" }]) {
    test(`an incomplete repository/baseBranch pair (${Object.keys(partial)[0]} only) is a 400 and launches nothing`, async () => {
      const app = await boot();
      assert.ok(app.api);
      const res = await app.api.call<Result>("compileAndDispatchDeliveryGraph", { body: { graph: HUMAN_ONLY, dispatch: partial } });
      assert.equal(res.status, 400);
      assert.equal(res.body.dispatched, false);
      assert.match(res.body.dispatch?.error ?? "", /together/);
      assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    });
  }

  test("a same-digest re-stage of a DIFFERENT graph between stage and dispatch is refused (409) before launch", async () => {
    const app = await boot();
    // Interleaving, deterministically: the caller staged graph A; a concurrent stage then replaced the
    // digest row with B (here: same logical graph, different raw JSON). Dispatch pinned to A must refuse.
    const a = JSON.stringify(HUMAN_ONLY);
    const reordered = { nodes: HUMAN_ONLY.nodes, name: HUMAN_ONLY.name };
    const staged = await compileAndStageDeliveryGraph(app.db, reordered, JSON.stringify(reordered), "http://localhost");
    assert.ok(staged.ok);
    const edge = { data: app.db, log: noopLog() } as unknown as AppApi;
    const res = await dispatchStagedProposal(edge, { digest: staged.digest, repoless: true }, a);
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.equal((await deliveryGraphRuns(app.db).all()).length, 0);
    assert.equal((await deliveryGraphProposals(app.db).get(staged.digest))?.status, "staged");
  });
});
