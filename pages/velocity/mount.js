// pages/velocity/mount.js — the Velocity line chart (issue #1187, interim for #346).
//
// Draws merged-per-day throughput as an SVG line chart. Urban ships no chart page-node (its RENDERERS
// set is text/actionForm/dataGrid/prose/nav/button/appView), so this is an App View embed — the same
// pattern as pages/board and pages/cockpit. It reads the ONE canonical read model,
// `merges_per_day_view` (062), over the app's generic `/app/data/<source>/<table>` door; it derives
// nothing new server-side.
//
// `buildChartModel` / `renderChartSvg` are pure (no DOM) so they're unit-tested under Node; the module
// performs no DOM access at load.

import { esc, renderLineChartSvg } from "./chart.js";

const POLL_MS = 5000;
// Anchored to this module's OWN url (served at `<appMount>/velocity/mount.js`), so `../app/data/…`
// lands on `<appMount>/app/data/…` standalone and under the console App-View proxy alike (#279/#467).
const DEFAULT_DATA_URL = new URL("../app/data/app/merges_per_day_view?order=day%3Aasc", import.meta.url).href;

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
  function render(html) {
    // Unchanged data → leave the DOM alone, so an expanded table and keyboard focus survive the poll.
    if (disposed || html === last) return;
    last = html;
    // Changed data → carry the "Daily counts" disclosure's open state and summary focus across the swap.
    const prev = host.querySelector?.(".velocity-table");
    const wasOpen = !!prev?.open;
    const doc = host.ownerDocument;
    const hadFocus = !!prev && doc?.activeElement != null && prev.querySelector?.("summary") === doc.activeElement;
    host.innerHTML = html;
    const next = host.querySelector?.(".velocity-table");
    if (next) {
      if (wasOpen) next.open = true;
      if (hadFocus) next.querySelector?.("summary")?.focus?.();
    }
  }
  async function refresh() {
    try {
      const res = await fetchFn(dataUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { rows } = await res.json();
      const series = buildChartModel(rows);
      const total = series.reduce((s, p) => s + p.merged, 0);
      render(
        series.length
          ? `<div class="velocity"><p class="muted">${series.length} day(s) · ${total} merged</p>${renderChartSvg(series)}${renderDailyTable(series)}</div>`
          : '<div class="velocity"><p class="muted">No merges recorded yet.</p></div>',
      );
    } catch (e) {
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
  };
}
