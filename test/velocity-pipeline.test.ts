import { mock, test } from "node:test";
import { parseHTML } from "linkedom";
import { assert, assertEquals } from "#test-assert";
import { mountPipeline, pipelineHtml, signal } from "../pages/velocity/pipeline.js";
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

const sample = { observed: 0, ready: 0, busy: 1, idle: 0, convergence: 0, review: 0, dependencies: 0, merge_wait: 0, merging: 0, attention: 0, other: 0 };
const body = (since: string) => ({ since, now: 0, step: 15, start: 0, end: 0, latest: sample, series: [] });
const settle = () => new Promise((r) => setImmediate(r));
function mountHost() {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  return { document, host };
}

test("mountPipeline: a range change aborts the superseded request and its late response never renders", async () => {
  const { document, host } = mountHost();
  const calls: Array<{ since: string | null; signal?: AbortSignal; resolve: () => void }> = [];
  const fetchFn = (url: URL, init: { signal?: AbortSignal }) =>
    new Promise((resolve) => {
      const since = url.searchParams.get("since");
      calls.push({ since, signal: init.signal, resolve: () => resolve({ ok: true, status: 200, json: async () => body(since ?? "") }) });
    });
  const stop = mountPipeline(host, { fetch: fetchFn, dataUrl: "http://x/app/api/pipeline" });
  try {
    const select = host.querySelector("select");
    assert(select, "range select mounted");
    // linkedom has no settable select.value: shadow it on the instance as a user pick would set it.
    if (select) Object.defineProperty(select, "value", { value: "7d" });
    select?.dispatchEvent(new document.defaultView.Event("change"));
    assertEquals(calls.length, 2);
    assertEquals(calls[1]?.since, "7d");
    assert(calls[0]?.signal?.aborted && !calls[1]?.signal?.aborted, "only the superseded request is aborted");
    calls[0]?.resolve();
    await settle();
    assert(host.querySelector("article")?.textContent?.includes("Loading pipeline"), "a superseded response never renders");
    calls[1]?.resolve();
    await settle();
    assert(host.querySelector("article")?.innerHTML.includes("Tracked PRs"), "the current response renders");
  } finally {
    stop();
  }
});

test("mountPipeline: dispose aborts the in-flight request and nothing renders or retries afterwards", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { host } = mountHost();
  const signals: AbortSignal[] = [];
  const pending: Array<() => void> = [];
  const fetchFn = (_url: URL, init: { signal?: AbortSignal }) =>
    new Promise((resolve) => {
      if (init.signal) signals.push(init.signal);
      pending.push(() => resolve({ ok: true, status: 200, json: async () => body("24h") }));
    });
  try {
    const stop = mountPipeline(host, { fetch: fetchFn, dataUrl: "http://x/app/api/pipeline" });
    const before = host.innerHTML;
    stop();
    assert(signals.length === 1 && signals[0]?.aborted, "in-flight request aborted on dispose");
    for (const p of pending.splice(0)) p();
    await settle();
    mock.timers.tick(60_000);
    await settle();
    assertEquals(host.innerHTML, before, "no render after dispose");
    assertEquals(signals.length, 1, "no retry after dispose");
  } finally {
    mock.timers.reset();
  }
});

test("mountPipeline: a failure retries on the poll interval, but an authorization failure stops retrying", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  for (const [status, retries] of [[500, true], [401, false], [403, false]] as const) {
    const { host } = mountHost();
    let calls = 0;
    const fetchFn = async () => (calls++, { ok: false, status, json: async () => ({}) });
    const stop = mountPipeline(host, { fetch: fetchFn, dataUrl: "http://x/app/api/pipeline" });
    try {
      await settle();
      const text = host.querySelector("[role=status]")?.textContent ?? "";
      assert(retries ? text.includes("Retrying") : text.includes("Access denied"), `${status}: ${text}`);
      mock.timers.tick(30_000);
      await settle();
      assertEquals(calls, retries ? 2 : 1, `${status} retry`);
    } finally {
      stop();
    }
  }
  mock.timers.reset();
});

test("mountPipeline: a superseded request's late authorization failure never stops polling", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { document, host } = mountHost();
  const calls: Array<{ since: string | null; resolve: (status: number) => void }> = [];
  const fetchFn = (url: URL) =>
    new Promise((resolve) => {
      const since = url.searchParams.get("since");
      calls.push({ since, resolve: (status) => resolve({ ok: status === 200, status, json: async () => body(since ?? "") }) });
    });
  const stop = mountPipeline(host, { fetch: fetchFn, dataUrl: "http://x/app/api/pipeline" });
  try {
    const select = host.querySelector("select");
    if (select) Object.defineProperty(select, "value", { value: "7d" });
    select?.dispatchEvent(new document.defaultView.Event("change"));
    calls[1]?.resolve(200);
    await settle();
    calls[0]?.resolve(401);
    await settle();
    assert(!host.querySelector("[role=status]")?.textContent?.includes("Access denied"), "no access-denied from a superseded request");
    mock.timers.tick(30_000);
    await settle();
    assertEquals(calls.length, 3, "the current request keeps polling");
    calls[2]?.resolve(200);
    await settle();
    mock.timers.tick(30_000);
    await settle();
    assertEquals(calls.length, 4, "polling survives past the next successful cycle");
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("issue #1717: shows sample age and collector health for startup, slow, failed and recovery", async () => {
  const { collectorHtml, formatAge } = await import("../pages/velocity/pipeline.js");
  assertEquals([formatAge(45000), formatAge(251000)], ["45s", "4m 11s"]);
  const base = { intervalMs: 60000, startedAt: 0, lastAttemptAt: 0, lastSuccessAt: null, lastDurationMs: null, consecutiveFailures: 0, skippedTicks: 0 };
  assert(collectorHtml({ ...base, phase: "starting" }, 1000).includes("starting"));
  assert(collectorHtml({ ...base, phase: "slow", lastDurationMs: 130000, skippedTicks: 2, lastSuccessAt: 0 }, 130000).includes("2 tick(s) skipped"));
  assert(collectorHtml({ ...base, phase: "failed", consecutiveFailures: 3 }, 1000).includes("3 consecutive failed"));
  assert(collectorHtml({ ...base, phase: "recovered", lastSuccessAt: 0 }, 5000).includes("recovered"));
  assertEquals(collectorHtml(null, 0), "");
  const p = { busy: 1, idle: 0, ready: 0, observed: 0, convergence: 0, review: 0, dependencies: 0, merge_wait: 0, merging: 0, attention: 0, other: 0 };
  // Age is taken from the sample's own observation: a 251s-old sample stays stale, never relabelled.
  const stale = pipelineHtml({ latest: p, now: 251000, ageMs: 251000, step: 15, start: 0, end: 4, series: [], collector: { ...base, phase: "failed", consecutiveFailures: 1 } }, 600);
  assert(stale.includes("Stale sample") && stale.includes("sample age 4m 11s") && stale.includes('data-phase="failed"'));
  const fresh = pipelineHtml({ latest: p, now: 30000, ageMs: 30000, step: 15, start: 0, end: 4, series: [], collector: { ...base, phase: "healthy", lastSuccessAt: 0 } }, 600);
  assert(!fresh.includes("Stale sample") && fresh.includes("sample age 30s"));
});
