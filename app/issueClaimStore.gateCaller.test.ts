import assert from "node:assert/strict";
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { currentGateCallerRun } from "./issueClaimStore.ts";

function fakeData(plans: Record<string, string>, graphs: Record<string, string>): DataLayer {
  const query = async (sql: string, params: unknown[]): Promise<unknown[]> => {
    const key = String(params[0]);
    if (sql.includes('"plans"')) return key in plans ? [{ process_key: plans[key] }] : [];
    if (sql.includes('"delivery_graph_runs"')) return key in graphs ? [{ process_key: graphs[key] }] : [];
    return [];
  };
  // biome-ignore lint/suspicious/noExplicitAny: minimal test double of the DataLayer seam
  const fake: any = { open: () => ({ query }) };
  return fake;
}

test("a plan-prefixed graph step key with no plan row falls through to the graph lookup (PR #1792 review)", async () => {
  const data = fakeData({}, { "plan:deploy": "42" });
  assert.deepEqual(await currentGateCallerRun(data, "plan:deploy:n0:lock"), { launch: null, instance: "42" });
});

test("a plan claim key with a plan row answers from the plan", async () => {
  const data = fakeData({ epic: "7" }, {});
  assert.deepEqual(await currentGateCallerRun(data, "plan:epic"), { launch: null, instance: "7" });
});

test("an unknown key resolves to null", async () => {
  assert.equal(await currentGateCallerRun(fakeData({}, {}), "plan:nothing"), null);
});
