import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { pipelineHtml, signal } from "../pages/velocity/pipeline.js";
test("slot pressure distinguishes busy, idle, pickup and unknown supply", () => {
  for (
    const [ready, busy, idle, label] of [[1, 2, 0, "All slots busy"], [0, 1, 2, "Spare slots"], [2, 1, 1, "Jobs queued"], [
      2,
      0,
      0,
      "No live",
    ]]
  ) {
    assertEquals(signal({ ready, busy, idle }).startsWith(label), true);
  }
});
test("empty and stale samples never claim a live constraint; charts break over gaps", () => {
  assertEquals(pipelineHtml({ latest: null }, 500).includes("No pipeline samples"), true);
  const latest = {
    ready: 0,
    busy: 0,
    idle: 5,
    observed: 0,
    review: 6,
    merge_wait: 3,
    merging: 0,
    dependencies: 0,
    attention: 0,
    convergence: 1,
  };
  const series = [0, 30].map((bucket) => ({ ...latest, bucket, samples: 1, spare: 1, contended: 0, unclaimed: 0 }));
  const html = pipelineHtml({ start: 0, end: 30, step: 15, latest, now: 1800000, series }, 500);
  assertEquals(html.includes("Stale sample"), true);
  assertEquals(html.includes("2 / 31"), true);
  assertEquals(html.match(/data-series="Review"/g)?.length, 2);
});
