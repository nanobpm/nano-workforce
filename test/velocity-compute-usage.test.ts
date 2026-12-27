// Issue #1559: the Velocity tab carries a Compute Usage section rendered from the canonical compute
// read (getComputeSummary / getComputeBreakdown) — never transcripts, never browser-side totals.
import { readFileSync } from "node:fs";
import { mock, test } from "node:test";
import { parseHTML } from "linkedom";
import { assert, assertEquals } from "#test-assert";
import { appRootOf, computeUrls, executionsUrl, focusSelectorFor, freshness, mountComputeUsage, renderComputeUsage, renderExecutions, renderTestEconomics, sortGroups } from "../pages/velocity/compute-usage.js";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));
const JS = readFileSync(`${ROOT}pages/velocity/compute-usage.js`, "utf8");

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
  assert(ids.indexOf("github-quota") < ids.indexOf("compute-usage"));
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "compute-usage");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/compute-usage.html");
});

test("the section reuses chart.js, reads the module-anchored canonical door, and never touches transcripts", () => {
  assert(JS.includes('from "./chart.js"'));
  assert(!/<polyline/.test(JS));
  // Transcripts are LINKED (an API-supplied Cockpit route, issue #1560), never read or copied here.
  assert(!/transcripts|agent-instances|\/history/i.test(JS.replace(/^\/\/.*$/gm, "")), "no transcript reads");
  assert(!/\.reduce\(/.test(JS), "no browser-side totals");
  const m = JS.match(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/);
  assert(m);
  assertEquals(new URL(m[1] ?? "", "http://localhost/console/app-view/Workforce/velocity/compute-usage.js").href, "http://localhost/console/app-view/Workforce/app/api/compute");
  assertEquals(computeUrls("http://x/app/api/compute", { since: "7d", by: "agent" }), {
    summary: "http://x/app/api/compute?since=7d",
    breakdown: "http://x/app/api/compute/breakdown?since=7d&by=agent",
    tests: "http://x/app/api/compute/tests?since=7d",
  });
  assertEquals(computeUrls("http://x/app/api/compute", { since: "30d", by: "agent", repo: "o/r" }).tests, "http://x/app/api/compute/tests?since=30d&repo=o%2Fr");
});

test("representative: tiles, coverage, freshness, hourly chart and breakdown render API values", () => {
  const html = renderComputeUsage(summary(), breakdown());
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
  const order = [...html.matchAll(/<th scope="row"><button type="button" data-drill="([^"]+)"/g)].map((x) => x[1]);
  assertEquals(order, ["npm", "git", "unknown"]);
});

test("CPU per delivery renders only when the API supplies the denominator", () => {
  const html = renderComputeUsage(summary({ totals: metrics({ cpuSecondsPerDelivery: 123.4 }) }), breakdown());
  assert(html.includes("CPU s / delivery") && html.includes("123.4"));
});

test("an hour with no measured command is a chart gap, not zero", () => {
  const html = renderComputeUsage(summary(), breakdown());
  assert(!/: 0 CPU s over 0 measured/.test(html), "the unmeasured hour is not plotted as 0");
});

test("empty: no commands renders explicit empty states", () => {
  const html = renderComputeUsage(summary({ totals: metrics({ commands: 0, measured: 0, coverage: null, cpuSeconds: null, p95RssBytes: null, cpuSecondsPerCommand: null }), series: [] }), breakdown([]));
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
  const html = renderComputeUsage(s, breakdown());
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
    const html = renderComputeUsage(summary({ totals, series: [...series] }), breakdown());
    assert(html.includes("No measured compute for this range yet."));
    assert(!html.includes("capacity-chart"), "no blank chart");
  }
});

