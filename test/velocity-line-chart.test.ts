// Velocity line chart (issue #1187): the Velocity page draws merged-per-day as an SVG line chart via an
// App View, reading `getMergesPerDay` bucketed by the viewer's zone (issue #364).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { readFileSync } from "node:fs";
import { VIEWER_TIMEZONE_HEADER as URBAN_TZ_HEADER } from "@nanobpm/urban/runtime";
import { applyWindow, timeZoneHeaders, VIEWER_TIMEZONE_HEADER, buildChartModel, DEFAULT_WINDOW_DAYS, localToday, mountVelocity, renderChartSvg, renderDailyTable, renderWindowSelect, WINDOWS } from "../pages/velocity/mount.js";

const ROOT = decodeURIComponent(new URL("../", import.meta.url).pathname);
const MOUNT_JS = readFileSync(`${ROOT}pages/velocity/mount.js`, "utf8");
const PAGE = JSON.parse(readFileSync(`${ROOT}pages/velocity.page.json`, "utf8"));

test("velocity page mounts the line-chart App View", () => {
  const node = PAGE.nodes.find((n: { id: string }) => n.id === "merges-per-day");
  assertEquals(node.type, "appView");
  assertEquals(node.props.embed, "./velocity/embed.html");
});

test("data door is module-anchored onto <appMount>/app/api (#279/#467)", () => {
  const m = MOUNT_JS.match(/new URL\(\s*"([^"]*)"\s*,\s*import\.meta\.url\s*\)/);
  assert(m, "mount.js must anchor its default data URL to import.meta.url");
  const spec = m![1];
  assertEquals(
    new URL(spec, "http://studio:8080/console/app-view/Workforce/velocity/mount.js").href,
    "http://studio:8080/console/app-view/Workforce/app/api/merges-per-day",
  );
  assertEquals(
    new URL(spec, "http://127.0.0.1:3000/velocity/mount.js").href,
    "http://127.0.0.1:3000/app/api/merges-per-day",
  );
});

test("buildChartModel fills quiet days with zero so the line doesn't interpolate across them", () => {
  const series = buildChartModel([
    { day: "2026-12-03", merged: 2 },
    { day: "2026-11-30", merged: 4 },
    { day: "bogus", merged: 9 },
  ]);
  assertEquals(series, [
    { day: "2026-11-30", merged: 4 },
    { day: "2026-12-01", merged: 0 },
    { day: "2026-12-02", merged: 0 },
    { day: "2026-12-03", merged: 2 },
  ]);
  assertEquals(buildChartModel([]), []);
});

test("renderChartSvg draws one polyline with a point per day, busiest day highest", () => {
  const svg = renderChartSvg(buildChartModel([
    { day: "2026-12-01", merged: 1 },
    { day: "2026-12-02", merged: 5 },
  ]));
  assertEquals((svg.match(/<polyline /g) ?? []).length, 1);
  assertEquals((svg.match(/<circle /g) ?? []).length, 2);
  const ys = [...svg.matchAll(/cy="([\d.]+)"/g)].map((m) => Number(m[1]));
  assert(ys[1] < ys[0], "the busier day plots higher (smaller y)");
  assert(svg.includes("<title>2026-12-02: 5 merged</title>"));
});

test("renderDailyTable exposes every day's count as an accessible table", () => {
  const html = renderDailyTable(buildChartModel([
    { day: "2026-12-01", merged: 1 },
    { day: "2026-12-03", merged: 5 },
  ]));
  assert(html.includes("<caption>PRs merged per day</caption>"));
  assert(html.includes('<th scope="row">2026-12-02</th><td>0</td>'));
  assert(html.includes('<th scope="row">2026-12-03</th><td>5</td>'));
});

