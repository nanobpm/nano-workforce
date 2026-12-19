// Issue #1559: the Velocity tab carries a Compute Usage section rendered from the canonical compute
// read (getComputeSummary / getComputeBreakdown) — never transcripts, never browser-side totals.
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { parseHTML } from "linkedom";
import { assert, assertEquals } from "#test-assert";
import { computeUrls, freshness, mountCompute, renderCompute, sortGroups } from "../pages/velocity/compute.js";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));
const JS = readFileSync(`${ROOT}pages/velocity/compute.js`, "utf8");

const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const health = (over: Record<string, unknown> = {}) => ({
  neverRan: false,
  lastPassAt: new Date(NOW - 60_000).toISOString(),
  lastCompleteAt: new Date(NOW - 60_000).toISOString(),
  lagMs: 60_000,
  partial: false,
  budgetExhausted: false,
  truncated: false,
  lastError: null,
  runsPending: 0,
  runs: { total: 3, finalized: 3, partial: 0, errored: 0 },
  complete: true,
  ...over,
});
const metrics = (over: Record<string, unknown> = {}) => ({
  commands: 10,
  measured: 8,
  coverage: 0.8,
  cpuSeconds: 7200,
  wallSeconds: 9000,
  cpuSecondsPerCommand: 900,
  wallSecondsPerCommand: 1125,
  maxRssBytes: 2 * 1024 ** 3,
  p95RssBytes: 512 * 1024 ** 2,
  byStatus: { COMMITTED: 10 },
  byMeasurementState: { measured: 8, absent: 2 },
  ...over,
});
const summary = (over: Record<string, unknown> = {}) => ({
  since: "24h",
  from: "2026-12-14T12:00:00.000Z",
  to: "2026-12-15T12:00:00.000Z",
  filters: {},
  totals: metrics(),
  series: [
    { t: "2026-12-15T09:00:00.000Z", commands: 4, measured: 4, cpuSeconds: 3000, wallSeconds: 4000, maxRssBytes: 1 },
    { t: "2026-12-15T10:00:00.000Z", commands: 2, measured: 0, cpuSeconds: null, wallSeconds: null, maxRssBytes: null },
    { t: "2026-12-15T11:00:00.000Z", commands: 4, measured: 4, cpuSeconds: 4200, wallSeconds: 5000, maxRssBytes: 1 },
  ],
  collection: health(),
  ...over,
});
const breakdown = (groups: unknown[] = [
  { key: "npm", ...metrics({ cpuSeconds: 5000 }) },
  { key: "unknown", ...metrics({ cpuSeconds: null, coverage: 0, measured: 0 }) },
  { key: "git", ...metrics({ cpuSeconds: 2200 }) },
]) => ({ since: "24h", from: "", to: "", filters: {}, by: "command", groups, collection: health() });

test("the Velocity tab adds the Compute Usage App View after GitHub quota", () => {
  const ids = PAGE.nodes.map((n: { id: string }) => n.id);
  assert(ids.indexOf("github-quota") < ids.indexOf("compute"));
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "compute");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/compute.html");
});

