// Guard for the /compute surface reservation (issue #1557, epic #1551). Every /compute operation of the
// epic is pre-declared in openapi.yaml (own path, unique operationId, `compute` tag, the shared-secret
// security, an own response schema, a `d8ctl nwf compute <word>` x-cli command) and registered with its
// own operations/<operationId>.ts handler. Reserved ones answer 501 until their owner implements them.
// Also covers the implemented reads' authorization and validation.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AppApi } from "@nanobpm/urban";
import { collectOperations, parseSpec } from "@nanobpm/urban/toolkit";
import { parse as parseYaml } from "yaml";
import { assert, assertEquals } from "#test-assert";
import { computeDb, insertUsage } from "../test/computeFixtures.ts";
import { operations } from "../nano-generated/controller.ts";
import { noopLog } from "../test/log.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SPEC_TEXT = readFileSync(join(ROOT, "openapi.yaml"), "utf8");

/** operationId → [path, d8ctl word, owning issue, response schema, implemented]. */
const RESERVATION: Record<string, [string, string, number, string, boolean]> = {
  getComputeSummary: ["/compute/summary", "summary", 1557, "ComputeSummary", true],
  getComputeBreakdown: ["/compute/breakdown", "breakdown", 1557, "ComputeBreakdown", true],
  getComputeStatus: ["/compute/status", "status", 1557, "ComputeCollectionStatus", true],
  getComputeAgent: ["/compute/agents/{agent}", "agent", 1558, "ComputeAgentReport", false],
  getComputeDelivery: ["/compute/deliveries/{delivery}", "delivery", 1558, "ComputeDeliveryReport", false],
  listComputeExecutions: ["/compute/executions", "executions", 1560, "ComputeExecutionPage", false],
  getComputeGuidance: ["/compute/guidance", "guidance", 1561, "ComputeGuidanceReport", false],
  getComputeCohortReport: ["/compute/cohorts", "cohorts", 1563, "ComputeCohortReport", false],
};

type Handler = (input: unknown, app: AppApi) => unknown;
const registry = operations as unknown as Record<string, Handler>;

function app(): AppApi {
  return { log: noopLog(), data: { source: () => ({ db: computeDb() }) } } as unknown as AppApi;
}

function input(path: string, query: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return {
    req: { method: "GET", path: `/app/api${path}`, query: new URLSearchParams(), headers: new Headers(headers), text: async () => "" },
    params: {},
    query,
    body: undefined,
  };
}

test("every reserved /compute operation is declared once with its tag, security, x-cli and own schema", () => {
  const doc = parseYaml(SPEC_TEXT) as {
    paths: Record<string, Record<string, { operationId?: string; tags?: string[]; security?: unknown[]; responses: Record<string, { content?: { "application/json"?: { schema?: { $ref?: string } } } }> }>>;
    components: { schemas: Record<string, { description?: string }> };
  };
  const ops = collectOperations(parseSpec(SPEC_TEXT));
  const computePaths = Object.keys(doc.paths).filter((p) => p.startsWith("/compute"));
  assertEquals(computePaths.sort(), Object.values(RESERVATION).map((r) => r[0]).sort());
  const schemas = new Set<string>();
  for (const [opId, [path, word, issue, schema, implemented]] of Object.entries(RESERVATION)) {
    const op = doc.paths[path]?.get;
    assertEquals(op?.operationId, opId);
    assertEquals(op?.tags, ["compute"]);
    assertEquals(op?.security, [{ hookSecret: [] }, {}]);
    assertEquals(op?.responses["200"]?.content?.["application/json"]?.schema?.$ref, `#/components/schemas/${schema}`);
    assert(op?.responses["401"] !== undefined, `${opId} declares 401`);
    if (!implemented) {
      assert(op?.responses["501"] !== undefined, `${opId} declares 501`);
      assertEquals(doc.components.schemas[schema]?.description, `reserved for #${issue}`);
    }
    assert(!schemas.has(schema), `${schema} is shared`);
    schemas.add(schema);
    const parsed = ops.find((o) => o.operationId === opId);
    assertEquals(parsed?.cli?.command, ["compute", word]);
    assert(SPEC_TEXT.includes(`${opId.padEnd(23)} ${path}`), `reservation map comment lists ${opId}`);
  }
  assertEquals(ops.filter((o) => o.path.startsWith("/compute")).length, Object.keys(RESERVATION).length);
});

