// Tests for the issue-dependency intent doors (issue #1581, part of epic #1576): `nwf graph plan`
// (`planDeliveryIntent` — pure validate + compact preview) and `nwf graph stage-intent`
// (`stageDeliveryIntent` — persist a staged proposal only). Both share ONE validation + lowering; the
// stage door reuses the shared compile-and-stage flow and never deploys or dispatches.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { AppApi, DataLayer } from "@nanobpm/urban";
import { collectOperations, parseSpec } from "@nanobpm/urban/toolkit";
import { parse } from "yaml";
import { bootPreMigrated } from "#test-boot";
import { deliveryGraphProposals, listStagedProposals } from "../app/deliveryGraphProposals.ts";
import { deliveryGraphRuns } from "../app/deliveryGraphRun.ts";
import { previewIssueIntent } from "../app/issueIntentGraph.ts";
import { noopLog } from "../test/log.ts";
import planHandler from "./planDeliveryIntent.ts";
import stageHandler from "./stageDeliveryIntent.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");

const DIAMOND = {
  name: "Diamond",
  repository: "acme/repo",
  baseBranch: "main",
  issues: [1, { issue: 2, id: "api", after: [1] }, { issue: 3, after: [1] }, { issue: 4, after: ["api", 3] }],
};

async function withApp(fn: (app: AppApi, data: DataLayer) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "nwf-intent-"));
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(dir, "app.db")}` } });
  try {
    const edge = { data: app.db, log: noopLog() } as unknown as AppApi;
    await fn(edge, app.db);
  } finally {
    await app.stop?.();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function call(handler: typeof planHandler | typeof stageHandler, app: AppApi, body: unknown) {
  const req = { path: "/app/api/actions/graph-intent", headers: new Headers({ host: "localhost" }) };
  return (await handler({ req: req as any, params: {}, query: {}, body } as any, app)) as any;
}

async function assertNoWrites(data: DataLayer): Promise<void> {
  assertEquals((await deliveryGraphProposals(data).all()).length, 0);
  assertEquals((await deliveryGraphRuns(data).all()).length, 0);
}

test("graph-intent: CLI discovery — `graph plan` and `graph stage-intent` are declared in the canonical spec", () => {
  const spec = parse(readFileSync(join(APP_ROOT, "openapi.yaml"), "utf8"));
  const ops = Object.values(spec.paths).flatMap((item: any) => Object.values(item)) as any[];
  const plan = ops.find((op) => op.operationId === "planDeliveryIntent");
  const stage = ops.find((op) => op.operationId === "stageDeliveryIntent");
  assertEquals(plan?.["x-cli"]?.command, ["graph", "plan"]);
  assertEquals(stage?.["x-cli"]?.command, ["graph", "stage-intent"]);
  // Both take the SAME intent body.
  assertEquals(
    JSON.stringify(plan.requestBody.content["application/json"].schema),
    JSON.stringify(stage.requestBody.content["application/json"].schema),
  );
  // The operator-only doors keep their authorization; the intent doors never dispatch.
  for (const id of ["stageDeliveryGraph", "dispatchDeliveryGraph", "compileAndDispatchDeliveryGraph"]) {
    assertEquals(ops.find((op) => op.operationId === id)?.["x-cli"]?.audience, "operator");
  }
  assertEquals(ops.find((op) => op.operationId === "compileDeliveryGraph")?.["x-cli"]?.command, ["graph", "compile"]);
  assertEquals(ops.find((op) => op.operationId === "sequenceIssues")?.["x-cli"]?.command, ["sequence"]);
});

test("graph plan: a valid intent → 200 compact plan with digest, zero writes", async () => {
  await withApp(async (app, data) => {
    const res = await call(planHandler, app, DIAMOND);
    assertEquals(res.status, 200);
    assertEquals(res.body.ok, true);
    assert(typeof res.body.digest === "string" && res.body.digest.length > 0);
    assertEquals(res.body.counts.issues, 4);
    assertEquals(res.body.roots.items, [1]);
    assertEquals(res.body.leaves.items, [4]);
    assert(res.body.bpmn === undefined && res.body.graph === undefined, "no XML or expanded graph by default");
    await assertNoWrites(data);
  });
});

test("graph plan + stage-intent: invalid input → 400 coded diagnostics, zero writes", async () => {
  await withApp(async (app, data) => {
    const bad = { ...DIAMOND, issues: [1, { issue: 2, after: [2] }] };
    for (const handler of [planHandler, stageHandler]) {
      const res = await call(handler, app, bad);
      assertEquals(res.status, 400);
      const items = res.body.errors.items as any[];
      assert(items.some((e) => e.code === "self_dependency" && e.issue === 2 && typeof e.hint === "string"));
      const empty = await call(handler, app, undefined);
      assertEquals(empty.status, 400);
    }
    await assertNoWrites(data);
  });
});

test("graph plan + stage-intent: x-urban-eject — schema-invalid bodies reach the canonical parser, not Urban's generic 400", async () => {
  // Urban's pre-delegate validation would answer `{ error, issues }` without coded diagnostics; the
  // eject flag hands validation to the intent parser so every rejection carries `errors.items` + hints.
  const ops = collectOperations(parseSpec(readFileSync(join(APP_ROOT, "openapi.yaml"), "utf8")));
  for (const id of ["planDeliveryIntent", "stageDeliveryIntent"]) {
    assertEquals(ops.find((o) => o.operationId === id)?.eject, true, `${id} must be x-urban-eject`);
  }
  await withApp(async (app, data) => {
    const schemaInvalid = [{ ...DIAMOND, name: undefined }, { ...DIAMOND, issues: [] }, "not-an-object", { ...DIAMOND, extra: 1 }];
    for (const handler of [planHandler, stageHandler]) {
      for (const body of schemaInvalid) {
        const res = await call(handler, app, body);
        assertEquals(res.status, 400);
        const items = res.body.errors.items as any[];
        assert(items.length > 0 && items.every((e) => typeof e.code === "string" && typeof e.hint === "string"));
      }
    }
    await assertNoWrites(data);
  });
});

test("graph plan: the response schemas declare every plan and diagnostic field (typed clients)", () => {
  const schemas = parse(readFileSync(join(APP_ROOT, "openapi.yaml"), "utf8")).components.schemas;
  const plan = schemas.DeliveryIntentPlan;
  for (const k of ["roots", "leaves", "issues", "depthGroups", "longestChain", "sideEffects", "counts"]) {
    assert(plan.required.includes(k) && plan.properties[k], `DeliveryIntentPlan.${k}`);
  }
  assertEquals(plan.properties.counts.additionalProperties, false);
  const errors = schemas.DeliveryIntentRejected.properties.errors;
  assertEquals(errors.required, ["items", "total", "truncated"]);
  assertEquals(errors.properties.items.items.$ref, "#/components/schemas/DeliveryIntentDiagnostic");
  assertEquals(schemas.DeliveryIntentDiagnostic.required, ["code", "path", "message", "hint"]);
});

test("graph stage-intent: stages the SAME lowered graph and digest the plan previews, with a cockpit link", async () => {
  await withApp(async (app, data) => {
    const planned = await call(planHandler, app, DIAMOND);
    const res = await call(stageHandler, app, DIAMOND);
    assertEquals(res.status, 200);
    assertEquals(res.body.status, "ready");
    assertEquals(res.body.digest, planned.body.digest);
    assertEquals(res.body.plan.digest, planned.body.digest);
    assert(typeof res.body.reviewUrl === "string" && res.body.reviewUrl.includes(res.body.digest));
    const row = await deliveryGraphProposals(data).get(res.body.digest);
    assertEquals(row?.status, "staged");
    const preview = await previewIssueIntent(DIAMOND);
    assert(preview.ok);
    assertEquals(JSON.parse(String(row?.graph)), preview.lowered.graph);
  });
});

test("graph stage-intent: replay re-stages the same digest (dedupe), never deploys or dispatches", async () => {
  await withApp(async (app, data) => {
    const a = await call(stageHandler, app, DIAMOND);
    const b = await call(stageHandler, app, DIAMOND);
    assertEquals(a.body.digest, b.body.digest);
    const live = await listStagedProposals(data);
    assertEquals(live.filter((p) => p.digest === a.body.digest).length, 1);
    const keys = Object.keys(b.body);
    for (const forbidden of ["runKey", "token", "approvalToken", "processInstanceKey", "processKey", "dispatchUrl"]) {
      assert(!keys.includes(forbidden), `response must not carry a dispatch handle (${forbidden})`);
    }
    assertEquals((await deliveryGraphRuns(data).all()).length, 0);
  });
});