test("mountVelocity never overlaps polls and stops rendering after cleanup", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const releases: Array<() => void> = [];
  const fakeFetch = () => {
    calls++;
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise((resolve) => {
      releases.push(() => {
        inFlight--;
        resolve({ ok: true, json: async () => ({ rows: [{ day: "2026-12-01", merged: calls }] }) });
      });
    });
  };
  const host = { innerHTML: "" };
  const stop = mountVelocity(host, { fetch: fakeFetch, pollMs: 1, dataUrl: "x", today: () => "2026-12-16" });
  await new Promise((r) => setTimeout(r, 20));
  assertEquals(calls, 1, "no second poll while the first is still pending");
  releases.shift()!();
  // Wait for the condition, not a fixed wall-clock slice: a loaded host can delay the 1ms re-poll past 20ms.
  for (let i = 0; i < 500 && calls < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert(calls >= 2, "the next poll is scheduled once the first settles");
  assertEquals(maxInFlight, 1);
  stop();
  releases.shift()!();
  await new Promise((r) => setTimeout(r, 20));
  assert(!host.innerHTML.includes("2 merged"), "no render after cleanup");
});

test("mountVelocity preserves an expanded daily-counts disclosure and its focus across polls", async () => {
  let calls = 0;
  const pending: Array<(merged: number) => void> = [];
  const fakeFetch = () => {
    calls++;
    return new Promise((resolve) => {
      pending.push((merged) => resolve({ ok: true, json: async () => ({ rows: [{ day: "2026-12-01", merged }] }) }));
    });
  };
  // Wait for conditions, never fixed wall-clock slices (issue #1514): under full-suite load the 1ms
  // re-poll timer can fire well after any fixed tick. A poll is only re-scheduled after the previous
  // result has been rendered (or skipped), so `calls === n` proves poll n-1 was fully processed.
  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    assert(cond(), `timed out waiting for: ${what}`);
  };
  const summary = { focused: false, focus() { this.focused = true; } };
  const doc = { activeElement: null as unknown };
  let writes = 0;
  let details: { open: boolean; querySelector: (s: string) => unknown } | null = null;
  const host = {
    ownerDocument: doc,
    get innerHTML() { return ""; },
    set innerHTML(html: string) {
      writes++;
      summary.focused = false;
      details = html.includes("velocity-table") ? { open: false, querySelector: () => summary } : null;
    },
    querySelector: () => details,
  };
  const stop = mountVelocity(host, { fetch: fakeFetch, pollMs: 1, dataUrl: "x", today: () => "2026-12-16" });
  await until(() => pending.length === 1, "first poll is pending");
  pending.shift()!(1);
  await until(() => calls === 2, "second poll is pending");
  assert(details, "table rendered");
  details!.open = true;
  doc.activeElement = summary;
  const before = writes;
  pending.shift()!(1); // unchanged data
  await until(() => calls === 3, "third poll is pending");
  assertEquals(writes, before, "unchanged data does not rewrite the DOM");
  pending.shift()!(7); // changed data
  await until(() => calls === 4, "fourth poll is pending");
  stop();
  pending.splice(0).forEach((r) => r(9));
  assertEquals(writes, before + 1, "changed data re-renders once");
  assertEquals(details!.open, true, "disclosure stays expanded");
  assert(summary.focused, "summary focus restored");
});

// Issue #347: a configurable window (last 14/30/90 days or all time).
test("applyWindow scopes to the last N days ending today, zero-filling quiet and trailing days", () => {
  const series = buildChartModel([
    { day: "2026-11-01", merged: 9 },
    { day: "2026-12-10", merged: 2 },
  ]);
  const w = applyWindow(series, 14, "2026-12-16");
  assertEquals(w.length, 14);
  assertEquals(w[0], { day: "2026-12-03", merged: 0 });
  assertEquals(w[w.length - 1], { day: "2026-12-16", merged: 0 });
  assertEquals(w.find((p) => p.day === "2026-12-10")?.merged, 2);
  assertEquals(w.reduce((s, p) => s + p.merged, 0), 2, "merges before the window are excluded");
  assertEquals(applyWindow(series, 0, "2026-12-16"), series, "all time is unscoped");
});

