// pages/velocity/compute-usage.js — the Velocity tab's Compute Usage section (issue #1559).
//
// Sits alongside Capacity and GitHub quota. It renders the ONE canonical compute read
// (app/computeUsage.ts — the same doors `d8ctl … compute summary|breakdown` call):
// `GET /app/api/compute` (getComputeSummary) for totals, the hourly series and collection health, and
// `GET /app/api/compute/breakdown?by=…` (getComputeBreakdown) for the per-dimension groups. CPU per
// delivery comes from `GET /app/api/compute/deliveries` (getComputeDeliveries, issue #1558) and is
// shown ONLY when that read supplies a delivery denominator.
//
// Every figure is a canonical API value: the browser never scans transcripts nor recomputes totals
// (sorting the breakdown rows is a presentation-only reorder). Unmeasured is unknown, never zero; RSS
// is a per-command OS maximum, never host or fleet memory; measurement coverage is shown apart from
// collection health (lag, truncation, errors).
//
// Row-link hook (for #1560's drill-down): every breakdown row carries `data-compute-row`,
// `data-dimension` and `data-key`, and `opts.rowHref(dimension, key)` — when supplied — turns the
// row's key into a link. The render functions are pure (no DOM); the module does no DOM access at load.
import { chartWidthFor, continuousHours, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

const POLL_MS = 60_000;
// Anchored to this module's OWN url, like ./capacity.js (#279/#467).
const DEFAULT_DATA_URL = new URL("../app/api/compute", import.meta.url).href;

export const RANGES = ["24h", "7d", "30d", "90d"];
/** The breakdown dimensions the API serves (getComputeBreakdown `by`). */
export const DIMENSIONS = ["command", "kind", "scope", "repo", "model", "agent", "worker", "stage", "status"];
/** Sortable breakdown columns → the canonical group field they order by. */
export const SORT_KEYS = ["key", "commands", "coverage", "cpuSeconds", "wallSeconds", "cpuSecondsPerCommand", "p95RssBytes", "maxRssBytes"];
/** Collection lag beyond which the data is flagged stale. */
export const STALE_LAG_MS = 15 * 60_000;

/** The summary / breakdown / deliveries URLs for a selection. */
export function computeUsageUrls(base, sel) {
  const since = sel.since ?? "24h";
  const summary = new URL(base);
  summary.searchParams.set("since", since);
  const breakdown = new URL(`${base.replace(/\/$/, "")}/breakdown`);
  breakdown.searchParams.set("since", since);
  breakdown.searchParams.set("by", sel.by ?? "command");
  const deliveries = new URL(`${base.replace(/\/$/, "")}/deliveries`);
  deliveries.searchParams.set("since", since);
  return { summary: summary.href, breakdown: breakdown.href, deliveries: deliveries.href };
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** CPU seconds → hours text; null/absent is "unknown" (unmeasured is not zero). */
export function cpuHoursText(sec) {
  if (!isNum(sec)) return "unknown";
  const h = sec / 3600;
  return h >= 10 ? `${h.toFixed(1)} h` : h >= 0.01 ? `${h.toFixed(2)} h` : `${Math.round(sec * 10) / 10} s`;
}

/** Seconds → short text; null is "unknown". */
export function secondsText(sec) {
  if (!isNum(sec)) return "unknown";
  return sec >= 60 ? `${(sec / 60).toFixed(1)} min` : `${Math.round(sec * 100) / 100} s`;
}

/** Bytes → MiB/GiB text; null is "unknown". */
export function bytesText(b) {
  if (!isNum(b)) return "unknown";
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GiB`;
  return `${(b / 1024 ** 2).toFixed(1)} MiB`;
}

/** Coverage fraction → percent; null (no commands) is "—". */
export function coveragePct(c) {
  return isNum(c) ? `${Math.round(c * 1000) / 10}%` : "—";
}

/** The measurement-coverage statement (distinct from collection health). */
export function coverageText(t) {
  if (!t || !t.commands) return "No commands recorded in this range.";
  const st = t.byMeasurementState ?? {};
  const gaps = ["absent", "unknown_version", "malformed"].filter((k) => st[k]).map((k) => `${st[k]} ${k.replace("_", " ")}`);
  const zero = t.measured === 0 ? " Nothing was measured: CPU and RSS are unknown, not zero." : "";
  return `Measurement coverage ${coveragePct(t.coverage)}: ${t.measured} of ${t.commands} command(s) measured${gaps.length ? ` (unmeasured: ${gaps.join(", ")})` : ""}. Unmeasured commands are unknown, not zero.${zero}`;
}

/** Collection freshness → { stale, text }. Lag, truncation and errors are collection health, not coverage. */
export function freshness(c) {
  if (!c || c.neverRan) return { stale: true, text: "Collection has not run yet — no data is available." };
  const parts = [];
  const lag = isNum(c.lagMs) ? c.lagMs : null;
  const stale = lag === null || lag > STALE_LAG_MS || !!c.lastError;
  parts.push(`Last collected ${c.lastPassAt ? `${String(c.lastPassAt).slice(0, 16).replace("T", " ")} UTC` : "never"}`);
  parts.push(lag === null ? "lag unknown" : `lag ${secondsText(lag / 1000)}`);
  if (c.truncated) parts.push("reads truncated (partial or budget exhausted) — totals may be incomplete");
  if (c.runsPending) parts.push(`${c.runsPending} run(s) pending`);
  if (c.lastError) parts.push(`last error: ${c.lastError}`);
  if (c.complete) parts.push("collection complete");
  return { stale, text: `${stale ? "Stale: " : ""}${parts.join(" · ")}.` };
}

function select(name, value, options, label = name) {
  const opts = options.map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`).join("");
  return `<label>${esc(label)} <select data-filter="${esc(name)}" aria-label="${esc(label)}">${opts}</select></label>`;
}

const tile = (label, value, cls = "") => `<div class="tile${cls ? ` ${cls}` : ""}"><div class="tile-value">${esc(value)}</div><div class="tile-label">${esc(label)}</div></div>`;

/** CPU per delivery tile, ONLY when the deliveries read supplies a denominator. */
export function perDeliveryTile(d) {
  const c = d?.perMergedPr;
  if (!c || !isNum(c.completed) || c.completed <= 0 || !isNum(c.measured) || c.measured <= 0 || !isNum(c.cpuUsPer)) return "";
  return tile(`CPU per merged PR (${c.measured} measured of ${c.completed} merged)`, cpuHoursText(c.cpuUsPer / 1e6));
}

/** Sort breakdown groups by a canonical field (presentation-only; nulls last). Pure. */
export function sortGroups(groups, sort = { key: "cpuSeconds", dir: "desc" }) {
  const key = SORT_KEYS.includes(sort.key) ? sort.key : "cpuSeconds";
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...(groups ?? [])].sort((a, b) => {
    const x = a[key];
    const y = b[key];
    if (key === "key") return sign * String(x).localeCompare(String(y));
    if (!isNum(x) && !isNum(y)) return String(a.key).localeCompare(String(b.key));
    if (!isNum(x)) return 1;
    if (!isNum(y)) return -1;
    return sign * (x - y) || String(a.key).localeCompare(String(b.key));
  });
}