test("stale / partial / error / never-run collection health is explicit and distinct from coverage", () => {
  assertEquals(freshness(health({ lagMs: 2 * 3_600_000 })).state, "stale");
  assertEquals(freshness(health({ lagMs: null })).state, "stale");
  {
    // A first pass that exhausts its discovery budget leaves lagMs null: stale must still explain why.
    const f = freshness(health({ lagMs: null, complete: false, budgetExhausted: true, runsPending: 3 }));
    assertEquals(f.state, "stale");
    assert(f.text.includes("read budget exhausted") && f.text.includes("3 run(s) pending"), f.text);
  }
  assertEquals(freshness(health({ complete: false, truncated: true })).state, "partial");
  assert(freshness(health({ complete: false, truncated: true })).text.includes("truncated"));
  assertEquals(freshness(health({ lastError: "boom" })).state, "error");
  assertEquals(freshness(health({ neverRan: true })).state, "never");
  const html = renderComputeUsage(summary({ collection: health({ lagMs: 2 * 3_600_000 }) }), breakdown());
  assert(html.includes('data-state="stale"') && html.includes('class="compute-freshness err"') && !html.includes('role="status"'));
  assert(html.includes("80%"), "coverage still reported alongside stale health");
});

test("breakdown is sortable with aria-sort, keeps unknown rows, and only reorders API rows", () => {
  const html = renderComputeUsage(summary(), breakdown(), { sort: { key: "key", dir: "asc" } });
  assert(html.includes('aria-sort="ascending"') && html.includes('data-sort="cpuSeconds"'));
  const order = [...html.matchAll(/<th scope="row"><button type="button" data-drill="([^"]+)"/g)].map((x) => x[1]);
  assertEquals(order, ["git", "npm", "unknown"]);
  const g = breakdown().groups;
  assertEquals(sortGroups(g, "cpuSeconds", "asc").map((x: { key: string }) => x.key), ["git", "npm", "unknown"]);
  assertEquals(g.map((x: { key: string }) => x.key), ["npm", "unknown", "git"], "input not mutated");
  assert(renderComputeUsage(summary(), { ...breakdown(), by: "model", available: false }).includes("Breakdown by model is not recorded yet."));
});

test("untrusted keys are escaped", () => {
  const html = renderComputeUsage(summary(), breakdown([{ key: "<img>", ...metrics() }]));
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
  const closed = renderComputeUsage(summary(), breakdown());
  assert(closed.includes('data-chart="compute-cpu"') && closed.includes("Data table: CPU seconds per hour"));
  assert(!closed.includes("<caption>CPU seconds per hour</caption>"));
  const open = renderComputeUsage(summary(), breakdown(), { tableOpen: true });
  assert(open.includes('data-chart="compute-cpu" open') && open.includes("<caption>CPU seconds per hour</caption>"));
});

test("a refresh landing before the queued toggle event keeps the user's disclosure state", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const fetchFn = async (url: string) => ({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : summary()) });
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://x/app/api/compute" });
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

test("a superseded refresh is aborted and its late response never renders", async () => {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const signals: AbortSignal[] = [];
  const pending: Array<() => void> = [];
  const fetchFn = (url: string, init: { signal?: AbortSignal }) => {
    if (init.signal) signals.push(init.signal);
    const since = new URL(url).searchParams.get("since");
    const body = url.includes("breakdown") ? breakdown() : summary({ since });
    return new Promise((resolve) => pending.push(() => resolve({ ok: true, status: 200, json: async () => body })));
  };
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  try {
    await settle();
    // No render has landed yet, so drive the change from a standalone control carrying the filter.
    const select = document.createElement("input");
    select.setAttribute("data-filter", "range");
    select.setAttribute("value", "7d");
    host.appendChild(select);
    select.dispatchEvent(new document.defaultView.Event("change", { bubbles: true }));
    assertEquals(signals.length, 6);
    assert(signals.slice(0, 3).every((x) => x.aborted), "superseded 24h requests aborted");
    assert(signals.slice(3).every((x) => !x.aborted), "current 7d requests live");
    for (const p of pending.splice(0)) p();
    await settle();
    assert(host.querySelector('[data-filter="range"] option[value="7d"][selected]'), "the current 7d response renders");
    assert(!host.textContent?.includes("Could not load"), "an aborted request is not reported as a failure");
  } finally {
    stop();
  }
});

