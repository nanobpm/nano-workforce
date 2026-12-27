// Tests for the compute-attribution doors (issue #1558): getComputeDeliveries, getComputeDelivery and
// getComputeAgent — thin wrappers over app/computeAttribution.ts.
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { computeDb } from "../test/computeDb.ts";
import { noopLog } from "../test/log.ts";
import getComputeAgent from "./getComputeAgent.ts";
import getComputeDeliveries from "./getComputeDeliveries.ts";
import getComputeDelivery from "./getComputeDelivery.ts";

function app(): AppApi {
  const db = computeDb();
  db.run("INSERT INTO delivery_units (unit_id, kind, repo, process_key, delivery_status) VALUES ('feature:o/r#1', 'feature', 'o/r', 'P1', 'running')");
  db.run(
    `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, process_instance_key, root_process_instance_key,
       process_definition_id, element_id, commit_status, command_kind, measurement_state, cpu_us, collected_at, updated_at)
     VALUES ('A1', 'H1', 'L1', 'P1', 'P1', 'implement-cell', 'implement', 'COMMITTED', 'test', 'measured', 42, 'x', 'x')`,
  );
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(query: Record<string, string>) {
  return { req: { method: "GET", path: "/app/api/compute", query: new URLSearchParams(query), headers: new Headers(), text: async () => "" } as never, params: {}, query, body: undefined };
}

type Res = { status: number; body: Record<string, unknown> & { totals?: { cpuUs: number | null } } };

test("getComputeDeliveries lists deliveries for the default 7d window and rejects an unknown window", async () => {
  const ok = (await getComputeDeliveries(input({}) as never, app())) as Res;
  assertEquals(ok.status, 200);
  assertEquals(ok.body.since, "7d");
  assertEquals((await getComputeDeliveries(input({ since: "1y" }) as never, app()) as Res).status, 400);
});

test("getComputeDelivery reads one delivery; 400 without id, 404 when unknown", async () => {
  const ok = (await getComputeDelivery(input({ id: "feature:o/r#1" }) as never, app())) as Res;
  assertEquals(ok.status, 200);
  assertEquals(ok.body.totals?.cpuUs, 42);
  assertEquals((await getComputeDelivery(input({}) as never, app()) as Res).status, 400);
  assertEquals((await getComputeDelivery(input({ id: "feature:nope" }) as never, app()) as Res).status, 404);
});

test("getComputeAgent reads one agent instance; 400 without key, 404 when unrecorded", async () => {
  const ok = (await getComputeAgent(input({ key: "A1" }) as never, app())) as Res;
  assertEquals(ok.status, 200);
  assertEquals(ok.body.totals?.cpuUs, 42);
  assertEquals((await getComputeAgent(input({}) as never, app()) as Res).status, 400);
  assertEquals((await getComputeAgent(input({ key: "zzz" }) as never, app()) as Res).status, 404);
});
