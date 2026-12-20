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

test("history charts carry an accessible data table with gaps and sample counts", () => {
  const p = { busy: 1, idle: 0, ready: 0, observed: 0, convergence: 0, review: 0, dependencies: 0, merge_wait: 0, merging: 0, attention: 0, other: 0 };
  const html = pipelineHtml({ latest: p, now: 0, step: 1, start: 0, end: 1, series: [{ bucket: 0, samples: 1, ready: 2, busy: 1, idle: 0, review: 0, dependencies: 0, merge_wait: 0, attention: 0, spare: 0, contended: 1, unclaimed: 0 }] }, 600);
  assertEquals(html.includes("<table><caption>Agent work and slots</caption>"), true);
  assertEquals(html.includes("<caption>PR waits</caption>"), true);
  assertEquals(html.includes("0 (gap)"), true);
});

test("a redraw keeps open data tables open and closed ones closed", () => {
  const p = { observed: 0, ready: 0, busy: 1, idle: 0, convergence: 0, review: 0, dependencies: 0, merge_wait: 0, merging: 0, attention: 0, other: 0 };
  const data = { latest: p, now: 0, step: 1, start: 0, end: 0, series: [] };
  const html = pipelineHtml(data, 600, new Set(["PR waits"]));
  assertEquals(html.includes('<details data-chart="PR waits" open>'), true);
  assertEquals(html.includes('<details data-chart="Agent work and slots">'), true);
  assertEquals(pipelineHtml(data, 600).includes(" open>"), false);
});