test("dispose aborts the in-flight request, removes listeners and never renders or announces afterwards", async () => {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const signals: AbortSignal[] = [];
  const pending: Array<() => void> = [];
  let calls = 0;
  const fetchFn = (url: string, init: { signal?: AbortSignal }) => {
    calls++;
    if (init.signal) signals.push(init.signal);
    return new Promise((resolve) => pending.push(() => resolve({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : summary()) })));
  };
  const added: string[] = [];
  const removed: string[] = [];
  const add = host.addEventListener.bind(host);
  const rem = host.removeEventListener.bind(host);
  Object.assign(host, {
    addEventListener: (t: string, f: EventListener, o?: boolean) => (added.push(t), add(t, f, o)),
    removeEventListener: (t: string, f: EventListener, o?: boolean) => (removed.push(t), rem(t, f, o)),
  });
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  const before = host.innerHTML;
  stop();
  assert(signals.length === 3 && signals.every((s) => s.aborted), "in-flight requests aborted on dispose");
  for (const t of ["change", "click", "toggle"]) assert(removed.includes(t), `${t} listener removed`);
  for (const p of pending.splice(0)) p();
  await new Promise((r) => setImmediate(r));
  assertEquals(host.innerHTML, before, "no render or announcement after dispose");
  const select = document.createElement("select");
  select.setAttribute("data-filter", "range");
  host.appendChild(select);
  select.dispatchEvent(new document.defaultView.Event("change", { bubbles: true }));
  assertEquals(calls, 3, "a change after dispose starts no fetch");
  assert(added.length >= 3);
});

test("a redraw that removes the focused control keeps focus inside the panel", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  // linkedom does not track focus: model document.activeElement via Element.prototype.focus.
  let active: unknown = document.body;
  Object.defineProperty(document, "activeElement", { get: () => active, configurable: true });
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(host));
  const restoreFocus = proto.focus;
  proto.focus = function (this: unknown) {
    active = this;
  };
  let groups: unknown[] | undefined;
  const fetchFn = async (url: string) => ({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown(groups) : summary()) });
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://x/app/api/compute" });
  try {
    await settle();
    const header = host.querySelector("[data-sort]") as HTMLElement | null;
    assert(header, "sortable header rendered");
    header?.setAttribute("tabindex", "0");
    header?.focus();
    assertEquals(document.activeElement, header);
    groups = [];
    mock.timers.tick(1000);
    await settle();
    assert(!host.querySelector("[data-sort]"), "the empty breakdown drops the header");
    const fallback = host.querySelector('[data-part="body"]');
    assertEquals(document.activeElement, fallback, "focus moves to the panel body fallback");
    assertEquals(fallback?.getAttribute("tabindex"), "-1");
  } finally {
    stop();
    mock.timers.reset();
    proto.focus = restoreFocus;
  }
});

test("renderComputeUsage marks the live opts.since/opts.by as selected over stale cached data", () => {
  const html = renderComputeUsage(summary({ since: "24h" }), breakdown(), { since: "7d", by: "command" });
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  assert(document.querySelector('[data-filter="range"] option[value="7d"][selected]'), "live range selected");
  assert(!document.querySelector('[data-filter="range"] option[value="24h"][selected]'), "stale range not selected");
  assert(document.querySelector(".compute-loading"), "stale figures replaced by a loading notice");
  assert(!document.querySelector(".capacity-tiles"), "stale totals hidden");
  assert(!document.querySelector(".compute-freshness"), "no 'current' claim for stale data");
});