test("localToday formats the local calendar day", () => {
  assertEquals(localToday(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("renderWindowSelect offers 14/30 days and all time with the current window selected", () => {
  const html = renderWindowSelect(14);
  for (const w of WINDOWS) assert(html.includes(`<option value="${w.days}"`));
  assert(html.includes('<option value="14" selected>'));
  assert(!html.includes('<option value="30" selected>'));
  assert(WINDOWS.some((w) => w.days === 14) && WINDOWS.some((w) => w.days === 30) && WINDOWS.some((w) => w.days === 0));
  assertEquals(DEFAULT_WINDOW_DAYS, 30);
});

test("mountVelocity re-renders the chart when the window selector changes", async () => {
  let listener: ((ev: unknown) => void) | undefined;
  const host = {
    innerHTML: "",
    addEventListener: (_t: string, fn: (ev: unknown) => void) => { listener = fn; },
    removeEventListener: () => { listener = undefined; },
  };
  const fakeFetch = async () => ({
    ok: true,
    json: async () => ({ rows: [{ day: "2026-11-01", merged: 9 }, { day: "2026-12-10", merged: 2 }] }),
  });
  const stop = mountVelocity(host, { fetch: fakeFetch, pollMs: 60_000, dataUrl: "x", today: () => "2026-12-16", windowDays: 14 });
  await new Promise((r) => setTimeout(r, 10));
  assert(host.innerHTML.includes("14 day(s) · 2 merged"), host.innerHTML);
  listener!({ target: { value: "0", classList: { contains: (c: string) => c === "velocity-window-select" } } });
  assert(host.innerHTML.includes("40 day(s) · 11 merged"), host.innerHTML);
  assert(host.innerHTML.includes('<option value="0" selected>'));
  stop();
  assertEquals(listener, undefined, "cleanup detaches the listener");
});

test("mountVelocity shows the empty state for no merges even with a zero-filling window", async () => {
  const host = { innerHTML: "", addEventListener: () => {}, removeEventListener: () => {} };
  const fakeFetch = async () => ({ ok: true, json: async () => ({ rows: [] }) });
  const stop = mountVelocity(host, { fetch: fakeFetch, pollMs: 60_000, dataUrl: "x", today: () => "2026-12-16" });
  await new Promise((r) => setTimeout(r, 10));
  const html = host.innerHTML;
  stop();
  assert(html.includes("No merges recorded yet."), html);
  assert(!html.includes("day(s)"), html);
});

test("applyWindow never drops a merge bucketed on a server day ahead of the browser's today (tz skew)", () => {
  const series = [
    { day: "2026-12-15", merged: 1 },
    { day: "2026-12-16", merged: 3 },
  ];
  const w = applyWindow(series, 14, "2026-12-15");
  assertEquals(w.length, 14);
  assertEquals(w[w.length - 1], { day: "2026-12-16", merged: 3 });
  assertEquals(w.reduce((a, p) => a + p.merged, 0), 4);
});

test("the viewer-timezone header literal matches urban's VIEWER_TIMEZONE_HEADER (issue #364)", () => {
  assertEquals(VIEWER_TIMEZONE_HEADER, URBAN_TZ_HEADER);
  assertEquals(timeZoneHeaders("Pacific/Kiritimati"), { "x-nano-timezone": "Pacific/Kiritimati" });
  assertEquals(timeZoneHeaders(""), {});
});

test("mountVelocity sends the viewer's IANA zone with every read (issue #364)", async () => {
  const seen: Array<Record<string, string> | undefined> = [];
  const fakeFetch = async (_url: string, init?: { headers?: Record<string, string> }) => {
    seen.push(init?.headers);
    return { ok: true, json: async () => ({ rows: [] }) };
  };
  const host = { innerHTML: "" };
  const stop = mountVelocity(host, { fetch: fakeFetch, pollMs: 60_000, dataUrl: "x", today: () => "2026-12-16", timeZone: "Pacific/Pago_Pago" });
  for (let i = 0; i < 100 && !seen.length; i++) await new Promise((r) => setTimeout(r, 5));
  stop();
  assertEquals(seen[0], { "x-nano-timezone": "Pacific/Pago_Pago" });
});
