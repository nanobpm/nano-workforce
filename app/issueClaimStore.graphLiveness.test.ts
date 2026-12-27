import assert from "node:assert/strict";
import { test } from "node:test";
import type { DataLayer } from "@nanobpm/urban";
import { withGraphStepClaimLiveness } from "./issueClaimStore.ts";
import type { RunLiveness } from "./repoLockReconciler.ts";

// PR #1792 review: a relaunch reuses the graph run key under a new process instance, so a claim the
// previous instance acquired must read as `ended` even while the replacement is live.
function fakeData(row: { status: string; process_key: string | null }): DataLayer {
  const query = async (): Promise<unknown[]> => [{ status: row.status, derived_status: row.status, engine_mismatch: null, process_key: row.process_key }];
  // biome-ignore lint/suspicious/noExplicitAny: minimal test double of the DataLayer seam
  const fake: any = { open: () => ({ query }) };
  return fake;
}
const base = async (): Promise<RunLiveness> => "live";
const KEY = "graph-1:n0:lock";

test("a claim acquired by a superseded instance of a live graph run is ended", async () => {
  const live = withGraphStepClaimLiveness(fakeData({ status: "running", process_key: "200" }), base);
  assert.equal(await live(KEY, "100"), "ended");
});

test("a claim re-acquired by the replacement instance stays live", async () => {
  const live = withGraphStepClaimLiveness(fakeData({ status: "running", process_key: "200" }), base);
  assert.equal(await live(KEY, "200"), "live");
});

test("a claim with no recorded instance falls back to the run status", async () => {
  const live = withGraphStepClaimLiveness(fakeData({ status: "running", process_key: "200" }), base);
  assert.equal(await live(KEY, null), "live");
  assert.equal(await live(KEY), "live");
});

// PR #1792 review: `plan:<planKey>` claims are reused by a relaunch too, so the fallback must compare the
// acquiring instance with `plans.process_key` before delegating to the run-status check.
function fakePlanData(processKey: string | null): DataLayer {
  const query = async (sql: string): Promise<unknown[]> => (sql.includes('"plans"') ? [{ process_key: processKey }] : []);
  // biome-ignore lint/suspicious/noExplicitAny: minimal test double of the DataLayer seam
  const fake: any = { open: () => ({ query }) };
  return fake;
}

test("a plan claim acquired by a superseded plan instance is ended", async () => {
  const live = withGraphStepClaimLiveness(fakePlanData("200"), base);
  assert.equal(await live("plan:p1", "100"), "ended");
});

test("a plan claim held by the current plan instance defers to the run status", async () => {
  const live = withGraphStepClaimLiveness(fakePlanData("200"), base);
  assert.equal(await live("plan:p1", "200"), "live");
  assert.equal(await live("plan:p1", null), "live");
});

test("a plan claim with no plan row defers to the run status", async () => {
  const live = withGraphStepClaimLiveness(fakePlanData(null), base);
  assert.equal(await live("plan:p1", "100"), "live");
});
