// Issue #1262: the Velocity tab carries the capacity section next to the merged-per-day chart, drawn
// by the SAME shared line-chart module, reading the canonical `getCapacitySummary` endpoint.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { parseHTML } from "linkedom";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import { assert, assertEquals } from "#test-assert";
import { capacitySummary, recordCapacitySamples } from "../app/capacity.ts";
import { capacityChartRows, capacityChartTable, capacityUrl, mountCapacity, renderCapacity } from "../pages/velocity/capacity.js";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));
const NAV = JSON.parse(readFileSync(`${ROOT}pages/_nav.json`, "utf8"));
const CAPACITY_JS = readFileSync(`${ROOT}pages/velocity/capacity.js`, "utf8");
const MOUNT_JS = readFileSync(`${ROOT}pages/velocity/mount.js`, "utf8");

function seededSummary() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(`${ROOT}db/migrations/173_capacity_samples.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}db/migrations/177_capacity_hourly_fleet_max_queued.sql`, "utf8"));
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as string[])) as never,
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as string[])) as never,
    close: () => raw.close(),
  } as SqliteDb;
  const t0 = Date.parse("2026-12-15T10:00:00.000Z");
  const st = (q: number, idle: number) => ({
    types: [{ jobType: "senior:feature", queued: q, oldestQueuedAgeS: 0, running: 1, capableSlots: 2, idleSlots: idle }],
    hosts: [{ host: "mac", slots: 2, idleSlots: idle }],
  });
  recordCapacitySamples(db, st(3, 1), new Date(t0).toISOString());
  recordCapacitySamples(db, st(0, 2), new Date(t0 + 90 * 60_000).toISOString());
  return capacitySummary(db, { since: "24h", nowMs: t0 + 3 * 3_600_000 });
}

test("the Velocity tab keeps the velocity chart and adds the capacity App View after it", () => {
  const ids = PAGE.nodes.map((n: { id: string }) => n.id);
  assert(ids.indexOf("merges-per-day") < ids.indexOf("capacity"));
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "capacity");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/capacity.html");
});

test("no new page or nav entry for capacity", () => {
  const labels = JSON.stringify(NAV).toLowerCase();
  assert(!labels.includes("capacity"), "the nav has no Capacity entry");
  const nav = PAGE.nodes.find((n: { type: string }) => n.type === "nav");
  assert(!JSON.stringify(nav).toLowerCase().includes("capacity"));
  assert(!readFileSync(`${ROOT}pages/velocity/capacity.html`, "utf8").includes("<nav"));
});

test("both charts share the one line-chart module", () => {
  assert(CAPACITY_JS.includes('from "./chart.js"'));
  assert(MOUNT_JS.includes('from "./chart.js"'));
  assert(!/<polyline/.test(CAPACITY_JS) && !/<polyline/.test(MOUNT_JS), "no second polyline renderer");
});

test("data door is module-anchored onto <appMount>/app/api/capacity", () => {
  const m = CAPACITY_JS.match(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/);
  assert(m);
  assertEquals(new URL(m![1], "http://studio:8080/console/app-view/Workforce/velocity/capacity.js").href, "http://studio:8080/console/app-view/Workforce/app/api/capacity");
  assertEquals(capacityUrl("http://x/app/api/capacity", { since: "7d", jobType: "senior:feature", host: "" }), "http://x/app/api/capacity?since=7d&jobType=senior%3Afeature");
});

test("renderCapacity draws tiles and every chart from seeded data", () => {
  const html = renderCapacity(seededSummary());
  for (const label of ["idle while queued", "utilisation", "time with queued work", "p90 queue wait", "deepest queue", "time with any slot idle"]) {
    assert(html.includes(label), `tile ${label}`);
  }
  for (const title of ["Queue depth", "Oldest waiting job", "Idle vs busy slots", "Utilisation %", "Idle while queued", "Queue wait"]) {
    assert(html.includes(`<h3>${title}`), `chart ${title}`);
  }
  assert(html.includes('class="line highlight"'), "idle-while-queued is highlighted");
  assert(html.includes('<option value="senior:feature">senior:feature</option>'), "job-type filter");
  assert(html.includes('<option value="mac">mac</option>'), "host filter");
  assert(html.includes('<option value="90d">90d</option>'), "range selector");
  assert(html.includes(">3</div><div class=\"tile-label\">deepest queue"), "deepest queue tile");
});

