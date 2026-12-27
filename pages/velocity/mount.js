// pages/velocity/mount.js — the Velocity line chart (issue #1187, interim for #346).
//
// Draws merged-per-day throughput as an SVG line chart. Urban ships no chart page-node (its RENDERERS
// set is text/actionForm/dataGrid/prose/nav/button/appView), so this is an App View embed — the same
// pattern as pages/board and pages/cockpit. It reads `GET /app/api/merges-per-day` (operation
// `getMergesPerDay`, issue #364), which buckets merges by the VIEWER's calendar day: this module sends
// the browser's IANA zone in the urban `x-nano-timezone` header (nano-ide#705), so a remote console
// whose host zone differs from the viewer's no longer shifts merges across a midnight.
//
// `buildChartModel` / `renderChartSvg` are pure (no DOM) so they're unit-tested under Node; the module
// performs no DOM access at load.

import { chartWidthFor, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

const POLL_MS = 5000;
// Anchored to this module's OWN url (served at `<appMount>/velocity/mount.js`), so `../app/api/…`
// lands on `<appMount>/app/api/…` standalone and under the console App-View proxy alike (#279/#467).
const DEFAULT_DATA_URL = new URL("../app/api/merges-per-day", import.meta.url).href;

/** The urban viewer-timezone header (`VIEWER_TIMEZONE_HEADER`, @nanobpm/urban/runtime). */
export const VIEWER_TIMEZONE_HEADER = "x-nano-timezone";

/** The browser's IANA zone, or `undefined` when the runtime can't resolve one (server falls back). */
export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** Request headers carrying the viewer's zone, so the server buckets days in it (issue #364). */
export function timeZoneHeaders(timeZone = browserTimeZone()) {
  return timeZone ? { [VIEWER_TIMEZONE_HEADER]: timeZone } : {};
}

const DAY_MS = 86_400_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` → epoch ms at UTC midnight (calendar arithmetic only; the day is already local). */
function dayMs(day) {
  return Date.parse(`${day}T00:00:00Z`);
}

/**
 * View rows → a dense day series. The view only has rows for days with ≥1 merge, so quiet days are
 * filled with 0 — otherwise the line would silently interpolate across them and overstate velocity.
 * @param {Array<{ day: string, merged: unknown }>} rows
 * @returns {Array<{ day: string, merged: number }>}
 */
export function buildChartModel(rows) {
  const byDay = new Map();
  for (const r of rows ?? []) {
    if (!r || !DAY_RE.test(String(r.day))) continue;
    const n = Number(r.merged);
    byDay.set(r.day, Number.isFinite(n) && n > 0 ? n : 0);
  }
  const days = [...byDay.keys()].sort();
  if (!days.length) return [];
  const out = [];
  for (let t = dayMs(days[0]); t <= dayMs(days[days.length - 1]); t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push({ day, merged: byDay.get(day) ?? 0 });
  }
  return out;
}

/** The selectable chart windows (issue #347): last N days, or all-time (`0`). */
export const WINDOWS = [
  { days: 14, label: "Last 14 days" },
  { days: 30, label: "Last 30 days" },
  { days: 90, label: "Last 90 days" },
  { days: 0, label: "All time" },
];
export const DEFAULT_WINDOW_DAYS = 30;

/** Today's LOCAL calendar day as `YYYY-MM-DD` (the server buckets in this same browser zone). */
export function localToday(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/**
 * Scope a dense series to the last `days` calendar days ending `today` (inclusive). Quiet days inside the
 * window — including trailing ones up to today — plot as 0. `days <= 0` (all time) returns the series as-is.
 * @param {Array<{ day: string, merged: number }>} series
 * @param {number} days
 * @param {string} today `YYYY-MM-DD`
 */
export function applyWindow(series, days, today) {
  if (!(days > 0) || !DAY_RE.test(String(today))) return series;
  const byDay = new Map(series.map((p) => [p.day, p.merged]));
  // The server buckets days in the viewer's zone (issue #364), but falls back to its host zone when the
  // header is missing or invalid; then the latest bucketed day can be "tomorrow" locally. End the
  // window at whichever is later so a timezone skew can never drop the most recent merges.
  const last = series.length ? series[series.length - 1].day : today;
  const end = Math.max(dayMs(today), DAY_RE.test(String(last)) ? dayMs(last) : 0);
  const out = [];
  for (let t = end - (days - 1) * DAY_MS; t <= end; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push({ day, merged: byDay.get(day) ?? 0 });
  }
  return out;
}

/** The window selector markup, with `days` selected. Pure. */
export function renderWindowSelect(days) {
  const opts = WINDOWS.map(
    (w) => `<option value="${w.days}"${w.days === days ? " selected" : ""}>${esc(w.label)}</option>`,
  ).join("");
  return `<label class="velocity-window">Window <select class="velocity-window-select" aria-label="Chart window">${opts}</select></label>`;
}

/**
 * The dense series → an SVG line chart string (merged per day), drawn by the shared chart module. Pure.
 * @param {Array<{ day: string, merged: number }>} series
 * @param {{ width?: number, height?: number }} [size]
 */
export function renderChartSvg(series, size = {}) {
  return renderLineChartSvg(
    series.map((p) => p.day.slice(5)),
    [{ name: "merged", values: series.map((p) => p.merged), title: (i, v) => `${series[i].day}: ${v} merged` }],
    { ...size, label: "PRs merged per day", integer: true },
  );
}

/**
 * The dense series → an accessible table of daily counts (the text alternative to the SVG, which is a
 * single `role="img"` with no navigable per-point values). Pure.
 * @param {Array<{ day: string, merged: number }>} series
 */
export function renderDailyTable(series) {
  const rows = series.map((p) => `<tr><th scope="row">${esc(p.day)}</th><td>${esc(p.merged)}</td></tr>`).join("");
  return `<details class="velocity-table"><summary>Daily counts</summary><table><caption>PRs merged per day</caption><thead><tr><th scope="col">Day</th><th scope="col">Merged</th></tr></thead><tbody>${rows}</tbody></table></details>`;
}

/**
 * Mount the polling chart into `host`. The next poll is scheduled only after the current refresh
 * settles, so responses can never land out of order; nothing renders after the returned cleanup runs.
 */
export function mountVelocity(host, opts = {}) {
  const dataUrl = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const pollMs = opts.pollMs ?? POLL_MS;
  let disposed = false;
  let timer;
  let last;
  let rows = null;
  let windowDays = WINDOWS.some((w) => w.days === opts.windowDays) ? opts.windowDays : DEFAULT_WINDOW_DAYS;
  const today = opts.today ?? (() => localToday());
  function render(html) {
    // Unchanged data → leave the DOM alone, so an expanded table and keyboard focus survive the poll.
    if (disposed || html === last) return;
    last = html;
    // Changed data → carry the "Daily counts" disclosure's open state and summary focus across the swap.
    const prev = host.querySelector?.(".velocity-table");
    const wasOpen = !!prev?.open;
    const doc = host.ownerDocument;
    const hadFocus = !!prev && doc?.activeElement != null && prev.querySelector?.("summary") === doc.activeElement;
    const selectHadFocus = doc?.activeElement != null && host.querySelector?.(".velocity-window-select") === doc.activeElement;
    host.innerHTML = html;
    const next = host.querySelector?.(".velocity-table");
    if (next) {
      if (wasOpen) next.open = true;
      if (hadFocus) next.querySelector?.("summary")?.focus?.();
    }
    if (selectHadFocus) host.querySelector?.(".velocity-window-select")?.focus?.();
  }
  function draw() {
    if (rows === null) return;
    const dense = buildChartModel(rows);
    const series = applyWindow(dense, windowDays, today());
    const total = series.reduce((s, p) => s + p.merged, 0);
    const controls = renderWindowSelect(windowDays);
    render(
      dense.length && series.length
        ? `<div class="velocity">${controls}<p class="muted">${series.length} day(s) · ${total} merged</p>${renderChartSvg(series, { width: chartWidthFor(host) })}${renderDailyTable(series)}</div>`
        : `<div class="velocity">${controls}<p class="muted">No merges recorded yet.</p></div>`,
    );
  }
  function onChange(ev) {
    const t = ev?.target;
    if (!t?.classList?.contains?.("velocity-window-select")) return;
    const n = Number(t.value);
    if (!WINDOWS.some((w) => w.days === n)) return;
    windowDays = n;
    draw();
  }
  host.addEventListener?.("change", onChange);
  // Redraw at the new width when the container resizes, so a wider page draws a wider chart (#1340).
  const unobserve = observeChartWidth(host, () => draw());
  async function refresh() {
    try {
      const res = await fetchFn(dataUrl, { headers: timeZoneHeaders(opts.timeZone) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      rows = (await res.json()).rows ?? [];
      draw();
    } catch (e) {
      // Drop the cached rows so a resize can't redraw a stale chart over the error.
      rows = null;
      render(`<div class="velocity"><p class="err">Could not load velocity: ${esc(e?.message ?? e)}</p></div>`);
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  loop();
  return () => {
    disposed = true;
    clearTimeout(timer);
    host.removeEventListener?.("change", onChange);
    unobserve();
  };
}
