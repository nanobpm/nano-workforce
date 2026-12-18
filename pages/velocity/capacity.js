// pages/velocity/capacity.js — the Velocity tab's capacity section (issue #1262).
//
// Reads the ONE canonical capacity read, `GET /app/api/capacity` (operation `getCapacitySummary`,
// app/capacity.ts — the same one `d8ctl` calls), and draws its tiles and hourly series with the
// shared line-chart module (./chart.js) the merged-per-day chart uses. It derives nothing server-side.
//
// `renderCapacity` is pure (no DOM) so it is unit-tested under Node; the module performs no DOM access
// at load.
import { esc, renderLineChartSvg } from "./chart.js";

const POLL_MS = 30_000;
// Anchored to this module's OWN url (served at `<appMount>/velocity/capacity.js`), so `../app/api/…`
// lands on `<appMount>/app/api/…` standalone and under the console App-View proxy alike (#279/#467).
const DEFAULT_DATA_URL = new URL("../app/api/capacity", import.meta.url).href;

export const RANGES = ["24h", "7d", "30d", "90d"];

/** The request URL for a filter selection. */
export function capacityUrl(base, sel) {
  const u = new URL(base);
  u.searchParams.set("since", sel.since ?? "24h");
  if (sel.jobType) u.searchParams.set("jobType", sel.jobType);
  if (sel.host) u.searchParams.set("host", sel.host);
  return u.href;
}

function pct(v) {
  return v === null || v === undefined ? "—" : `${v}%`;
}

function dur(s) {
  if (s === null || s === undefined) return "—";
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${Math.round((s / 3600) * 10) / 10} h`;
}

const RANGE_MIN = { "24h": 1440, "7d": 10080, "30d": 43200, "90d": 129600 };

function minutes(m) {
  if (m < 90) return `${Math.round(m)} min`;
  if (m < 2880) return `${Math.round((m / 60) * 10) / 10} h`;
  return `${Math.round((m / 1440) * 10) / 10} days`;
}

/** Every tile covers the same span (coveredFrom → now); say so when it is shorter than the range. */
export function coverageNote(since, t) {
  const covered = t.coveredMinutes;
  if (typeof covered !== "number") return "";
  const range = RANGE_MIN[since] ?? 1440;
  if (covered >= range - 1) return "";
  return `<p class="muted capacity-coverage">Tiles based on ${esc(minutes(covered))} of samples${t.coveredFrom ? ` (since ${esc(t.coveredFrom.slice(0, 16).replace("T", " "))} UTC)` : ""}, not the full ${esc(since)}; the p90 wait covers the same span.</p>`;
}

function hourLabel(t, since) {
  // 24h → HH:00; longer ranges → MM-DD.
  return since === "24h" ? `${t.slice(11, 13)}:00` : t.slice(5, 10);
}

function select(name, value, options, allLabel) {
  const opts = [allLabel === null ? "" : `<option value="">${esc(allLabel)}</option>`]
    .concat(options.map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`))
    .join("");
  return `<label>${esc(name)} <select data-filter="${esc(name)}">${opts}</select></label>`;
}

/**
 * One chart's lines → an accessible data table (the text alternative to the SVG, which is a single
 * `role="img"` with no navigable per-point values; issue #1327). Pure.
 * @param {string} title
 * @param {string[]} times row headers (the hour timestamps)
 * @param {Array<{ name: string, values: Array<number | null> }>} lines
 */
export function renderChartTable(title, times, lines) {
  const head = lines.map((l) => `<th scope="col">${esc(l.name)}</th>`).join("");
  const rows = times
    .map((t, i) => `<tr><th scope="row">${esc(t)}</th>${lines.map((l) => `<td>${esc(l.values[i] ?? "—")}</td>`).join("")}</tr>`)
    .join("");
  return `<table><caption>${esc(title)}</caption><thead><tr><th scope="col">Hour</th>${head}</tr></thead><tbody>${rows}</tbody></table>`;
}

/**
 * The disclosure wrapping a chart's data table. Collapsed, it carries NO table rows (a 90-day range is
 * ~13k rows across six charts): the table is filled only when it opens. The summary names the chart so
 * each disclosure has a distinct accessible name. `id` is a stable per-chart key for state carry-over.
 */
export function renderChartDisclosure(id, title, tableHtml, open) {
  return `<details class="velocity-table" data-chart="${esc(id)}"${open ? " open" : ""}><summary>Data table: ${esc(title)}</summary>${open ? tableHtml : ""}</details>`;
}