const COLS = [
  ["key", "Key"],
  ["commands", "Commands"],
  ["coverage", "Coverage"],
  ["cpuSeconds", "CPU"],
  ["wallSeconds", "Wall"],
  ["cpuSecondsPerCommand", "CPU / command"],
  ["p95RssBytes", "P95 command RSS"],
  ["maxRssBytes", "Max command RSS"],
];

/** The breakdown table with sortable headers and the stable row-link hook. Pure. */
export function renderBreakdown(b, sort = { key: "cpuSeconds", dir: "desc" }, opts = {}) {
  const by = b?.by ?? "command";
  const groups = sortGroups(b?.groups, sort);
  const head = COLS.map(([k, label]) => {
    const active = sort.key === k;
    const aria = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    return `<th scope="col" aria-sort="${aria}"><button type="button" data-sort="${esc(k)}">${esc(label)}${active ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}</button></th>`;
  }).join("");
  if (!groups.length) return `<section class="quota-table compute-breakdown"><h3>${esc(`By ${by}`)}</h3><p class="muted">No commands in this range.</p></section>`;
  const rows = groups
    .map((g) => {
      const href = typeof opts.rowHref === "function" ? opts.rowHref(by, g.key) : null;
      const keyCell = href ? `<a href="${esc(href)}">${esc(g.key)}</a>` : esc(g.key);
      return `<tr data-compute-row data-dimension="${esc(by)}" data-key="${esc(g.key)}"><th scope="row">${keyCell}</th><td>${esc(g.commands)}</td><td>${esc(coveragePct(g.coverage))}</td><td>${esc(cpuHoursText(g.cpuSeconds))}</td><td>${esc(secondsText(g.wallSeconds))}</td><td>${esc(secondsText(g.cpuSecondsPerCommand))}</td><td>${esc(bytesText(g.p95RssBytes))}</td><td>${esc(bytesText(g.maxRssBytes))}</td></tr>`;
    })
    .join("");
  return `<section class="quota-table compute-breakdown"><h3>${esc(`By ${by}`)}</h3><table><caption>Compute by ${esc(by)} (RSS is a per-command OS maximum, not host memory)</caption><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></section>`;
}