test("renderComputeUsage hides a stale breakdown under a different live breakdown", () => {
  const html = renderComputeUsage(summary({ since: "24h" }), breakdown(), { since: "24h", by: "__other__" });
  assert(html.includes("compute-loading"), "stale breakdown hidden");
});

test("a partial failure aborts the sibling request", async () => {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  let summarySignal: AbortSignal | undefined;
  const fetchFn = (url: string, init: { signal?: AbortSignal }) => {
    if (url.includes("breakdown")) return Promise.reject(new Error("boom"));
    summarySignal = init.signal;
    return new Promise(() => {});
  };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  try {
    await new Promise((r) => setImmediate(r));
    assert(summarySignal?.aborted, "summary request aborted after breakdown failed");
    assert(host.textContent?.includes("Could not load"), "failure reported");
  } finally {
    stop();
  }
});

// ── Test economics (issue #1707) ──────────────────────────────────────────────────────────────
const scope = (s: string, over: Record<string, unknown> = {}) => ({ scope: s, commands: 0, measured: 0, coverage: null, cpuSeconds: 0, medianCpuSeconds: null, p95CpuSeconds: null, medianWallSeconds: null, p95WallSeconds: null, p95RssBytes: null, sufficient: false, ...over });
const econ = (over: Record<string, unknown> = {}) => ({
  since: "24h",
  from: "",
  to: "",
  filters: {},
  thresholds: { minSamples: 5, minCoverage: 0.5, fullSuiteShare: 0.5, expensiveTargetedCpuSeconds: 60 },
  coverage: { testCommands: 7, measured: 6, measurementCoverage: 0.857, attributed: 6, attributionCoverage: 0.857, residualCommands: 1, residualCpuSeconds: 7 },
  repos: [
    { repo: "o/a", attributed: true, commands: 5, measured: 4, coverage: 0.8, cpuSeconds: 7200, medianCpuSeconds: 100, p95CpuSeconds: 100, medianWallSeconds: 200, p95WallSeconds: 200, p95RssBytes: 1024 ** 2, fullSuiteShare: 0.6, residual: { commands: 1, measured: 1, cpuSeconds: 7 }, scopes: [scope("workspace", { commands: 3, coverage: 1, cpuSeconds: 300 }), scope("package"), scope("targeted", { commands: 2 }), scope("unknown")], candidates: [{ kind: "missing-light-path", repo: "o/a", runner: "cargo", evidence: {}, text: "no targeted run observed" }] },
    { repo: "unknown", attributed: false, commands: 1, measured: 1, coverage: 1, cpuSeconds: 50, scopes: [], residual: {}, candidates: [] },
  ],
  truncated: false,
  drilldown: {
    repo: null,
    byRunner: [{ key: "npm · workspace", scope: "workspace", commands: 3, coverage: 1, cpuSeconds: 300 }],
    byStage: [{ key: "implement-task", scope: null, commands: 5, coverage: 1, cpuSeconds: 300 }],
    repeats: { runs: 1, fullSuiteRuns: 1, fullSuitePerRun: 3, runsWithRepeats: 1, medianPerRun: 5, maxPerRun: 5, unlinked: 1 },
    perMergedPr: { mergedPrs: 2, withTests: 2, testCommands: 6, measured: 5, testCpuSeconds: 320, testsPerMergedPr: 3, cpuSecondsPerMergedPr: 160 },
    trend: { bucket: "hour", points: [{ t: "2026-12-15T10:00:00.000Z", commands: 0, measured: 0, cpuSeconds: null, state: "no-data" }, { t: "2026-12-15T11:00:00.000Z", commands: 0, measured: 0, cpuSeconds: null, state: "not-collected" }] },
  },
  unavailable: [{ dimension: "suite", reason: "not recorded" }],
  ...over,
});