/** Each chart's spec (stable id, title, lines, extra chart options), derived from the summary. Pure. */
function chartSpecs(series) {
  const at = (i) => series[i].t;
  return [
    ["queue-depth", "Queue depth", [
      { name: "avg queued", values: series.map((p) => p.queued), title: (i, v) => `${at(i)}: ${v} queued (avg)` },
      { name: "max queued", values: series.map((p) => p.maxQueued), cls: "alt", title: (i, v) => `${at(i)}: ${v} queued (max)` },
    ]],
    ["oldest-wait", "Oldest waiting job (minutes)", [
      { name: "oldest", values: series.map((p) => Math.round(p.oldestQueuedAgeS / 6) / 10), title: (i, v) => `${at(i)}: ${v} min` },
    ]],
    ["slots", "Idle vs busy slots", [
      { name: "busy", values: series.map((p) => p.busySlots), title: (i, v) => `${at(i)}: ${v} busy` },
      { name: "idle", values: series.map((p) => p.idleSlots), cls: "alt", title: (i, v) => `${at(i)}: ${v} idle` },
    ]],
    ["utilisation", "Utilisation %", [{ name: "utilisation", values: series.map((p) => p.utilisationPct), title: (i, v) => `${at(i)}: ${v}%` }], { yMax: 100 }],
    ["idle-while-queued", "Idle while queued (minutes per hour)", [
      { name: "idle while queued", values: series.map((p) => p.idleWhileQueuedMinutes), cls: "highlight", title: (i, v) => `${at(i)}: ${v} min idle while queued` },
    ]],
    ["queue-wait", "Queue wait (minutes)", [
      { name: "p50", values: series.map((p) => (p.waitP50S === null ? null : Math.round(p.waitP50S / 6) / 10)), title: (i, v) => `${at(i)}: p50 ${v} min` },
      { name: "p90", values: series.map((p) => (p.waitP90S === null ? null : Math.round(p.waitP90S / 6) / 10)), cls: "alt", title: (i, v) => `${at(i)}: p90 ${v} min` },
    ]],
  ].map(([id, title, lines, extra = {}]) => ({ id, title, lines, extra }));
}

/** Chart id → its data-table HTML, built on demand when a disclosure opens. Pure. */
export function capacityChartTable(s, id) {
  const series = s?.series ?? [];
  const spec = chartSpecs(series).find((c) => c.id === id);
  return spec ? renderChartTable(spec.title, series.map((p) => p.t), spec.lines) : "";
}

/**
 * The summary → the capacity section HTML (filters, tiles, charts). Pure.
 * @param {any} s the getCapacitySummary body
 * @param {Set<string>} [openTables] chart ids whose data table is expanded (rendered with rows)
 */
export function renderCapacity(s, openTables = new Set()) {
  const since = s.since ?? "24h";
  const filters = `<div class="capacity-filters">${select("range", since, RANGES, null)}${select("jobType", s.jobType ?? "", s.jobTypes ?? [], "all job types")}${select("host", s.host ?? "", s.hosts ?? [], "all hosts")}</div>`;
  const t = s.tiles ?? {};
  const tile = (label, value, cls = "") => `<div class="tile${cls ? ` ${cls}` : ""}"><div class="tile-value">${esc(value)}</div><div class="tile-label">${esc(label)}</div></div>`;
  // Headline: idle-while-queued and utilisation (issue #1343). "Any slot idle" stays, clearly labelled.
  const tiles = `<div class="capacity-tiles">${[
    tile("idle while queued", pct(t.pctTimeIdleWhileQueued), "highlight"),
    tile("utilisation", pct(t.utilisationPct), "highlight"),
    tile("time with queued work", pct(t.pctTimeQueued)),
    tile(t.waitP90Approx ? "p90 queue wait (approx.)" : "p90 queue wait", dur(t.waitP90S)),
    tile(t.deepestQueueApprox ? "deepest queue (approx.)" : "deepest queue", `${t.deepestQueueApprox ? "≤ " : ""}${t.deepestQueue ?? 0}`),
    tile("time with any slot idle", pct(t.pctTimeIdle)),
  ].join("")}</div>${coverageNote(since, t)}`;
  const series = s.series ?? [];
  if (!series.length) {
    return `<div class="velocity capacity">${filters}${tiles}<p class="muted">No capacity samples recorded for this range yet.</p></div>`;
  }
  const labels = series.map((p) => hourLabel(p.t, since));
  const times = series.map((p) => p.t);
  const charts = chartSpecs(series)
    .map(({ id, title, lines, extra }) => {
      const open = openTables.has(id);
      const table = open ? renderChartTable(title, times, lines) : "";
      return `<section class="capacity-chart"><h3>${esc(title)}</h3>${renderLineChartSvg(labels, lines, { label: title, height: 220, points: series.length <= 48, ...extra })}${renderChartDisclosure(id, title, table, open)}</section>`;
    })
    .join("");
  return `<div class="velocity capacity">${filters}${tiles}<p class="muted">${esc(series.length)} hour(s) · ${esc(s.source === "raw" ? "raw samples" : "hourly rollup")}</p>${charts}</div>`;
}

