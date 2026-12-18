import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { featureLease } from "./runLookup.ts";

// Issue #1071 review: which lease the run lookup reports for a feature, for every source ordering.
const ROW = { active_worker: "impl-agent", lease_until: "2024-01-01T02:00:00Z" };
const CHILD = { activeWorker: "loop-agent", leaseUntil: "2024-01-01T03:00:00Z" };

test("featureLease: no child PR → the feature row's projected lease is used (fallback)", () => {
  assertEquals(featureLease(null, ROW), { activeWorker: "impl-agent", leaseUntil: "2024-01-01T02:00:00Z" });
  assertEquals(featureLease(undefined, ROW), { activeWorker: "impl-agent", leaseUntil: "2024-01-01T02:00:00Z" });
});

test("featureLease: a leased child PR loop wins over the feature row", () => {
  assertEquals(featureLease(CHILD, ROW), { activeWorker: "loop-agent", leaseUntil: "2024-01-01T03:00:00Z" });
  // ...even when the row's deadline is later — the source, not the deadline, decides.
  assertEquals(featureLease(CHILD, { active_worker: "impl-agent", lease_until: "2099-01-01T00:00:00Z" }).activeWorker, "loop-agent");
});

test("featureLease: an unleased child falls back to the row's lease, never mixing sources", () => {
  assertEquals(featureLease({ activeWorker: null, leaseUntil: "2024-01-01T09:00:00Z" }, ROW), { activeWorker: "impl-agent", leaseUntil: "2024-01-01T02:00:00Z" });
});

test("featureLease: nothing leased anywhere → null/null (a stray deadline without a worker is dropped)", () => {
  assertEquals(featureLease(null, {}), { activeWorker: null, leaseUntil: null });
  assertEquals(featureLease({ activeWorker: null, leaseUntil: null }, { active_worker: null, lease_until: "x" }), { activeWorker: null, leaseUntil: null });
});