function hourLabel(t, since) {
  return since === "24h" ? `${t.slice(11, 13)}:00` : t.slice(5, 10);
}

/**
 * Summary (+ breakdown, + optional deliveries) → the Compute Usage section HTML. Pure.
 * @param {any} s getComputeSummary body
 * @param {any} [b] getComputeBreakdown body
 * The hourly disclosure carries NO rows while closed (a 90-day range is ~2k rows): pass
 * `opts.tableOpen` to render it open and populated (same lifecycle as ./capacity.js).
 * @param {{ width?: number, deliveries?: any, sort?: {key: string, dir: string}, by?: string, tableOpen?: boolean, rowHref?: (dim: string, key: string) => string | null }} [opts]
 */
export function renderComputeUsage(s, b, opts = {}) {
  const since = s?.since ?? "24h";
  const by = b?.by ?? opts.by ?? "command";
  const filters = `<div class="capacity-filters">${select("range", since, RANGES)}${select("by", by, DIMENSIONS, "breakdown")}</div>`;
  const t = s?.totals ?? {};
  const fresh = freshness(s?.collection);
  const tiles = `<div class="capacity-tiles">${[
    tile("CPU hours (measured)", cpuHoursText(t.cpuSeconds)),
    tile("P95 command RSS (per command, not host)", bytesText(t.p95RssBytes)),
    tile("Max command RSS (per command, not host)", bytesText(t.maxRssBytes)),
    tile("Measurement coverage", coveragePct(t.coverage), isNum(t.coverage) && t.coverage < 1 ? "highlight" : ""),
    tile("Commands", String(t.commands ?? 0)),
    perDeliveryTile(opts.deliveries),
  ].join("")}</div>`;
  const notes = `<p class="muted coverage">${esc(coverageText(t))}</p><p class="${fresh.stale ? "err" : "muted"} freshness" role="status">${esc(fresh.text)}</p>`;
  const series = s?.series ?? [];
  const breakdown = renderBreakdown(b, opts.sort, opts);
  if (!t.commands || !series.length) {
    return `<div class="velocity capacity compute-usage">${filters}${tiles}${notes}<p class="muted">No compute usage recorded for this range yet.</p>${breakdown}</div>`;
  }
  const axis = continuousHours(series);
  const labels = axis.times.map((x) => hourLabel(x, since));
  // An hour with commands but nothing measured is a gap (null), never a zero.
  const cpuH = axis.rows.map((p) => (p && isNum(p.cpuSeconds) ? Math.round((p.cpuSeconds / 3600) * 1e4) / 1e4 : null));
  const chart = `<section class="capacity-chart"><h3>CPU hours per hour</h3>${renderLineChartSvg(
    labels,
    [{ name: "CPU hours", values: cpuH, title: (i, v) => `${axis.times[i]}: ${v} CPU h · ${axis.rows[i]?.measured ?? 0} of ${axis.rows[i]?.commands ?? 0} measured` }],
    { label: "Measured CPU hours per hour", width: opts.width, height: 220, points: axis.times.length <= 48 },
  )}</section>`;
  const tableHtml = !opts.tableOpen ? "" : `<table><caption>Measured CPU per hour</caption><thead><tr><th scope="col">Hour (UTC)</th><th scope="col">Commands</th><th scope="col">Measured</th><th scope="col">CPU</th><th scope="col">Max command RSS</th></tr></thead><tbody>${series
    .map((p) => `<tr><th scope="row">${esc(String(p.t).slice(0, 13).replace("T", " "))}:00</th><td>${esc(p.commands)}</td><td>${esc(p.measured)}</td><td>${esc(p.commands ? secondsText(p.cpuSeconds) : "—")}</td><td>${esc(p.commands ? bytesText(p.maxRssBytes) : "—")}</td></tr>`)
    .join("")}</tbody></table>`;
  const table = `<details class="velocity-table"${opts.tableOpen ? " open" : ""}><summary>Hourly expenditure</summary>${tableHtml}</details>`;
  return `<div class="velocity capacity compute-usage">${filters}${tiles}${notes}${chart}${table}${breakdown}</div>`;
}

