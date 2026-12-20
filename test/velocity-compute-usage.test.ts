// Issue #1559: the Velocity tab's Compute Usage section renders the canonical getComputeSummary /
// getComputeBreakdown bodies (typed here against the generated API shapes, so a wire drift fails
// typecheck) — representative, empty, stale, partial and zero-coverage fixtures.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import type { ComputeBreakdown, ComputeCollection, ComputeMetrics, ComputeSummary } from "../nano-generated/api-io.d.ts";
import { computeUsageUrls, freshness, mountComputeUsage, perDeliveryTile, renderBreakdown, renderComputeUsage, sortGroups } from "../pages/velocity/compute-usage.js";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));
const JS = readFileSync(`${ROOT}pages/velocity/compute-usage.js`, "utf8");
const HTML = readFileSync(`${ROOT}pages/velocity/compute-usage.html`, "utf8");

const NOW = "2026-12-15T12:00:00.000Z";
const health = (o: Partial<ComputeCollection> = {}): ComputeCollection => ({
  neverRan: false,
  lastPassAt: NOW,
  lastCompleteAt: NOW,
  lagMs: 30_000,
  partial: false,
  budgetExhausted: false,
  truncated: false,
  lastError: null,
  runsPending: 0,
  runs: { total: 2, finalized: 2, partial: 0, errored: 0 },
  complete: true,
  ...o,
});
const metrics = (o: Partial<ComputeMetrics> = {}): ComputeMetrics => ({
  commands: 4,
  measured: 3,
  coverage: 0.75,
  cpuSeconds: 7200,
  wallSeconds: 9000,
  cpuSecondsPerCommand: 2400,
  wallSecondsPerCommand: 3000,
  maxRssBytes: 2 * 1024 ** 3,
  p95RssBytes: 512 * 1024 ** 2,
  byStatus: { PENDING: 0, COMMITTED: 4, DISCARDED: 0 },
  byMeasurementState: { measured: 3, absent: 1, unknown_version: 0, malformed: 0 },
  ...o,
});
const summary = (o: Partial<ComputeSummary> = {}): ComputeSummary => ({
  since: "24h",
  from: "2026-12-14T12:00:00.000Z",
  to: NOW,
  filters: {},
  totals: metrics(),
  series: [
    { t: "2026-12-15T10:00:00.000Z", commands: 3, measured: 3, cpuSeconds: 7200, wallSeconds: 9000, maxRssBytes: 2 * 1024 ** 3 },
    { t: "2026-12-15T11:00:00.000Z", commands: 1, measured: 0, cpuSeconds: null, wallSeconds: null, maxRssBytes: null },
  ],
  collection: health(),
  ...o,
});
const breakdown = (o: Partial<ComputeBreakdown> = {}): ComputeBreakdown => ({
  since: "24h",
  from: "2026-12-14T12:00:00.000Z",
  to: NOW,
  filters: {},
  by: "command",
  groups: [
    { key: "npm", ...metrics({ commands: 2, measured: 2, coverage: 1, cpuSeconds: 3600 }) },
    { key: "cargo", ...metrics({ commands: 1, measured: 1, coverage: 1, cpuSeconds: 3600 * 2 }) },
    { key: "unknown", ...metrics({ commands: 1, measured: 0, coverage: 0, cpuSeconds: null, p95RssBytes: null, maxRssBytes: null }) },
  ],
  collection: health(),
  ...o,
});

test("the Velocity tab adds Compute Usage after the GitHub quota App View", () => {
  const ids = PAGE.nodes.map((n: { id: string }) => n.id);
  assert(ids.indexOf("github-quota") < ids.indexOf("compute-usage"));
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "compute-usage");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/compute-usage.html");
  assert(HTML.includes('from "./compute-usage.js"'));
});

test("the section reuses the shared chart module and reads the canonical module-anchored doors", () => {
  assert(JS.includes('from "./chart.js"'));
  assert(!/<polyline/.test(JS));
  const m = JS.match(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/);
  assert(m);
  const base = new URL(m[1] ?? "", "http://localhost/console/app-view/Workforce/velocity/compute-usage.js").href;
  assertEquals(base, "http://localhost/console/app-view/Workforce/app/api/compute");
  const u = computeUsageUrls(base, { since: "7d", by: "repo" });
  assertEquals(u.summary, `${base}?since=7d`);
  assertEquals(u.breakdown, `${base}/breakdown?since=7d&by=repo`);
  assertEquals(u.deliveries, `${base}/deliveries?since=7d`);
});