test("every reserved /compute operation is registered with its own handler", () => {
  for (const opId of Object.keys(RESERVATION)) {
    assertEquals(typeof registry[opId], "function", `${opId} registered`);
    readFileSync(join(ROOT, "operations", `${opId}.ts`), "utf8");
  }
});

test("reserved /compute operations answer 501 with a clear not-implemented message", async () => {
  for (const [opId, [path, word, issue, , implemented]] of Object.entries(RESERVATION)) {
    if (implemented) continue;
    const res = (await registry[opId]?.(input(path), app())) as { status: number; body: { error: string } };
    assertEquals(res.status, 501, opId);
    assert(res.body.error.includes(`nwf compute ${word}`) && res.body.error.includes(`#${issue}`), res.body.error);
  }
});

test("/compute operations enforce the shared secret when it is set", async () => {
  const prev = process.env.NANO_PR_WEBHOOK_SECRET;
  process.env.NANO_PR_WEBHOOK_SECRET = "s3cret";
  try {
    for (const [opId, [path]] of Object.entries(RESERVATION)) {
      const denied = (await registry[opId]?.(input(path, { by: "family" }), app())) as { status: number };
      assertEquals(denied.status, 401, `${opId} without secret`);
      const ok = (await registry[opId]?.(input(path, { by: "family" }, { "x-hook-secret": "s3cret" }), app())) as { status: number };
      assert(ok.status !== 401, `${opId} with secret`);
    }
  } finally {
    if (prev === undefined) delete process.env.NANO_PR_WEBHOOK_SECRET;
    else process.env.NANO_PR_WEBHOOK_SECRET = prev;
  }
});

test("getComputeSummary returns the canonical summary and rejects bad input", async () => {
  const db = computeDb();
  insertUsage(db, { item: "1", at: new Date(Date.now() - 3_600_000).toISOString(), cpuUs: 2_000_000 });
  const a = { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
  const res = (await registry.getComputeSummary?.(input("/compute/summary"), a)) as { status: number; body: { since: string; totals: { cpuSeconds: number } } };
  assertEquals(res.status, 200);
  assertEquals(res.body.since, "24h");
  assertEquals(res.body.totals.cpuSeconds, 2);
  assertEquals(((await registry.getComputeSummary?.(input("/compute/summary", { since: "1y" }), a)) as { status: number }).status, 400);
  assertEquals(((await registry.getComputeSummary?.(input("/compute/summary", { family: "a b" }), a)) as { status: number }).status, 400);
});

test("getComputeBreakdown validates the dimension and limit", async () => {
  const a = app();
  const ok = (await registry.getComputeBreakdown?.(input("/compute/breakdown", { by: "repo", limit: 5 }), a)) as { status: number; body: { available: boolean } };
  assertEquals(ok.status, 200);
  assertEquals(ok.body.available, false);
  assertEquals(((await registry.getComputeBreakdown?.(input("/compute/breakdown", { by: "host" }), a)) as { status: number }).status, 400);
  assertEquals(((await registry.getComputeBreakdown?.(input("/compute/breakdown", { by: "family", limit: 0 }), a)) as { status: number }).status, 400);
});

test("getComputeStatus returns collection health", async () => {
  const res = (await registry.getComputeStatus?.(input("/compute/status"), app())) as { status: number; body: { complete: boolean; runsTracked: number } };
  assertEquals(res.status, 200);
  assertEquals(res.body.runsTracked, 0);
});
