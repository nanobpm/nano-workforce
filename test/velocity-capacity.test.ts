// Issue #1262: the Velocity tab carries the capacity section next to the merged-per-day chart, drawn
// by the SAME shared line-chart module, reading the canonical `getCapacitySummary` endpoint.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import { assert, assertEquals } from "#test-assert";
import { capacitySummary, recordCapacitySamples } from "../app/capacity.ts";
import { capacityUrl, mountCapacity, renderCapacity } from "../pages/velocity/capacity.js";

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
  const host = { innerHTML: "", addEventListener: (_: string, fn: (ev: unknown) => void) => { onChange = fn; } };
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

test("each capacity chart carries an accessible data-table alternative (issue #1327)", () => {
  const html = renderCapacity(seededSummary());
  const charts = html.match(/class="capacity-chart"/g) ?? [];
  const tables = html.match(/<details class="velocity-table"><summary>Data table<\/summary><table><caption>/g) ?? [];
  assert(charts.length > 0);
  assertEquals(tables.length, charts.length);
  assert(html.includes('<th scope="col">avg queued</th>'));
});

test("latest-sample lookup uses the per-key id index, not a correlated scan (issue #1327)", () => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(`${ROOT}db/migrations/173_capacity_samples.sql`, "utf8"));
  raw.exec(readFileSync(`${ROOT}db/migrations/204_capacity_latest_sample_index.sql`, "utf8"));
  const src = readFileSync(`${ROOT}app/capacity.ts`, "utf8");
  assert(!src.includes("WHERE job_type = s.job_type"));
  assert(!src.includes("WHERE host = s.host"));
  const plan = (sql: string) =>
    (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join("\n");
  assert(plan("SELECT MAX(id) FROM capacity_samples GROUP BY job_type").includes("ix_capacity_samples_type_id"));
  assert(plan("SELECT MAX(id) FROM capacity_host_samples GROUP BY host").includes("ix_capacity_host_samples_host_id"));
});