test("test economics: leaderboard, scopes side by side, unattributed row, denominators, unavailable and candidates", () => {
  const html = renderTestEconomics(econ(), { since: "24h", repo: "" });
  assert(html.includes("2 h"), "test CPU hours");
  assert(html.includes("unknown (unattributed)"), "unattributed kept as a row");
  assert(html.indexOf("o/a") < html.indexOf("unknown (unattributed)"), "API rank order kept");
  assert(html.includes("of 2 PR(s) merged"), "explicit merged-PR denominator");
  assert(html.includes("Unavailable: suite"), "unsupported dimension marked unavailable");
  assert(html.includes("missing-light-path"), "candidate rendered");
  assert(html.includes("no savings or equivalence"), "advisory caveat");
  assert(html.includes("not collected yet") && html.includes("no data"), "missing intervals distinguished");
  assert(html.includes("By workflow stage") && html.includes("npm · workspace"), "drill-down tables");
  assert(html.includes('class="quota-table"'), "tables sit in the scrollable wrapper for narrow viewports");
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  assertEquals(document.querySelectorAll("tbody tr").length > 0, true);
});

test("test economics: sparse, error and stale-selection states", () => {
  assert(renderTestEconomics(econ({ repos: [] }), { since: "24h" }).includes("No test invocations"), "sparse");
  assert(renderTestEconomics({ error: "HTTP 500" }, { since: "24h" }).includes("Test economics unavailable: HTTP 500"), "error");
  assert(renderTestEconomics(econ(), { since: "7d" }).includes("Loading test economics for 7d"), "range mismatch");
  assert(renderTestEconomics(econ(), { since: "24h", repo: "o/a" }).includes("Loading"), "repo mismatch");
  assert(!renderTestEconomics(econ({ repos: [{ ...econ().repos[0], repo: "<b>x</b>" }] }), { since: "24h" }).includes("<b>x</b>"), "escaped");
});

test("test economics: a failed tests read never hides the usage figures", async () => {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const fetchFn = async (url: string) =>
    url.includes("/tests") ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : summary()) };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  try {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert(host.textContent?.includes("Test economics unavailable: HTTP 503"), "section-level error");
    assert(!host.textContent?.includes("Could not load compute usage"), "usage still renders");
  } finally {
    stop();
  }
});