test("#1343 renderCapacity states coverage shorter than the range, and flags an approximate deepest queue", () => {
  const short = renderCapacity({ since: "24h", jobTypes: [], hosts: [], tiles: { deepestQueue: 5, deepestQueueApprox: true, coveredMinutes: 32, coveredFrom: "2026-12-16T21:19:00.000Z" }, series: [] });
  assert(short.includes("based on 32 min of samples"), "coverage note");
  assert(short.includes("since 2026-12-16 21:19 UTC"), "coverage start");
  assert(short.includes("deepest queue (approx.)"), "approx label");
  const full = renderCapacity({ since: "24h", jobTypes: [], hosts: [], tiles: { deepestQueue: 0, coveredMinutes: 1440 }, series: [] });
  assert(!full.includes("of samples"), "no note at full coverage");
});

test("renderCapacity with no samples says so", () => {
  const html = renderCapacity({ since: "24h", jobTypes: [], hosts: [], tiles: { deepestQueue: 0 }, series: [] });
  assert(html.includes("No capacity samples"));
});

test("mountCapacity refetches on a filter change and stops after cleanup", async () => {
  const urls: string[] = [];
  const fakeFetch = async (u: string) => {
    urls.push(u);
    return { ok: true, json: async () => ({ since: "24h", jobTypes: [], hosts: [], tiles: { deepestQueue: 0 }, series: [] }) };
  };
  let onChange: ((ev: unknown) => void) | undefined;
  const host = { innerHTML: "", addEventListener: (type: string, fn: (ev: unknown) => void) => { if (type === "change") onChange = fn; } };
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 60_000, dataUrl: "http://x/app/api/capacity" });
  await new Promise((r) => setTimeout(r, 10));
  onChange!({ target: { dataset: { filter: "range" }, value: "30d" } });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(urls, ["http://x/app/api/capacity?since=24h", "http://x/app/api/capacity?since=30d"]);
  assert(host.innerHTML.includes("No capacity samples"));
  stop();
});

test("an isolated value keeps a marker even when point markers are disabled", async () => {
  const { renderLineChartSvg } = await import("../pages/velocity/chart.js");
  const svg = renderLineChartSvg(["a", "b", "c", "d"], [{ name: "w", values: [null, 5, null, null] }], { points: false });
  assertEquals((svg.match(/<circle/g) ?? []).length, 1);
  const run = renderLineChartSvg(["a", "b", "c"], [{ name: "w", values: [1, 2, 3] }], { points: false });
  assert(!run.includes("<circle"));
});

test("mountCapacity restores focus to the filter the user was on after a re-render", async () => {
  let focusedFilter: string | undefined;
  const fakeFetch = async () => ({ ok: true, json: async () => ({ since: "24h", jobTypes: [], hosts: [], tiles: { deepestQueue: 0 }, series: [] }) });
  const active = { dataset: { filter: "range" } };
  const host = {
    innerHTML: "",
    ownerDocument: { activeElement: active },
    contains: (el: unknown) => el === active,
    querySelector: (sel: string) => ({ focus: () => { focusedFilter = sel; } }),
    addEventListener: () => {},
  };
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 60_000, dataUrl: "http://x/app/api/capacity" });
  try {
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(focusedFilter, '[data-filter="range"]');
  } finally {
    stop();
  }
});

