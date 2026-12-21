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