test("the section reuses chart.js, reads the module-anchored canonical door, and never touches transcripts", () => {
  assert(JS.includes('from "./chart.js"'));
  assert(!/<polyline/.test(JS));
  assert(!/transcript/i.test(JS.replace(/^\/\/.*$/gm, "")), "no transcript reads");
  assert(!/\.reduce\(/.test(JS), "no browser-side totals");
  const m = JS.match(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/);
  assert(m);
  assertEquals(new URL(m[1] ?? "", "http://localhost/console/app-view/Workforce/velocity/compute.js").href, "http://localhost/console/app-view/Workforce/app/api/compute");
  assertEquals(computeUrls("http://x/app/api/compute", { since: "7d", by: "agent" }), {
    summary: "http://x/app/api/compute?since=7d",
    breakdown: "http://x/app/api/compute/breakdown?since=7d&by=agent",
  });
});

test("representative: tiles, coverage, freshness, hourly chart and breakdown render API values", () => {
  const html = renderCompute(summary(), breakdown());
  assert(html.includes("2 h"), "CPU hours from cpuSeconds");
  assert(html.includes("512 MiB"), "P95 RSS");
  assert(html.includes("per command, not host"), "RSS labelled per-command");
  assert(html.includes("80%"), "coverage");
  assert(html.includes("unmeasured is unknown, not zero"));
  assert(html.includes('data-state="fresh"'));
  assert(html.includes("<svg") && html.includes("CPU seconds per hour"));
  assert(html.includes("<caption>Compute by command</caption>"));
  assert(!html.includes("CPU s / delivery"), "no delivery denominator → no CPU per delivery");
  // Default sort: CPU desc, null last.
  const order = [...html.matchAll(/<th scope="row">([^<]+)<\/th>/g)].map((x) => x[1]);
  assertEquals(order, ["npm", "git", "unknown"]);
});

test("CPU per delivery renders only when the API supplies the denominator", () => {
  const html = renderCompute(summary({ totals: metrics({ cpuSecondsPerDelivery: 123.4 }) }), breakdown());
  assert(html.includes("CPU s / delivery") && html.includes("123.4"));
});

test("an hour with no measured command is a chart gap, not zero", () => {
  const html = renderCompute(summary(), breakdown());
  assert(!/: 0 CPU s over 0 measured/.test(html), "the unmeasured hour is not plotted as 0");
});

test("empty: no commands renders explicit empty states", () => {
  const html = renderCompute(summary({ totals: metrics({ commands: 0, measured: 0, coverage: null, cpuSeconds: null, p95RssBytes: null, cpuSecondsPerCommand: null }), series: [] }), breakdown([]));
  assert(html.includes("No commands recorded in this range."));
  assert(html.includes("No measured compute for this range yet."));
  assert(html.includes("No commands to break down by command"));
  assert(!html.includes("<svg"));
  assert(html.includes(">—<"), "unmeasured figures render as a dash");
});

test("zero coverage: commands exist but none measured — figures are unknown, not zero", () => {
  const s = summary({
    totals: metrics({ measured: 0, coverage: 0, cpuSeconds: null, wallSeconds: null, cpuSecondsPerCommand: null, maxRssBytes: null, p95RssBytes: null }),
    series: [{ t: "2026-12-15T11:00:00.000Z", commands: 3, measured: 0, cpuSeconds: null, wallSeconds: null, maxRssBytes: null }],
  });
  const html = renderCompute(s, breakdown());
  assert(html.includes("0 of 10 command(s) measured (0%)"));
  assert(!html.includes("0 h"), "CPU hours is not shown as zero");
  assert(html.includes("No measured compute"));
});

test("API-shaped empty hours (cpuSeconds: 0, measured: 0) render the no-measured state, not a blank chart", () => {
  const emptyHour = (t: string, commands: number) => ({ t, commands, measured: 0, cpuSeconds: 0, wallSeconds: 0, maxRssBytes: null });
  for (const [totals, series] of [
    [metrics({ commands: 0, measured: 0, coverage: null, cpuSeconds: 0, p95RssBytes: null, cpuSecondsPerCommand: null }), [emptyHour("2026-12-15T10:00:00.000Z", 0), emptyHour("2026-12-15T11:00:00.000Z", 0)]],
    [metrics({ measured: 0, coverage: 0, cpuSeconds: null, cpuSecondsPerCommand: null, p95RssBytes: null }), [emptyHour("2026-12-15T10:00:00.000Z", 0), { t: "2026-12-15T11:00:00.000Z", commands: 3, measured: 0, cpuSeconds: null, wallSeconds: null, maxRssBytes: null }]],
  ] as const) {
    const html = renderCompute(summary({ totals, series: [...series] }), breakdown());
    assert(html.includes("No measured compute for this range yet."));
    assert(!html.includes("capacity-chart"), "no blank chart");
  }
});

test("stale / partial / error / never-run collection health is explicit and distinct from coverage", () => {
  assertEquals(freshness(health({ lagMs: 2 * 3_600_000 })).state, "stale");
  assertEquals(freshness(health({ lagMs: null })).state, "stale");
  assertEquals(freshness(health({ complete: false, truncated: true })).state, "partial");
  assert(freshness(health({ complete: false, truncated: true })).text.includes("truncated"));
  assertEquals(freshness(health({ lastError: "boom" })).state, "error");
  assertEquals(freshness(health({ neverRan: true })).state, "never");
  const html = renderCompute(summary({ collection: health({ lagMs: 2 * 3_600_000 }) }), breakdown());
  assert(html.includes('data-state="stale"') && html.includes('class="compute-freshness err"') && !html.includes('role="status"'));
  assert(html.includes("80%"), "coverage still reported alongside stale health");
});

test("breakdown is sortable with aria-sort, keeps unknown rows, and only reorders API rows", () => {
  const html = renderCompute(summary(), breakdown(), { sort: { key: "key", dir: "asc" } });
  assert(html.includes('aria-sort="ascending"') && html.includes('data-sort="cpuSeconds"'));
  const order = [...html.matchAll(/<th scope="row">([^<]+)<\/th>/g)].map((x) => x[1]);
  assertEquals(order, ["git", "npm", "unknown"]);
  const g = breakdown().groups;
  assertEquals(sortGroups(g, "cpuSeconds", "asc").map((x: { key: string }) => x.key), ["git", "npm", "unknown"]);
  assertEquals(g.map((x: { key: string }) => x.key), ["npm", "unknown", "git"], "input not mutated");
  assert(renderCompute(summary(), { ...breakdown(), by: "model", available: false }).includes("Breakdown by model is not recorded yet."));
});

test("untrusted keys are escaped", () => {
  const html = renderCompute(summary(), breakdown([{ key: "<img>", ...metrics() }]));
  assert(html.includes("&lt;img&gt;") && !html.includes("<img>"));
});

test("a failed collection run with no lastError still reports a collection error", () => {
  const f = freshness(health({ lastError: null, complete: false, runs: { total: 3, finalized: 2, partial: 0, errored: 2 } }));
  assertEquals(f.state, "error");
  assert(f.text.includes("2 collection run(s) failed"));
  const both = freshness(health({ lastError: "boom", runs: { total: 3, finalized: 3, partial: 0, errored: 1 } }));
  assert(both.text.includes("boom") && both.text.includes("1 collection run(s) failed"));
});

test("the hourly chart has a data-table disclosure, empty when collapsed and filled when open", () => {
  const closed = renderCompute(summary(), breakdown());
  assert(closed.includes('data-chart="compute-cpu"') && closed.includes("Data table: CPU seconds per hour"));
  assert(!closed.includes("<caption>CPU seconds per hour</caption>"));
  const open = renderCompute(summary(), breakdown(), { tableOpen: true });
  assert(open.includes('data-chart="compute-cpu" open') && open.includes("<caption>CPU seconds per hour</caption>"));
});

test("a refresh landing before the queued toggle event keeps the user's disclosure state", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const fetchFn = async (url: string) => ({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : summary()) });
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountCompute(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://x/app/api/compute" });
  try {
    await settle();
    const sel = 'details[data-chart] table';
    const details = host.querySelector("details[data-chart]");
    assert(details, "disclosure mounted");
    assert(!host.querySelector(sel), "collapsed initially");
    // The browser has flipped `open`, but the toggle event has not run yet.
    details?.setAttribute("open", "");
    Object.assign(details ?? {}, { open: true });
    mock.timers.tick(1000);
    await settle();
    const after = host.querySelector("details[data-chart]");
    assert(after?.hasAttribute("open"), "redraw keeps the disclosure open");
    assert(host.querySelector(sel), "open disclosure is filled");
    // And the reverse: closed by the user, refresh before toggle keeps it closed.
    after?.removeAttribute("open");
    Object.assign(after ?? {}, { open: false });
    mock.timers.tick(1000);
    await settle();
    assert(!host.querySelector("details[data-chart]")?.hasAttribute("open"), "redraw keeps it closed");
  } finally {
    stop();
    mock.timers.reset();
  }
});