test("test economics: a stalled tests read never blocks the usage panel or the poll", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  let usageReads = 0;
  const fetchFn = (url: string) => {
    if (url.includes("/tests")) return new Promise(() => {});
    usageReads++;
    return Promise.resolve({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : summary()) });
  };
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://x/app/api/compute" });
  try {
    await settle();
    await settle();
    assert(host.querySelector("details[data-chart]"), "usage rendered while the tests read is pending");
    mock.timers.tick(1000);
    await settle();
    await settle();
    assertEquals(usageReads, 4);
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("test economics: the trend disclosure keeps its open state across a refresh", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const fetchFn = async (url: string) => ({ ok: true, status: 200, json: async () => (url.includes("/tests") ? econ() : url.includes("breakdown") ? breakdown() : summary()) });
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://x/app/api/compute" });
  try {
    await settle();
    await settle();
    const d = host.querySelector('details[data-part="test-trend"]');
    assert(d, "trend disclosure mounted");
    d?.setAttribute("open", "");
    Object.assign(d ?? {}, { open: true });
    mock.timers.tick(1000);
    await settle();
    await settle();
    assert(host.querySelector('details[data-part="test-trend"]')?.hasAttribute("open"), "still open after redraw");
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("test economics: an empty leaderboard still renders drill-down facts and the trend", () => {
  const html = renderTestEconomics(econ({ repos: [] }), { since: "24h", repo: "" });
  assert(html.includes("No test invocations"), "empty notice kept");
  assert(html.includes("of 2 PR(s) merged"), "merged-PR denominator still shown");
  assert(html.includes("Unavailable: suite"), "unavailable dimensions still shown");
  assert(html.includes("not collected yet"), "trend still distinguishes uncollected intervals");
});

test("a pending economics read stays abortable after usage lands (dispose aborts it)", async () => {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  let testsSignal: AbortSignal | undefined;
  const fetchFn = (url: string, init: { signal?: AbortSignal }) => {
    if (url.includes("/tests")) {
      testsSignal = init.signal;
      return new Promise(() => {});
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : summary()) });
  };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert(testsSignal && !testsSignal.aborted, "economics read pending");
  stop();
  assert(testsSignal?.aborted, "dispose aborts the still-pending economics read");
});

const execution = (over: Record<string, unknown> = {}) => ({
  producedAt: "2026-12-15T11:00:00.000Z",
  command: "npm",
  kind: "test",
  scope: "workspace",
  repo: "o/r",
  repoSource: "process",
  model: "unknown",
  agent: "senior:feature",
  worker: "w1",
  stage: "implement",
  status: "COMMITTED",
  measurementState: "measured",
  cpuSeconds: 120,
  wallSeconds: 300,
  maxRssBytes: 1024 ** 3,
  agentInstanceKey: "A1",
  historyItemKey: "H9",
  processInstanceKey: "P2",
  rootProcessInstanceKey: "P1",
  processDefinitionId: "feature",
  jobKey: "J1",
  elementInstanceKey: "E1",
  history: "available",
  transcriptPath: "/#/cockpit/P1/agent/A",
  ...over,
});
const execPage = (items: unknown[], over: Record<string, unknown> = {}) => ({ since: "24h", from: "", to: "", filters: { command: "npm" }, sort: "cpu", items, page: { totalItems: items.length, limit: 50, nextCursor: null }, collection: health(), ...over });

test("issue #1560: executions URL and app-root link resolution survive a gateway prefix", () => {
  assertEquals(executionsUrl("http://x/p/app/api/compute", { since: "7d" }, { by: "repo", key: "o/r", sort: "rss" }, "c1"), "http://x/p/app/api/compute/executions?since=7d&repo=o%2Fr&sort=rss&cursor=c1");
  assertEquals(appRootOf("http://x/console/app-view/W/app/api/compute"), "http://x/console/app-view/W");
});

test("issue #1560: drilled executions render identifiers, counters and a transcript link — expired/unknown stay explicit", () => {
  const drill = { by: "command", key: "npm", sort: "cpu" };
  const html = renderExecutions(execPage([execution(), execution({ historyItemKey: "H1", history: "expired", transcriptPath: null, cpuSeconds: null, measurementState: "absent" })], { page: { totalItems: 2, limit: 50, nextCursor: "c2" } }), drill, { since: "24h", appRoot: "http://x/root" });
  assert(html.includes('href="http://x/root/#/cockpit/P1/agent/A"'), "transcript link");
  assert(html.includes("A1/H9"), "history item identity");
  assert(html.includes("history expired"), "expired history has no link");
  assert(html.includes("—"), "unmeasured is unknown, not zero");
  assert(html.includes('data-exec-next="c2"'), "next page");
  assert(renderExecutions(undefined, drill, { since: "24h" }).includes("Loading executions"));
  assert(renderExecutions(execPage([], { since: "7d" }), drill, { since: "24h" }).includes("Loading executions"), "stale range is never shown as current");
  assert(renderExecutions({ error: "HTTP 401" }, drill, { since: "24h" }).includes("Could not load executions: HTTP 401"));
});

test("issue #1560: clicking a breakdown row loads its filtered executions", async () => {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const urls: string[] = [];
  const fetchFn = async (url: string) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => (url.includes("/executions") ? execPage([execution()]) : url.includes("breakdown") ? breakdown() : url.includes("/tests") ? { error: "n/a" } : summary()) };
  };
  const settle = () => new Promise((r) => setImmediate(r));
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  try {
    await settle();
    const btn = host.querySelector('[data-drill="npm"]');
    assert(btn, "breakdown row is drillable");
    btn?.dispatchEvent(new document.defaultView.Event("click", { bubbles: true }));
    await settle();
    await settle();
    assert(urls.includes("http://x/app/api/compute/executions?since=24h&command=npm&sort=cpu"), urls.join(" "));
    assert(host.querySelector('a[href="http://x/#/cockpit/P1/agent/A"]'), "transcript link rendered");
  } finally {
    stop();
  }
});