test("representative: CPU hours, P95 per-command RSS, coverage, freshness, hourly expenditure", () => {
  const html = renderComputeUsage(summary(), breakdown(), { tableOpen: true });
  assert(html.includes("2.00 h"), "CPU hours from canonical cpuSeconds");
  assert(html.includes("P95 command RSS (per command, not host)") && html.includes("512.0 MiB"));
  assert(html.includes("Measurement coverage 75%: 3 of 4 command(s) measured (unmeasured: 1 absent)"));
  assert(html.includes("unknown, not zero"));
  assert(html.includes('class="muted freshness"') && html.includes("collection complete"));
  assert(html.includes("<svg") && html.includes("Hourly expenditure"));
  // The unmeasured hour is a gap / unknown, never a zero.
  assert(html.includes("<td>1</td><td>0</td><td>unknown</td>"));
  assert(!html.includes("CPU per merged PR"), "no denominator → no per-delivery figure");
});

test("breakdown rows carry the stable row-link hook and sort without recomputation", () => {
  const b = breakdown();
  const html = renderBreakdown(b);
  assert(html.includes('data-compute-row data-dimension="command" data-key="cargo"'));
  assert(html.indexOf('data-key="cargo"') < html.indexOf('data-key="npm"'), "CPU desc by default");
  assert(html.indexOf('data-key="npm"') < html.indexOf('data-key="unknown"'), "unknown CPU sorts last");
  assert(html.includes('aria-sort="descending"'));
  assertEquals(sortGroups(b.groups, { key: "key", dir: "asc" }).map((g: { key: string }) => g.key), ["cargo", "npm", "unknown"]);
  assertEquals(sortGroups(b.groups, { key: "cpuSeconds", dir: "asc" }).map((g: { key: string }) => g.key), ["npm", "cargo", "unknown"]);
  const linked = renderBreakdown(b, undefined, { rowHref: (d: string, k: string) => `./x?${d}=${encodeURIComponent(k)}` });
  assert(linked.includes('<a href="./x?command=npm">npm</a>'));
});

test("empty: explicit no-data, no chart", () => {
  const html = renderComputeUsage(summary({ totals: metrics({ commands: 0, measured: 0, coverage: null, cpuSeconds: 0, wallSeconds: 0, cpuSecondsPerCommand: null, wallSecondsPerCommand: null, maxRssBytes: null, p95RssBytes: null, byMeasurementState: {} }), series: [] }), breakdown({ groups: [] }));
  assert(html.includes("No compute usage recorded for this range yet."));
  assert(html.includes("No commands in this range."));
  assert(!html.includes("<svg"));
});

test("stale and never-ran collection is flagged apart from coverage", () => {
  assert(freshness(health({ lagMs: 3_600_000 })).stale);
  assert(freshness(health({ lastError: "history_read:timeout" })).text.includes("last error"));
  assert(freshness(health({ neverRan: true })).text.includes("has not run"));
  const html = renderComputeUsage(summary({ collection: health({ lagMs: 3_600_000, complete: false }) }), breakdown());
  assert(html.includes('class="err freshness"') && html.includes("Stale: "));
  assert(html.includes("Measurement coverage 75%"), "coverage still shown separately");
});

test("partial reads are called out as incomplete", () => {
  const html = renderComputeUsage(summary({ collection: health({ partial: true, truncated: true, runsPending: 3, complete: false }) }), breakdown());
  assert(html.includes("reads truncated") && html.includes("3 run(s) pending"));
});

test("zero coverage: CPU and RSS are unknown, never zero", () => {
  const t = metrics({ measured: 0, coverage: 0, cpuSeconds: null, wallSeconds: null, cpuSecondsPerCommand: null, maxRssBytes: null, p95RssBytes: null, byMeasurementState: { measured: 0, absent: 2, unknown_version: 1, malformed: 1 } });
  const html = renderComputeUsage(summary({ totals: t }), breakdown());
  assert(html.includes('<div class="tile-value">unknown</div><div class="tile-label">CPU hours (measured)</div>'));
  assert(html.includes("Nothing was measured"));
  assert(html.includes("2 absent, 1 unknown version, 1 malformed"));
  assert(!html.includes(">0 s<") && !html.includes("0.0 MiB"));
});

