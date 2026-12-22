// pages/velocity/capacity.js — the Velocity tab's capacity section (issue #1262).
//
// Reads the ONE canonical capacity read, `GET /app/api/capacity` (operation `getCapacitySummary`,
// app/capacity.ts — the same one `d8ctl` calls), and draws its tiles and hourly series with the
// shared line-chart module (./chart.js) the merged-per-day chart uses. It derives nothing server-side.
//
// `renderCapacity` is pure (no DOM) so it is unit-tested under Node; the module performs no DOM access
// at load.
import { chartWidthFor, continuousHours, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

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
 * @param {string} [timeHeader] the time column's header
 */
export function renderChartTable(title, times, lines, timeHeader = "Hour") {
  const head = lines.map((l) => `<th scope="col">${esc(l.name)}</th>`).join("");
  return `<table><caption>${esc(title)}</caption><thead><tr><th scope="col">${esc(timeHeader)}</th>${head}</tr></thead><tbody>${chartTableRows(times, lines).join("")}</tbody></table>`;
}

/** One `<tr>` per hour, keyed by its timestamp, so a poll can patch only the rows that changed. Pure. */
export function chartTableRows(times, lines) {
  return times.map((t, i) => chartTableRow(t, lines, i));
}

/** One data-table row: the hour and each line's displayed value at index `i`. Pure. */
function chartTableRow(t, lines, i) {
  return `<tr data-t="${esc(t)}"><th scope="row">${esc(t)}</th>${lines.map((l) => `<td>${esc(cellText(l.values[i]))}</td>`).join("")}</tr>`;
}

/** A table cell's displayed text: the one projection rows are built from AND compared on. */
function cellText(v) {
  return String(v ?? "—");
}

/** Whether the row at `i` of `a` displays the same values as the row at `j` of `b`. Builds no HTML. */
function sameRow(a, i, b, j) {
  if (a.length !== b.length) return false;
  for (let k = 0; k < a.length; k++) if (a[k].name !== b[k].name || cellText(a[k].values[i]) !== cellText(b[k].values[j])) return false;
  return true;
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
function chartSpecs(rows, times = rows.map((p) => p?.t)) {
  const at = (i) => times[i];
  // A null row is a sampling gap on the continuous axis (#1377): every line breaks there.
  const series = { map: (f) => rows.map((p) => (p ? f(p) : null)) };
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

function seriesTimes(s) {
  return (s?.series ?? []).map((p) => p.t);
}

/** The displayed markup's identity (filters + head + every chart SVG), from parts already built. Pure. */
export function partsKey(parts) {
  return JSON.stringify([parts.shape, parts.filters, parts.head, parts.charts.map((c) => [c.id, c.svg])]);
}

/**
 * Patch a mounted `<tbody>` from the rows of (`prevTimes`, `prevLines`) to those of (`nextTimes`,
 * `nextLines`), matched by hour timestamp (`data-t`): expired hours are removed, new hours inserted in
 * order, changed hours replaced, and unchanged hours — even when a rolling window shifted their
 * position — keep their DOM nodes. Rows are compared on their displayed VALUES, so row HTML is built
 * only for an hour that is new or changed: an unchanged poll builds no row strings at all.
 */
export function patchRows(tbody, prevTimes, prevLines, nextTimes, nextLines) {
  const prevIdx = new Map(prevTimes.map((t, i) => [t, i]));
  const wanted = new Set(nextTimes);
  const live = new Map();
  for (const tr of [...(tbody.children ?? [])]) {
    const t = tr.getAttribute?.("data-t");
    if (t == null || live.has(t) || !wanted.has(t)) tr.remove();
    else live.set(t, tr);
  }
  let anchor = null;
  for (let i = 0; i < nextTimes.length; i++) {
    const t = nextTimes[i];
    let tr = live.get(t);
    const j = prevIdx.get(t);
    if (tr && (j === undefined || !prevLines || !sameRow(prevLines, j, nextLines, i))) {
      tr.remove();
      tr = null;
    }
    if (!tr) {
      const html = chartTableRow(t, nextLines, i);
      if (anchor) anchor.insertAdjacentHTML("afterend", html);
      else tbody.insertAdjacentHTML("afterbegin", html);
      tr = anchor ? anchor.nextElementSibling : tbody.firstElementChild;
    } else if ((anchor ? anchor.nextElementSibling : tbody.firstElementChild) !== tr) {
      if (anchor) anchor.after(tr);
      else tbody.prepend(tr);
    }
    anchor = tr;
  }
}

/** Chart id → its data-table rows (see chartTableRows). Pure. */
export function capacityChartRows(s, id) {
  const series = s?.series ?? [];
  const spec = chartSpecs(series).find((c) => c.id === id);
  return spec ? chartTableRows(series.map((p) => p.t), spec.lines) : [];
}

/**
 * The summary → its independently updatable parts: the filters, the head (tiles, row count) and each
 * chart's SVG. `shape` changes only when the section's structure does (samples vs none). Pure.
 */
export function capacityParts(s, width) {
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
    return { shape: "empty", filters, head: `${tiles}<p class="muted">No capacity samples recorded for this range yet.</p>`, charts: [] };
  }
  // The SVG is drawn on a continuous hourly axis (gaps stay visible, #1377); the data tables keep one
  // row per real point, so `lines` stays parallel to `series`.
  const axis = continuousHours(series);
  const labels = axis.times.map((t) => hourLabel(t, since));
  const drawn = chartSpecs(axis.rows, axis.times);
  const charts = chartSpecs(series).map(({ id, title, lines, extra }, k) => ({
    id,
    title,
    lines,
    svg: renderLineChartSvg(labels, drawn[k].lines, { label: title, width, height: 220, points: axis.times.length <= 48, ...extra }),
  }));
  const head = `${tiles}<p class="muted">${esc(series.length)} hour(s) · ${esc(s.source === "raw" ? "raw samples" : "hourly rollup")}</p>`;
  return { shape: `charts:${charts.map((c) => c.id).join(",")}`, filters, head, charts };
}

/**
 * The summary → the capacity section HTML (filters, tiles, charts). Pure.
 * @param {any} s the getCapacitySummary body
 * @param {{ openTables?: Set<string>, width?: number }} [opts] `openTables`: chart ids whose data table
 *   is expanded (rendered with rows); `width`: the chart width (the container's measured width, #1340)
 */
export function renderCapacity(s, opts = {}) {
  return assembleCapacity(s, capacityParts(s, opts.width), opts.openTables);
}

/** Already-built parts → the section HTML, so a caller holding the parts never re-renders the SVGs. Pure. */
function assembleCapacity(s, { filters, head, charts }, openTables = new Set()) {
  const times = (s.series ?? []).map((p) => p.t);
  const body = charts
    .map(({ id, title, lines, svg }) => {
      const open = openTables.has(id);
      const table = open ? renderChartTable(title, times, lines) : "";
      return `<section class="capacity-chart"><h3>${esc(title)}</h3><div data-svg="${esc(id)}">${svg}</div>${renderChartDisclosure(id, title, table, open)}</section>`;
    })
    .join("");
  // An EMPTY live region is mounted with the view so a later stale notice is announced when its
  // text changes (a region inserted already populated may not be read out).
  return `<div class="velocity capacity"><p data-part="stale" role="status"></p><div data-part="filters">${filters}</div><div data-part="head">${head}</div>${body}</div>`;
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
  // The chart width, re-measured on container resize so a wider page draws wider charts (#1340).
  let width = chartWidthFor(host);
  // The body currently mounted with its parts, when the DOM can be patched in place.
  let shown = null;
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
  // Focus survives a markup replacement: capture the focused filter control or chart-table summary.
  function captureFocus() {
    const active = host.ownerDocument?.activeElement;
    const inside = active && host.contains?.(active);
    return {
      filter: inside ? active.dataset?.filter : undefined,
      chart: inside && active.tagName === "SUMMARY" ? active.parentElement?.dataset?.chart : undefined,
    };
  }
  function restoreFocus(f) {
    if (f.filter) host.querySelector?.(`[data-filter="${f.filter}"]`)?.focus?.();
    if (!f.chart) return;
    // The focused chart can vanish (a refresh with no samples): fall back to the range selector so
    // keyboard focus stays in the capacity panel.
    const summary = host.querySelector?.(`details[data-chart="${f.chart}"] > summary`);
    (summary ?? host.querySelector?.(`[data-filter="range"]`))?.focus?.();
  }
  // Full replacement, deduped on what is DISPLAYED (the markup with every table closed): independent
  // of the disclosure state and of response fields that never render, so an unchanged view is left alone.
  function render(key, make) {
    if (disposed || key === last) return;
    last = key;
    shown = null;
    syncOpen();
    const html = make();
    const f = captureFocus();
    host.innerHTML = html;
    restoreFocus(f);
  }
  // Same structure as what is mounted: patch each part on its own (issue #1327). The filters, the head
  // (tiles) and each chart SVG are replaced only when their own markup changed; an open data table is
  // never replaced — only the rows whose timestamp or values changed are, so a value change too small
  // to move the chart line still reaches the table, and a tile-only change leaves the table untouched.
  function patch(prev, next) {
    const filtersEl = host.querySelector(`[data-part="filters"]`);
    const headEl = host.querySelector(`[data-part="head"]`);
    if (!filtersEl || !headEl) return false;
    // The filter controls are their own part: a metrics-only refresh (tiles, coverage note) never
    // remounts them, so an open select menu stays open for a keyboard user.
    if (prev.parts.filters !== next.parts.filters) {
      const f = captureFocus();
      filtersEl.innerHTML = next.parts.filters;
      if (f.filter) restoreFocus({ filter: f.filter });
    }
    if (prev.parts.head !== next.parts.head) headEl.innerHTML = next.parts.head;
    // Timestamps are shared across every open table; each table's rows come from the lines the
    // parts already projected, so a poll never re-derives the chart specs.
    let times;
    for (let i = 0; i < next.parts.charts.length; i++) {
      const c = next.parts.charts[i];
      const p = prev.parts.charts[i];
      if (p?.svg !== c.svg) {
        const svgEl = host.querySelector(`[data-svg="${c.id}"]`);
        if (svgEl) svgEl.innerHTML = c.svg;
      }
      // A resize-only redraw (same body) changes no table value: skip the table work entirely.
      if (prev.body === next.body) continue;
      const tbody = host.querySelector(`details[data-chart="${c.id}"] tbody`);
      if (!tbody) continue;
      times ??= { prev: seriesTimes(prev.body), next: seriesTimes(next.body) };
      patchRows(tbody, times.prev, p?.id === c.id ? p.lines : null, times.next, c.lines);
    }
    return true;
  }
  // The filters the DISPLAYED values were loaded with: a failed filter change leaves the select on
  // the new choice while the view still shows these, so the stale notice names them.
  let shownSel = null;
  function setStale(text) {
    const el = host.querySelector?.(`[data-part="stale"]`);
    if (!el) return false;
    if (el.textContent !== text) el.textContent = text; // identical update: no re-announcement
    return true;
  }
  function markStale(msg) {
    const s = shownSel ?? sel;
    const filters = `range ${s.since}, job type ${s.jobType || "all"}, host ${s.host || "all"}`;
    return setStale(`Could not refresh capacity (${msg}); showing the last loaded data (${filters}).`);
  }
  function draw() {
    if (disposed || !body) return;
    const parts = capacityParts(body, width);
    const next = { body, parts };
    if (shown && shown.parts.shape === parts.shape && typeof host.querySelector === "function" && patch(shown, next)) {
      shown = next;
      // The DOM now matches `body` but no full-render key was built for it: clear the key so a
      // later full render is never wrongly deduped against a stale one.
      last = undefined;
      return;
    }
    render(`ok:${partsKey(parts)}`, () => assembleCapacity(body, parts, openTables));
    shown = next;
  }
  async function refresh() {
    const mine = ++seq;
    try {
      const res = await fetchFn(capacityUrl(base, sel), init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      // A 200 with a body that is not a capacity summary (e.g. `null`) is a failed refresh: never
      // replace the last good response with it, so the stale notice and table opens keep using that.
      if (!json || typeof json !== "object" || !Array.isArray(json.series)) throw new Error("malformed capacity response");
      if (mine === seq && !disposed) {
        // Drawing can reject a response (e.g. a malformed hourly point): keep the last rendered
        // response and its filters then, so the stale notice, a resize and a table open all use them.
        const prevBody = body;
        const prevSel = shownSel;
        body = json;
        width = chartWidthFor(host);
        shownSel = { ...sel };
        try {
          draw();
        } catch (err) {
          body = prevBody;
          shownSel = prevSel;
          throw err;
        }
        setStale("");
      }
    } catch (e) {
      if (mine === seq && !disposed) {
        const raw = String(e?.message ?? e);
        const msg = esc(raw);
        // A transient failure keeps the last successful view (and the focus/open tables in it)
        // mounted, announcing that it is stale; the next successful refresh clears the notice.
        if (body && shown && markStale(raw)) return;
        body = null;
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
  // A resize goes through draw(), like a poll: SVGs are patched in place, open tables and focus kept.
  const unobserve = observeChartWidth(host, (w) => {
    width = w;
    draw();
  });
  loop();
  return () => {
    disposed = true;
    seq++; // invalidate in-flight refreshes: a late result never touches a disposed/remounted host
    clearTimeout(timer);
    host.removeEventListener?.("change", onChange);
    host.removeEventListener?.("toggle", onToggle, true);
    unobserve();
  };
}