/**
 * Mount the polling capacity section into `host`. Filter changes refetch at once; the next poll is
 * scheduled only after the current refresh settles; nothing renders after the returned cleanup runs.
 */
export function mountCapacity(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  // A guarded deployment (NANO_PR_WEBHOOK_SECRET) rejects the read without `x-hook-secret`.
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "24h", jobType: "", host: "" };
  let disposed = false;
  let timer;
  let last;
  let seq = 0;
  let body = null;
  // Expanded data tables, by stable chart id: carried across every re-render (issue #1327).
  const openTables = new Set();
  // Fold the mounted disclosures' LIVE `open` state in before replacing them: the browser flips
  // `details.open` before it delivers `toggle`, so a poll landing in between must not lose it.
  function syncOpen() {
    for (const d of host.querySelectorAll?.("details[data-chart]") ?? []) {
      const id = d.dataset?.chart;
      if (!id) continue;
      if (d.open) openTables.add(id);
      else openTables.delete(id);
    }
  }
  // Dedupe on what is DISPLAYED: the markup with every table closed. It is independent of the
  // disclosure state (a toggle never forces a rebuild) and of response fields that never render
  // (e.g. the window's end timestamp, which moves every poll), so an unchanged view leaves the DOM alone.
  function render(key, make) {
    if (disposed || key === last) return;
    last = key;
    syncOpen();
    const html = make();
    // Replacing the markup drops keyboard focus; restore it to the same filter control or the same
    // chart's data-table summary.
    const active = host.ownerDocument?.activeElement;
    const inside = active && host.contains?.(active);
    const focused = inside ? active.dataset?.filter : undefined;
    const focusedChart = inside && active.tagName === "SUMMARY" ? active.parentElement?.dataset?.chart : undefined;
    host.innerHTML = html;
    if (focused) host.querySelector?.(`[data-filter="${focused}"]`)?.focus?.();
    if (focusedChart) host.querySelector?.(`details[data-chart="${focusedChart}"] > summary`)?.focus?.();
  }
  function draw() {
    if (body) render(`ok:${renderCapacity(body)}`, () => renderCapacity(body, openTables));
  }
  async function refresh() {
    const mine = ++seq;
    try {
      const res = await fetchFn(capacityUrl(base, sel), init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (mine === seq) {
        body = json;
        draw();
      }
    } catch (e) {
      if (mine === seq) {
        body = null;
        const msg = esc(e?.message ?? e);
        render(`err:${msg}`, () => `<div class="velocity capacity"><p class="err">Could not load capacity: ${msg}</p></div>`);
      }
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  const onChange = (ev) => {
    if (disposed) return;
    const key = ev?.target?.dataset?.filter;
    if (!key) return;
    sel[key === "range" ? "since" : key] = ev.target.value;
    refresh();
  };
  host.addEventListener?.("change", onChange);
  // `toggle` does not bubble: listen in the capture phase. Opening fills just that table in place
  // (no full re-render, so focus stays put); closing drops its rows again.
  const onToggle = (ev) => {
    if (disposed) return;
    const d = ev?.target;
    const id = d?.dataset?.chart;
    if (!id) return;
    if (d.open) {
      openTables.add(id);
      if (body && !d.querySelector?.("table")) d.insertAdjacentHTML?.("beforeend", capacityChartTable(body, id));
    } else {
      openTables.delete(id);
      d.querySelector?.("table")?.remove?.();
    }
  };
  host.addEventListener?.("toggle", onToggle, true);
  loop();
  return () => {
    disposed = true;
    clearTimeout(timer);
    host.removeEventListener?.("change", onChange);
    host.removeEventListener?.("toggle", onToggle, true);
  };
}