/** Mount the polling Compute Usage section into `host` (same lifecycle as ./github-quota.js). */
export function mountComputeUsage(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "24h", by: "command" };
  let sort = { key: "cpuSeconds", dir: "desc" };
  let disposed = false;
  let timer;
  let last;
  let seq = 0;
  let lastData = null;
  let tableOpen = false;
  let lastWidth;
  // The browser flips `details.open` before delivering its queued `toggle`: read the mounted
  // disclosure's live state before every redraw so a refresh/resize never reverts the user's choice.
  function syncOpen() {
    const d = host.querySelector?.("details.velocity-table");
    if (d) tableOpen = !!d.open;
  }
  const draw = (width) => {
    lastWidth = width;
    syncOpen();
    return lastData ? renderComputeUsage(lastData.s, lastData.b, { width, deliveries: lastData.d, sort, by: sel.by, tableOpen, rowHref: opts.rowHref }) : null;
  };
  function render(html) {
    if (disposed || html === null || html === last) return;
    last = html;
    const active = host.ownerDocument?.activeElement;
    const inside = active && host.contains?.(active);
    const filter = inside ? active.dataset?.filter : undefined;
    const sortKey = inside ? active.dataset?.sort : undefined;
    // The disclosure's <summary> has no data-* hook, so recognise it structurally.
    const summaryFocused = !!inside && String(active.tagName ?? "").toUpperCase() === "SUMMARY";
    // A focused breakdown drill-down link (opts.rowHref): remember its row identity.
    const row = inside && String(active.tagName ?? "").toUpperCase() === "A" ? active.closest?.("[data-compute-row]") : null;
    const rowId = row ? { dimension: row.dataset?.dimension, key: row.dataset?.key } : null;
    host.innerHTML = html;
    if (rowId) {
      const rows = [...(host.querySelectorAll?.("[data-compute-row]") ?? [])];
      const match = rows.find((r) => r.dataset?.dimension === rowId.dimension && r.dataset?.key === rowId.key);
      // The row vanished (range/dimension changed): fall back to the range selector, never <body>.
      (match?.querySelector?.("a") ?? host.querySelector?.('[data-filter="range"]'))?.focus?.();
    }
    if (filter) host.querySelector?.(`[data-filter="${filter}"]`)?.focus?.();
    if (sortKey) host.querySelector?.(`[data-sort="${sortKey}"]`)?.focus?.();
    if (summaryFocused) {
      // Keep the keyboard position; if the disclosure is gone (e.g. an empty range), fall back
      // to the range selector rather than dropping focus to <body>.
      const target = host.querySelector?.(".velocity-table > summary") ?? host.querySelector?.('[data-filter="range"]');
      target?.focus?.();
    }
  }
  async function getJson(url) {
    const res = await fetchFn(url, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  async function refresh() {
    const mine = ++seq;
    const urls = computeUsageUrls(base, sel);
    try {
      const [s, b, d] = await Promise.all([
        getJson(urls.summary),
        getJson(urls.breakdown),
        // The delivery denominator is optional: without it the per-delivery tile is simply omitted.
        getJson(urls.deliveries).catch(() => null),
      ]);
      if (mine !== seq) return;
      lastData = { s, b, d };
      render(draw(chartWidthFor(host)));
    } catch (e) {
      if (mine !== seq) return;
      // Drop the cached body so a resize can't redraw stale data over the error.
      lastData = null;
      render(`<div class="velocity capacity compute-usage"><p class="err" role="alert">Could not load compute usage: ${esc(e?.message ?? e)}</p></div>`);
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  function onChange(ev) {
    const key = ev?.target?.dataset?.filter;
    if (!key) return;
    sel[key === "range" ? "since" : key] = ev.target.value;
    refresh();
  }
  function onClick(ev) {
    const btn = ev?.target?.closest?.("[data-sort]");
    const k = btn?.dataset?.sort;
    if (!k || !SORT_KEYS.includes(k)) return;
    sort = { key: k, dir: sort.key === k && sort.dir === "desc" ? "asc" : "desc" };
    render(draw(chartWidthFor(host)));
  }
  // `toggle` does not bubble: listen in the capture phase. Populate the hourly table only when open.
  function onToggle(ev) {
    const d = ev?.target;
    if (!d?.classList?.contains?.("velocity-table")) return;
    if (!!d.open === tableOpen) return;
    tableOpen = !!d.open;
    render(draw(lastWidth ?? chartWidthFor(host)));
  }
  host.addEventListener?.("change", onChange);
  host.addEventListener?.("click", onClick);
  host.addEventListener?.("toggle", onToggle, true);
  const unobserve = observeChartWidth(host, (width) => render(draw(width)));
  loop();
  return () => {
    disposed = true;
    clearTimeout(timer);
    host.removeEventListener?.("change", onChange);
    host.removeEventListener?.("click", onClick);
    host.removeEventListener?.("toggle", onToggle, true);
    unobserve();
  };
}