test("each capacity chart carries a distinctly named, lazily filled data-table disclosure (issue #1327)", () => {
  const html = renderCapacity(seededSummary());
  const charts = html.match(/class="capacity-chart"/g) ?? [];
  const summaries = [...html.matchAll(/<details class="velocity-table" data-chart="[^"]+"><summary>(Data table: [^<]+)<\/summary><\/details>/g)].map((m) => m[1]);
  assert(charts.length > 0);
  assertEquals(summaries.length, charts.length);
  assertEquals(new Set(summaries).size, summaries.length);
  assert(!html.includes("<table"), "collapsed disclosures carry no table rows");
  const open = renderCapacity(seededSummary(), { openTables: new Set(["queue-depth"]) });
  assert(open.includes('<details class="velocity-table" data-chart="queue-depth" open><summary>Data table: Queue depth</summary><table><caption>Queue depth</caption>'));
  assert(open.includes('<th scope="col">avg queued</th>'));
  // The values sit under the right columns: the 11:00 UTC bucket averages 1.5 queued, peaking at 3.
  assert(open.includes('<tr data-t="2026-12-15T11:00:00.000Z"><th scope="row">2026-12-15T11:00:00.000Z</th><td>1.5</td><td>3</td></tr>'));
  assertEquals((open.match(/<table/g) ?? []).length, 1);
  assertEquals(capacityChartTable(seededSummary(), "queue-depth").startsWith("<table><caption>Queue depth</caption>"), true);
});

// Polls run on mocked timers: each one is advanced explicitly and its fetch settled before the next,
// so the poll count never depends on how fast the event loop happens to run.
const settle = () => new Promise((r) => setImmediate(r));
async function pollOnce(pollMs: number) {
  mock.timers.tick(pollMs);
  await settle();
}

function domHost() {
  const { document, Event } = parseHTML("<!doctype html><html><body><div id='h'></div></body></html>");
  const host = document.getElementById("h");
  if (!host) throw new Error("no host");
  // Count whole-section rebuilds: writes to the HOST's innerHTML (part patches write to descendants).
  let proto = Object.getPrototypeOf(host);
  let desc: PropertyDescriptor | undefined;
  while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, "innerHTML"))) proto = Object.getPrototypeOf(proto);
  const counter = { writes: 0 };
  Object.defineProperty(host, "innerHTML", {
    get() { return desc?.get?.call(this); },
    set(v) { counter.writes++; desc?.set?.call(this, v); },
  });
  // linkedom delivers a non-bubbling event to no ancestor, even in the capture phase; let it bubble.
  const toggle = (el: { dispatchEvent(e: unknown): unknown } | null) => el?.dispatchEvent(new Event("toggle", { bubbles: true }));
  return { host, counter, toggle, Event };
}

