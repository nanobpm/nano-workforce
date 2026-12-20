// Page width + content-sized panels (issue #1340, adopting nano-ide#699): the nwf pages use the extra
// width of a wide monitor, and the Velocity charts size to their container instead of a fixed viewBox.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";
import { chartWidthFor, DEFAULT_CHART_WIDTH, MIN_CHART_WIDTH, renderLineChartSvg } from "../pages/velocity/chart.js";
import { mountCapacity, renderCapacity } from "../pages/velocity/capacity.js";
import { mountGithubQuota, renderGithubQuota } from "../pages/velocity/github-quota.js";
import { mountComputeUsage } from "../pages/velocity/compute-usage.js";
import { mountVelocity, renderChartSvg } from "../pages/velocity/mount.js";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const readJson = (p: string) => JSON.parse(readFileSync(`${ROOT}${p}`, "utf8"));
type Node = { type: string; id: string; props: Record<string, unknown> };
const appViews = (page: string): Node[] => readJson(`pages/${page}.page.json`).nodes.filter((n: Node) => n.type === "appView");

test("the app-level page width default is wide (one source, not repeated per page)", () => {
  assertEquals(readJson("nano.app.json").surfaces.pages.pageWidth, "wide");
});

test("full-screen workspaces (board, cockpit) take the full width and keep fill", () => {
  for (const page of ["board", "cockpit"]) {
    assertEquals(readJson(`pages/${page}.page.json`).layout?.width, "full", page);
    for (const v of appViews(page)) assertEquals(v.props.fill, true, `${page}/${v.id}`);
  }
});

test("every Velocity panel is content-sized (no inner scrollbar / clipping)", () => {
  const views = appViews("velocity");
  assertEquals(views.length, 5);
  for (const v of views) {
    assertEquals(v.props.height, "content", v.id);
    assert(!("fill" in v.props), `${v.id} must not combine fill with height:content`);
  }
});

test("delivery-graph documents grow with content; the compose workspace keeps fill", () => {
  const byId = Object.fromEntries(appViews("delivery-graphs").map((v) => [v.id, v.props]));
  assertEquals(byId["delivery-graphs-staged"].height, "content");
  assertEquals(byId["delivery-graphs-library"].height, "content");
  assertEquals(byId["delivery-graphs-compose"].fill, true);
});

test("no page-width/appView-height overrides of Urban defaults in app.css / app.js", () => {
  for (const f of ["pages/app.css", "pages/app.js"]) {
    const src = readFileSync(`${ROOT}${f}`, "utf8");
    assert(!/data-page-width|max-width\s*:\s*(64|96)rem|\.pc-appview[\w-]*[^{]*\{[^}]*\b(height|min-height)\s*:/.test(src), `${f} overrides Urban layout`);
  }
});

test("chartWidthFor follows the container width, floored, with a fallback", () => {
  assertEquals(chartWidthFor({ clientWidth: 1500.4 }), 1500);
  assertEquals(chartWidthFor({ clientWidth: 100 }), MIN_CHART_WIDTH);
  assertEquals(chartWidthFor({ clientWidth: 0 }), DEFAULT_CHART_WIDTH);
  assertEquals(chartWidthFor(undefined), DEFAULT_CHART_WIDTH);
});

test("a wider container draws a wider chart at the same height", () => {
  assert(renderLineChartSvg(["a", "b"], [{ name: "x", values: [1, 2] }], { width: 1600 }).includes('viewBox="0 0 1600 320"'));
  assert(renderChartSvg([{ day: "2026-01-01", merged: 1 }], { width: 1200 }).includes('viewBox="0 0 1200 320"'));
  const cap = renderCapacity({ series: [{ t: "2026-01-01T00:00:00Z", queued: 1, maxQueued: 1, oldestQueuedAgeS: 0, busySlots: 1, idleSlots: 0, utilisationPct: 100, idleWhileQueuedMinutes: 0, waitP50S: null, waitP90S: null }] }, { width: 1400 });
  assert(cap.includes('viewBox="0 0 1400 220"'));
});

test("the GitHub quota chart is drawn at the container width, same height", () => {
  const body = { pool: "graphql", since: "24h", series: [{ t: "2026-01-01T00:00:00Z", used: 1, nwf: 1, agent: 0, unattributed: 0, limit: 5000 }] };
  assert(renderGithubQuota(body, { width: 1600 }).includes('viewBox="0 0 1600 240"'));
});

// A resize after a failed refresh must keep the error, not redraw the previous (stale) response.
for (const [name, mount, body] of [
  ["velocity", mountVelocity, { rows: [{ day: "2026-01-01", merged: 1 }] }],
  ["capacity", mountCapacity, { series: [] }],
  ["github-quota", mountGithubQuota, { pool: "graphql", series: [] }],
  ["compute-usage", mountComputeUsage, { since: "24h", series: [], groups: [], collection: { lastPassAt: "2026-01-01T00:00:00Z", lagMs: 0 } }],
] as const) {
  test(`${name}: a resize after a failed refresh keeps the error`, async () => {
    const observers: Array<() => void> = [];
    const prevRO = globalThis.ResizeObserver;
    // biome-ignore lint/suspicious/noExplicitAny: minimal test double
    (globalThis as any).ResizeObserver = class {
      cb: () => void;
      constructor(cb: () => void) { this.cb = cb; observers.push(() => this.cb()); }
      observe() {}
      disconnect() {}
    };
    const host = { innerHTML: "", clientWidth: 900, addEventListener() {}, removeEventListener() {}, querySelector: () => null, contains: () => false, ownerDocument: undefined };
    let fail = false;
    const fetchFn = async () => (fail ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => body });
    // biome-ignore lint/suspicious/noExplicitAny: plain-JS mount signature
    const stop = (mount as any)(host, { fetch: fetchFn, pollMs: 5, dataUrl: "http://localhost/x", today: () => "2026-01-01" });
    try {
      await new Promise((r) => setTimeout(r, 2));
      assert(!host.innerHTML.includes("err"), "first load succeeded");
      fail = true;
      await new Promise((r) => setTimeout(r, 20));
      assert(host.innerHTML.includes('class="err"'), "refresh failure is shown");
      host.clientWidth = 1500;
      for (const o of observers) o();
      assert(host.innerHTML.includes('class="err"'), "resize kept the error");
    } finally {
      stop();
      globalThis.ResizeObserver = prevRO;
    }
  });
}

test("legend entries wrap to fit the chart width instead of being clipped", () => {
  const lines = ["a", "b", "c", "d", "e"].map((name) => ({ name, values: [1, 2] }));
  for (const width of [MIN_CHART_WIDTH, 400, DEFAULT_CHART_WIDTH]) {
    const svg = renderLineChartSvg(["x", "y"], lines, { width });
    const xs = [...svg.matchAll(/class="legend[^"]*" x="(\d+(?:\.\d+)?)"/g)].map((m) => Number(m[1]));
    assertEquals(xs.length, lines.length, `width ${width}`);
    for (const x of xs) assert(x + 140 <= width - 16 + 1e-9, `legend at x=${x} overflows width ${width}`);
  }
});