test("CPU per delivery is shown only with a delivery denominator", () => {
  const cohort = (completed: number, measured: number, cpuUsPer: number | null) => ({ perMergedPr: { completed, withExecutions: measured, measured, cpuUs: null, cpuUsPer, coverage: {} } });
  assertEquals(perDeliveryTile(null), "");
  assertEquals(perDeliveryTile(cohort(0, 0, null)), "");
  assertEquals(perDeliveryTile(cohort(4, 0, null)), "");
  const tile = perDeliveryTile(cohort(4, 3, 1_800_000_000));
  assert(tile.includes("0.50 h") && tile.includes("3 measured of 4 merged"));
  assert(renderComputeUsage(summary(), breakdown(), { deliveries: cohort(4, 3, 1_800_000_000) }).includes("CPU per merged PR"));
});

test("mount: polls the three doors, sorts on header click, shows an error on failure", async () => {
  const urls: string[] = [];
  let fail = false;
  const fetchFn = async (url: string) => {
    urls.push(url);
    if (fail) return { ok: false, status: 500, json: async () => ({}) };
    const body = url.includes("/breakdown") ? breakdown() : url.includes("/deliveries") ? {} : summary();
    return { ok: true, status: 200, json: async () => body };
  };
  const listeners: Record<string, (ev: unknown) => void> = {};
  const host = { innerHTML: "", clientWidth: 900, addEventListener: (k: string, f: (ev: unknown) => void) => { listeners[k] = f; }, removeEventListener() {}, querySelector: () => null, contains: () => false, ownerDocument: undefined };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 5, dataUrl: "http://localhost/app/api/compute" });
  try {
    await new Promise((r) => setTimeout(r, 3));
    assert(host.innerHTML.includes("compute-usage") && !host.innerHTML.includes('class="err"'));
    assert(urls.some((u) => u.includes("/breakdown?since=24h&by=command")) && urls.some((u) => u.includes("/deliveries")));
    const btn = { dataset: { sort: "key" } };
    listeners.click?.({ target: { closest: () => btn } });
    assert(host.innerHTML.includes('aria-sort="descending"><button type="button" data-sort="key"'));
    fail = true;
    await new Promise((r) => setTimeout(r, 20));
    assert(host.innerHTML.includes("Could not load compute usage"));
  } finally {
    stop();
  }
});

test("mount: restores focus to the Hourly expenditure summary, falling back to the range selector", async () => {
  let empty = false;
  const fetchFn = async (url: string) => {
    const s = summary();
    const body = url.includes("/breakdown") ? breakdown() : url.includes("/deliveries") ? {} : empty ? { ...s, series: [] } : s;
    return { ok: true, status: 200, json: async () => body };
  };
  const focused: string[] = [];
  const summaryEl = { tagName: "SUMMARY", dataset: {} };
  const doc = { activeElement: summaryEl as unknown };
  const host = {
    innerHTML: "",
    clientWidth: 900,
    addEventListener() {},
    removeEventListener() {},
    contains: (el: unknown) => el === summaryEl,
    ownerDocument: doc,
    querySelector: (sel: string) => {
      if (sel === ".velocity-table > summary") return host.innerHTML.includes("<summary>Hourly expenditure") ? { focus: () => focused.push("summary") } : null;
      if (sel === '[data-filter="range"]') return { focus: () => focused.push("range") };
      return null;
    },
  };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 5, dataUrl: "http://localhost/app/api/compute" });
  try {
    await new Promise((r) => setTimeout(r, 3));
    assert(focused.includes("summary"), `summary focus not restored: ${focused}`);
    empty = true;
    await new Promise((r) => setTimeout(r, 20));
    assert(focused.at(-1) === "range", `expected range fallback: ${focused}`);
  } finally {
    stop();
  }
});

test("render: the closed hourly disclosure carries no rows; open populates it", () => {
  const closed = renderComputeUsage(summary(), breakdown());
  assert(closed.includes("<summary>Hourly expenditure</summary></details>"), "closed disclosure must be empty");
  const open = renderComputeUsage(summary(), breakdown(), { tableOpen: true });
  assert(open.includes('<details class="velocity-table" open><summary>Hourly expenditure</summary><table>'));
});