test("mountCapacity patches parts in place: an open table keeps its element, focus and unchanged rows (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = seededSummary();
  let next = summary;
  const fakeFetch = async () => ({ ok: true, json: async () => next });
  const { host, counter, toggle } = domHost();
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    assertEquals(counter.writes, 1);
    const details = host.querySelector('details[data-chart="utilisation"]');
    // linkedom has no `HTMLDetailsElement.open`; mirror what the browser does on a click.
    details?.setAttribute("open", "");
    Object.assign(details ?? {}, { open: true });
    toggle(details);
    const table = host.querySelector('details[data-chart="utilisation"] table');
    assert(table, "opening fills the table");
    const rows = [...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')];
    const selects = [...host.querySelectorAll("select[data-filter]")];
    assertEquals(selects.length, 3);
    // Tile-only change: the open table (and every row) is the same element afterwards.
    next = { ...summary, tiles: { ...summary.tiles, deepestQueue: 99 } };
    await pollOnce(1000);
    assertEquals(counter.writes, 1, "no full rebuild");
    assert(host.innerHTML.includes("99"), "tile updated");
    assert(host.querySelector('details[data-chart="utilisation"] table') === table, "table not replaced by a tile-only change");
    // A metrics-only refresh keeps the filter controls mounted (an open select menu stays open).
    assert([...host.querySelectorAll("select[data-filter]")].every((el, i) => el === selects[i]), "filter selects not replaced");
    assert([...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')].every((r, i) => r === rows[i]), "rows untouched");
    // A value change too small to matter on the chart still reaches its row, and only that row.
    const series = summary.series.map((p: { utilisationPct: number | null }, i: number) => (i === 0 ? { ...p, utilisationPct: (p.utilisationPct ?? 0) + 0.01 } : p));
    next = { ...summary, tiles: { ...summary.tiles, deepestQueue: 99 }, series };
    await pollOnce(1000);
    const after = [...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')];
    assertEquals(after[0].outerHTML, capacityChartRows(next, "utilisation")[0]);
    assert(after.slice(1).every((r, i) => r === rows[i + 1]), "unchanged rows keep their elements");
    assert(host.querySelector('details[data-chart="utilisation"] table') === table);
    assertEquals(counter.writes, 1);
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("mountCapacity: a resize redraws the charts at the new width, keeping the open table; cleanup disconnects (#1340, #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const observers: Array<() => void> = [];
  let disconnected = 0;
  const prevRO = globalThis.ResizeObserver;
  // biome-ignore lint/suspicious/noExplicitAny: minimal test double
  (globalThis as any).ResizeObserver = class {
    cb: () => void;
    constructor(cb: () => void) { this.cb = cb; observers.push(() => this.cb()); }
    observe() {}
    disconnect() { disconnected++; }
  };
  const summary = seededSummary();
  const { host, counter, toggle } = domHost();
  let w = 900;
  Object.defineProperty(host, "clientWidth", { get: () => w });
  const stop = mountCapacity(host, { fetch: async () => ({ ok: true, json: async () => summary }), pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    assert(host.innerHTML.includes('viewBox="0 0 900 220"'));
    const details = host.querySelector('details[data-chart="utilisation"]');
    details?.setAttribute("open", "");
    Object.assign(details ?? {}, { open: true });
    toggle(details);
    const table = host.querySelector('details[data-chart="utilisation"] table');
    assert(table, "opening fills the table");
    w = 1500;
    for (const o of observers) o();
    assert(host.innerHTML.includes('viewBox="0 0 1500 220"'), "charts redrawn at the new width");
    assert(host.querySelector('details[data-chart="utilisation"] table') === table, "open table kept across a resize");
    assertEquals(counter.writes, 1, "resize patches in place");
  } finally {
    stop();
    globalThis.ResizeObserver = prevRO;
    mock.timers.reset();
  }
  assertEquals(disconnected, 1, "cleanup disconnects the observer");
});

test("mountCapacity matches rows by timestamp on a window rollover: unchanged hours keep their nodes (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = seededSummary();
  let next = summary;
  const fakeFetch = async () => ({ ok: true, json: async () => next });
  const { host, counter, toggle } = domHost();
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    const details = host.querySelector('details[data-chart="slots"]');
    details?.setAttribute("open", "");
    Object.assign(details ?? {}, { open: true });
    toggle(details);
    const sel = 'details[data-chart="slots"] tbody tr';
    const rows = [...host.querySelectorAll(sel)];
    assert(rows.length >= 2, "seeded summary has at least two hours");
    // The window rolls forward one hour: the oldest drops off, a new hour lands at the end.
    const last = summary.series[summary.series.length - 1];
    const newT = new Date(Date.parse(last.t) + 3600_000).toISOString();
    next = { ...summary, series: [...summary.series.slice(1), { ...last, t: newT }] };
    await pollOnce(1000);
    const after = [...host.querySelectorAll(sel)];
    assertEquals(after.map((r) => r.outerHTML), capacityChartRows(next, "slots"));
    assert(after.slice(0, -1).every((r, i) => r === rows[i + 1]), "shifted but unchanged hours keep their DOM nodes");
    assert(!after.includes(rows[0]), "the expired hour is removed");
    assertEquals(counter.writes, 1, "no full rebuild");
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("mountCapacity keeps an open data table open and its summary focused across a rebuild (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let n = 0;
  const summary = seededSummary();
  const fakeFetch = async () => ({ ok: true, json: async () => ({ ...summary, tiles: { ...summary.tiles, deepestQueue: ++n } }) });
  const listeners: Record<string, (ev: unknown) => void> = {};
  let focusedSel: string | undefined;
  const summaryEl = { tagName: "SUMMARY", parentElement: { dataset: { chart: "slots" } } };
  const details = { open: true, dataset: { chart: "slots" }, inserted: "", querySelector: () => null, insertAdjacentHTML(_: string, h: string) { this.inserted = h; } };
  // No querySelector for parts: this host can only be rebuilt whole.
  const host = {
    innerHTML: "",
    ownerDocument: { activeElement: null as unknown },
    contains: (el: unknown) => el === summaryEl,
    querySelector: undefined as unknown,
    addEventListener: (type: string, fn: (ev: unknown) => void) => { listeners[type] = fn; },
  };
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 5, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    listeners.toggle({ target: details });
    assert(details.inserted.startsWith("<table><caption>Idle vs busy slots</caption>"));
    host.ownerDocument.activeElement = summaryEl;
    host.querySelector = (sel: string) => (sel.startsWith("details") || sel.startsWith("[data-filter") ? { focus: () => { focusedSel = sel; } } : null);
    await pollOnce(5);
    assertEquals(n, 2);
    assert(host.innerHTML.includes('data-chart="slots" open><summary>Data table: Idle vs busy slots</summary><table>'));
    assertEquals(focusedSel, 'details[data-chart="slots"] > summary');
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("mountCapacity: a poll landing before `toggle` keeps the live open state; toggles never rebuild; cleanup unregisters (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let n = 0;
  const summary = seededSummary();
  const fakeFetch = async () => ({ ok: true, json: async () => ({ ...summary, tiles: { ...summary.tiles, deepestQueue: ++n } }) });
  const listeners: Record<string, ((ev: unknown) => void) | undefined> = {};
  let writes = 0;
  let html = "";
  // The browser already flipped `open` on this mounted disclosure, but its `toggle` is not delivered yet.
  const live = { open: true, dataset: { chart: "slots" } };
  const host = {
    get innerHTML() { return html; },
    set innerHTML(v: string) { html = v; writes++; },
    querySelectorAll: (sel: string) => (sel === "details[data-chart]" ? [live] : []),
    // Register `toggle` only in the capture phase: it does not bubble in a real browser.
    addEventListener: (type: string, fn: (ev: unknown) => void, capture?: boolean) => { if (type !== "toggle" || capture === true) listeners[type] = fn; },
    removeEventListener: (type: string, fn: (ev: unknown) => void, capture?: boolean) => {
      if (listeners[type] === fn && (type !== "toggle" || capture === true)) listeners[type] = undefined;
    },
  };
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 5, dataUrl: "http://x/app/api/capacity" });
  let stopped = false;
  try {
    await settle();
    assert(html.includes('data-chart="slots" open><summary>'), "the live open state survived the re-render");
    const before = writes;
    const d = { open: true, dataset: { chart: "queue-depth" }, querySelector: () => ({}), insertAdjacentHTML() {} };
    assert(listeners.toggle, "toggle listener registered with the capture flag");
    listeners.toggle?.({ target: d });
    listeners.toggle?.({ target: { ...d, open: false, querySelector: () => null } });
    assertEquals(writes, before, "a toggle never rebuilds the whole section");
    stop();
    stopped = true;
    assertEquals(listeners.toggle, undefined, "toggle listener unregistered with its capture flag");
    assertEquals(listeners.change, undefined, "change listener unregistered");
  } finally {
    if (!stopped) stop();
    mock.timers.reset();
  }
});

test("mountCapacity: a poll that changes only undisplayed fields does not rebuild the section (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = seededSummary();
  let n = 0;
  const fakeFetch = async () => ({ ok: true, json: async () => ({ ...summary, until: `2026-12-15T12:00:${String(++n).padStart(2, "0")}.000Z`, unused: n }) });
  let writes = 0;
  const host = {
    set innerHTML(_v: string) { writes++; },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 2, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    await pollOnce(2);
    await pollOnce(2);
    assertEquals(n, 3, "polled exactly three times");
    assertEquals(writes, 1, "only the first poll writes the DOM");
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("latest-sample lookup is an indexed key walk with no full scan (issue #1327)", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(`${ROOT}db/migrations/173_capacity_samples.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}db/migrations/219_capacity_latest_sample_index.sql`, "utf8"));
  const selects: string[] = [];
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as string[])) as never,
    all: (sql: string, p: unknown[] = []) => {
      selects.push(sql);
      return raw.prepare(sql).all(...(p as string[])) as never;
    },
    close: () => raw.close(),
  } as SqliteDb;
  const st = (q: number) => ({
    types: [
      { jobType: "a", queued: q, oldestQueuedAgeS: 0, running: 0, capableSlots: 1, idleSlots: 1 },
      { jobType: "b", queued: 0, oldestQueuedAgeS: 0, running: 1, capableSlots: 1, idleSlots: 0 },
    ],
    hosts: [{ host: "h1", slots: 1, idleSlots: q }, { host: "h2", slots: 2, idleSlots: 0 }],
  });
  recordCapacitySamples(db, st(1), "2026-12-15T10:00:00.000Z");
  recordCapacitySamples(db, st(0), "2026-12-15T10:05:00.000Z");
  // Behaviour: the walk returns exactly the latest row per key (an unchanged state writes nothing).
  assertEquals(recordCapacitySamples(db, st(0), "2026-12-15T10:10:00.000Z"), 0);
  assertEquals(selects.length, 6);
  // Exact plan shape: every sample-table access is a seek on a latest-sample index — the next-key
  // step (key>?) AND the per-key latest step (key=?) — with no sample-table scan and no temp sort.
  // (The pre-#1327 correlated query plans as `SCAN s`; the walk without those indexes needs a TEMP B-TREE.)
  const index: Record<string, [string, string]> = {
    capacity_samples: ["ix_capacity_samples_type_id", "job_type"],
    capacity_host_samples: ["ix_capacity_host_samples_host_id", "host"],
  };
  for (const sql of selects) {
    const table = /FROM (capacity_\w+)/.exec(sql)?.[1] ?? "";
    const [ix, key] = index[table] ?? ["?", "?"];
    const plan = (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail);
    const why = `${sql}:\n${plan.join("\n")}`;
    assert(!plan.some((d) => /^SCAN /.test(d) && !/^SCAN (k|CONSTANT ROW)$/.test(d)), `table scan in plan of ${why}`);
    assert(!plan.some((d) => /TEMP B-TREE/.test(d)), `temporary sort in plan of ${why}`);
    for (const op of [">", "="]) {
      assert(plan.includes(`SEARCH ${table} USING COVERING INDEX ${ix} (${key}${op}?)`), `no ${key}${op}? seek on ${ix} in plan of ${why}`);
    }
  }
});

// 49 consecutive hourly points: past the 48-point marker cutoff, so the SVG carries no per-point
// tooltip and a small value change moves the table without changing the chart markup.
function hourlySummary(n = 49) {
  const base = seededSummary();
  const p0 = base.series[0];
  const t0 = Date.parse("2026-12-10T00:00:00.000Z");
  const series = Array.from({ length: n }, (_, i) => ({ ...p0, t: new Date(t0 + i * 3_600_000).toISOString(), utilisationPct: 50 }));
  return { ...base, series };
}

function openTable(host: ReturnType<typeof domHost>["host"], toggle: ReturnType<typeof domHost>["toggle"], id: string) {
  const details = host.querySelector(`details[data-chart="${id}"]`);
  details?.setAttribute("open", "");
  Object.assign(details ?? {}, { open: true });
  toggle(details);
}

test("mountCapacity: a table-only value change updates the row while the SVG stays unchanged (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = hourlySummary();
  let next = summary;
  const { host, counter, toggle } = domHost();
  const stop = mountCapacity(host, { fetch: async () => ({ ok: true, json: async () => next }), pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    openTable(host, toggle, "utilisation");
    const svgBefore = host.querySelector('[data-svg="utilisation"]')?.innerHTML;
    const rows = [...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')];
    assertEquals(rows.length, 49);
    next = { ...summary, series: summary.series.map((p: { utilisationPct: number }, i: number) => (i === 0 ? { ...p, utilisationPct: 50.01 } : p)) };
    await pollOnce(1000);
    assertEquals(host.querySelector('[data-svg="utilisation"]')?.innerHTML, svgBefore, "SVG unchanged");
    const after = [...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')];
    assertEquals(after[0].outerHTML, capacityChartRows(next, "utilisation")[0]);
    assert(after[0] !== rows[0], "changed row replaced");
    assert(after.slice(1).every((r, i) => r === rows[i + 1]), "other rows kept");
    assertEquals(counter.writes, 1);
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("mountCapacity: an unchanged poll and a resize-only redraw rebuild no table rows (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const observers: Array<() => void> = [];
  const prevRO = globalThis.ResizeObserver;
  // biome-ignore lint/suspicious/noExplicitAny: minimal test double
  (globalThis as any).ResizeObserver = class {
    cb: () => void;
    constructor(cb: () => void) { this.cb = cb; observers.push(() => this.cb()); }
    observe() {}
    disconnect() {}
  };
  const summary = hourlySummary();
  const { host, toggle } = domHost();
  let w = 900;
  Object.defineProperty(host, "clientWidth", { get: () => w });
  // A fresh, equal body every poll: identity differs, displayed values do not.
  const stop = mountCapacity(host, { fetch: async () => ({ ok: true, json: async () => structuredClone(summary) }), pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    openTable(host, toggle, "utilisation");
    const tbody = host.querySelector('details[data-chart="utilisation"] tbody');
    let inserts = 0;
    const orig = tbody?.insertAdjacentHTML;
    Object.assign(tbody ?? {}, { insertAdjacentHTML(...a: [InsertPosition, string]) { inserts++; return orig?.apply(this, a); } });
    const rows = [...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')];
    await pollOnce(1000);
    w = 1400;
    for (const o of observers) o();
    assert(host.innerHTML.includes('viewBox="0 0 1400 220"'));
    assertEquals(inserts, 0, "no row HTML inserted");
    assert([...host.querySelectorAll('details[data-chart="utilisation"] tbody tr')].every((r, i) => r === rows[i]));
  } finally {
    stop();
    globalThis.ResizeObserver = prevRO;
    mock.timers.reset();
  }
});

test("mountCapacity: a transient refresh failure keeps the last view mounted, flags it stale, and clears on success (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = seededSummary();
  let fail = false;
  const fakeFetch = async () => (fail ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => summary });
  const { host, counter, toggle } = domHost();
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    assertEquals(host.querySelector('[data-part="stale"]')?.textContent, "", "empty live region mounted with the view");
    openTable(host, toggle, "utilisation");
    const table = host.querySelector('details[data-chart="utilisation"] table');
    fail = true;
    await pollOnce(1000);
    await pollOnce(1000);
    assertEquals(counter.writes, 1, "view not replaced");
    assert(host.querySelector('details[data-chart="utilisation"] table') === table, "open table kept");
    assertEquals(host.querySelectorAll('[data-part="stale"]').length, 1, "one stale notice");
    assert(host.querySelector('[data-part="stale"]')?.textContent?.includes("HTTP 503"));
    assertEquals(host.querySelector('[data-part="stale"]')?.getAttribute("role"), "status");
    assert(host.querySelector('[data-part="stale"]')?.textContent?.includes("range 24h, job type all, host all"), "names the shown filters");
    fail = false;
    await pollOnce(1000);
    assertEquals(host.querySelector('[data-part="stale"]')?.textContent, "", "notice cleared, region kept mounted");
    assertEquals(counter.writes, 1);
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("mountCapacity: a response that fails to draw after a filter change keeps the last rendered response and filters (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = seededSummary();
  const bad = { ...summary, series: [{ ...summary.series[0], t: null }, ...summary.series.slice(1)] };
  let broken = false;
  const fakeFetch = async () => ({ ok: true, json: async () => (broken ? bad : summary) });
  const { host, toggle, Event } = domHost();
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    broken = true;
    const range = host.querySelector('[data-filter="range"]');
    for (const o of range?.querySelectorAll("option") ?? []) o.toggleAttribute("selected", o.getAttribute("value") === "7d");
    range?.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const stale = host.querySelector('[data-part="stale"]')?.textContent ?? "";
    assert(stale.includes("range 24h"), `stale notice names the rendered filters: ${stale}`);
    openTable(host, toggle, "utilisation");
    const rows = host.querySelectorAll('details[data-chart="utilisation"] tbody tr').length;
    assertEquals(rows, summary.series.length, "opened table uses the last rendered response");
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("mountCapacity: a 200 with a non-summary body (null, no series) keeps the last good response (issue #1327)", async () => {
  for (const badBody of [null, {}, { series: "x" }]) {
    mock.timers.enable({ apis: ["setTimeout"] });
    const summary = seededSummary();
    let broken = false;
    const fakeFetch = async () => ({ ok: true, json: async () => (broken ? badBody : summary) });
    const { host, toggle } = domHost();
    const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
    try {
      await settle();
      broken = true;
      mock.timers.tick(1000);
      await settle();
      const stale = host.querySelector('[data-part="stale"]')?.textContent ?? "";
      assert(stale.length > 0, `stale notice shown for ${JSON.stringify(badBody)}`);
      openTable(host, toggle, "utilisation");
      const rows = host.querySelectorAll('details[data-chart="utilisation"] tbody tr').length;
      assertEquals(rows, summary.series.length, "opened table uses the last good response");
    } finally {
      stop();
      mock.timers.reset();
    }
  }
});

test("mountCapacity: a refresh that settles after cleanup never touches the host, success or failure (issue #1327)", async () => {
  for (const outcome of ["ok", "fail"] as const) {
    mock.timers.enable({ apis: ["setTimeout"] });
    const summary = seededSummary();
    let calls = 0;
    let release: (v: unknown) => void = () => {};
    const fakeFetch = async () => {
      if (++calls === 1) return { ok: true, json: async () => summary };
      await new Promise((r) => { release = r; });
      return outcome === "ok" ? { ok: true, json: async () => ({ ...summary, tiles: { ...summary.tiles, deepestQueue: 99 } }) } : { ok: false, status: 503, json: async () => ({}) };
    };
    const { host, counter } = domHost();
    const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
    try {
      await settle();
      const stale = host.querySelector('[data-part="stale"]');
      if (stale) stale.textContent = "marker"; // a remount's own notice must survive the late result
      const head = host.querySelector('[data-part="head"]')?.innerHTML;
      mock.timers.tick(1000); // second refresh now in flight
      await settle();
      stop();
      release(undefined);
      await settle();
      assertEquals(calls, 2);
      assertEquals(counter.writes, 1, `${outcome}: no rebuild after cleanup`);
      assertEquals(host.querySelector('[data-part="stale"]')?.textContent, "marker", `${outcome}: stale notice untouched`);
      assertEquals(host.querySelector('[data-part="head"]')?.innerHTML, head, `${outcome}: head untouched`);
    } finally {
      stop();
      mock.timers.reset();
    }
  }
});

test("mountCapacity: focus on a chart summary that a refresh removes falls back to the range selector (issue #1327)", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const summary = seededSummary();
  let empty = false;
  const fakeFetch = async () => ({ ok: true, json: async () => (empty ? { ...summary, series: [] } : summary) });
  const { host } = domHost();
  const stop = mountCapacity(host, { fetch: fakeFetch, pollMs: 1000, dataUrl: "http://x/app/api/capacity" });
  try {
    await settle();
    const s = host.querySelector('details[data-chart="queue-depth"] > summary') as unknown as { focus(): void } | null;
    assert(s, "chart summary rendered");
    let focused: string | undefined;
    const origQs = host.querySelector.bind(host);
    // Track which element receives focus (linkedom does not implement focus()).
    host.querySelector = ((sel: string) => {
      const el = origQs(sel);
      if (el) (el as unknown as { focus(): void }).focus = () => { focused = sel; };
      return el;
    }) as typeof host.querySelector;
    Object.defineProperty(host.ownerDocument, "activeElement", { configurable: true, get: () => s });
    empty = true;
    await pollOnce(1000);
    assert(!origQs('details[data-chart="queue-depth"]'), "the empty refresh removed the chart");
    assertEquals(focused, '[data-filter="range"]');
  } finally {
    stop();
    mock.timers.reset();
  }
});

test("capacity charts keep missing hours as gaps on a continuous axis; data tables list only real hours (#1377)", () => {
  const base = hourlySummary(3);
  const t0 = Date.parse("2026-12-10T00:00:00.000Z");
  // Hours 0, 1, then a 3-hour sampling gap, then hour 5.
  const series = [0, 1, 5].map((i, k) => ({ ...base.series[k], t: new Date(t0 + i * 3_600_000).toISOString() }));
  const html = renderCapacity({ ...base, since: "7d", series }, { openTables: new Set(["utilisation"]) });
  const runs = [...html.matchAll(/data-series="utilisation" points="([^"]*)"/g)].map((m) => (m[1] ?? "").split(" "));
  assertEquals(runs.map((r) => r.length), [2, 1]);
  const x = (p: string | undefined) => Number((p ?? "").split(",")[0]);
  const step = x(runs[0]?.[1]) - x(runs[0]?.[0]);
  assertEquals(Math.round((x(runs[1]?.[0]) - x(runs[0]?.[1])) / step), 4);
  assertEquals(capacityChartRows({ ...base, series }, "utilisation").length, 3);
});