test("focus survives a redraw that replaces an executions control (#1560)", () => {
  const el = (dataset: Record<string, string>, tagName = "BUTTON") => ({ dataset, tagName });
  assertEquals(focusSelectorFor(el({ drill: 'a"b' })), ['[data-drill="a\\"b"]', '[data-part="executions"]']);
  assertEquals(focusSelectorFor(el({ execSort: "wall" })), ['[data-exec-sort="wall"]', '[data-part="executions"]']);
  assertEquals(focusSelectorFor(el({ execNext: "c2" })), ["[data-exec-next]", '[data-part="executions"]']);
  assertEquals(focusSelectorFor(el({ drillClose: "1" })), ["[data-drill-close]", "[data-drill]"]);
  // A transcript link keeps focus across a redraw by its stable execution identity, else the region.
  assertEquals(focusSelectorFor(el({ execTranscript: "ai-1/h-9" })), ['[data-exec-transcript="ai-1/h-9"]', '[data-part="executions"]']);
  assertEquals(focusSelectorFor(el({ part: "executions" }, "SECTION")), ['[data-part="executions"]']);
  assertEquals(focusSelectorFor(el({})), undefined);
  // The fallback target is focusable.
  assert(renderExecutions(undefined, { by: "agent", key: "x" }, { since: "24h" }).includes('data-part="executions" tabindex="-1"'));
});

async function mountPendingExecutions() {
  const { document } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  const execSignals: (AbortSignal | undefined)[] = [];
  const fetchFn = (url: string, init: { signal?: AbortSignal }) => {
    if (url.includes("/executions")) {
      execSignals.push(init?.signal);
      return new Promise(() => {});
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => (url.includes("breakdown") ? breakdown() : url.includes("/tests") ? { error: "n/a" } : summary()) });
  };
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 60_000, dataUrl: "http://x/app/api/compute" });
  await settle();
  const click = (attrs: string) => {
    const b = document.createElement("button");
    b.setAttribute(attrs.split("=")[0], attrs.split("=")[1] ?? "");
    host.appendChild(b);
    b.dispatchEvent(new document.defaultView.Event("click", { bubbles: true }));
  };
  click("data-drill=npm");
  await settle();
  return { execSignals, click, settle, stop };
}

for (const second of ["data-drill=npm", "data-exec-sort=rss", "data-exec-next=c2", "data-drill-close="]) {
  test(`issue #1560: ${second.split("=")[0]} aborts the pending executions read`, async () => {
    const { execSignals, click, settle, stop } = await mountPendingExecutions();
    try {
      assert(execSignals[0] && !execSignals[0].aborted, "executions read pending with a signal");
      click(second);
      await settle();
      assert(execSignals[0]?.aborted, "superseded executions read is aborted");
    } finally {
      stop();
    }
  });
}

test("issue #1560: dispose aborts a still-pending executions read", async () => {
  const { execSignals, stop } = await mountPendingExecutions();
  assert(execSignals[0] && !execSignals[0].aborted, "executions read pending");
  stop();
  assert(execSignals[0]?.aborted, "dispose aborts the still-pending executions read");
});

test("issue #1560: clicking a transcript link does not throw and keeps the drill open", async () => {
  const { execSignals, click, settle, stop } = await mountPendingExecutions();
  try {
    click("data-exec-transcript=ai-1/h-9");
    await settle();
    assertEquals(execSignals.length, 1);
    assert(execSignals[0] && !execSignals[0].aborted, "a transcript click leaves the executions read alone");
  } finally {
    stop();
  }
});