test("mount: toggling the hourly disclosure open populates it, closing empties it", async () => {
  const fetchFn = async (url: string) => {
    const body = url.includes("/breakdown") ? breakdown() : url.includes("/deliveries") ? {} : summary();
    return { ok: true, status: 200, json: async () => body };
  };
  const listeners: Record<string, (ev: unknown) => void> = {};
  const host = { innerHTML: "", clientWidth: 900, addEventListener: (k: string, f: (ev: unknown) => void) => { listeners[k] = f; }, removeEventListener() {}, querySelector: () => null, contains: () => false, ownerDocument: undefined };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://localhost/app/api/compute" });
  try {
    await new Promise((r) => setTimeout(r, 3));
    assert(!host.innerHTML.includes("Measured CPU per hour"));
    listeners.toggle?.({ target: { open: true, classList: { contains: (c: string) => c === "velocity-table" } } });
    assert(host.innerHTML.includes("Measured CPU per hour"));
    listeners.toggle?.({ target: { open: false, classList: { contains: (c: string) => c === "velocity-table" } } });
    assert(!host.innerHTML.includes("Measured CPU per hour"));
  } finally {
    stop();
  }
});

test("mount: a redraw before the queued toggle event keeps the disclosure's live open state", async () => {
  const fetchFn = async (url: string) => {
    const body = url.includes("/breakdown") ? breakdown() : url.includes("/deliveries") ? {} : summary();
    return { ok: true, status: 200, json: async () => body };
  };
  const listeners: Record<string, (ev: unknown) => void> = {};
  const details = { open: false };
  const host = { innerHTML: "", clientWidth: 900, addEventListener: (k: string, f: (ev: unknown) => void) => { listeners[k] = f; }, removeEventListener() {}, querySelector: (q: string) => (q === "details.velocity-table" ? details : null), contains: () => false, ownerDocument: undefined };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 1000, dataUrl: "http://localhost/app/api/compute" });
  try {
    await new Promise((r) => setTimeout(r, 3));
    // The user opens it; the browser flips `open` but the toggle event is still queued.
    details.open = true;
    listeners.click?.({ target: { closest: () => ({ dataset: { sort: "cpuSeconds" } }) } });
    assert(host.innerHTML.includes('<details class="velocity-table" open>'));
    assert(host.innerHTML.includes("Measured CPU per hour"));
    // And the reverse: closed live, redraw before the event must not reopen it.
    details.open = false;
    listeners.click?.({ target: { closest: () => ({ dataset: { sort: "cpuSeconds" } }) } });
    assert(!host.innerHTML.includes("Measured CPU per hour"));
  } finally {
    stop();
  }
});

test("mount: restores focus to a breakdown drill-down link, falling back to the range selector", async () => {
  let gone = false;
  const fetchFn = async (url: string) => {
    const b = breakdown();
    const body = url.includes("/breakdown") ? (gone ? { ...b, groups: [] } : b) : url.includes("/deliveries") ? {} : summary();
    return { ok: true, status: 200, json: async () => body };
  };
  const focused: string[] = [];
  const key = breakdown().groups[0]?.key ?? "";
  const row = { dataset: { dimension: "command", key } };
  const link = { tagName: "A", dataset: {}, closest: () => row };
  const host = {
    innerHTML: "",
    clientWidth: 900,
    addEventListener() {},
    removeEventListener() {},
    contains: (el: unknown) => el === link,
    ownerDocument: { activeElement: link as unknown },
    querySelectorAll: (sel: string) =>
      sel === "[data-compute-row]" && host.innerHTML.includes(`data-key="${key}"`) ? [{ dataset: { dimension: "command", key }, querySelector: () => ({ focus: () => focused.push("link") }) }] : [],
    querySelector: (sel: string) => (sel === '[data-filter="range"]' ? { focus: () => focused.push("range") } : null),
  };
  const stop = mountComputeUsage(host, { fetch: fetchFn, pollMs: 5, dataUrl: "http://localhost/app/api/compute", rowHref: (d: string, k: string) => `/x/${d}/${k}` });
  try {
    await new Promise((r) => setTimeout(r, 3));
    assert(focused.includes("link"), `link focus not restored: ${focused}`);
    gone = true;
    await new Promise((r) => setTimeout(r, 20));
    assert(focused.at(-1) === "range", `expected range fallback: ${focused}`);
  } finally {
    stop();
  }
});
