// pages/velocity/compute-usage.js — the Velocity tab's Compute Usage section (issue #1559, part of #1551).
//
// Renders the canonical compute read (app/computeUsage.ts, the same one `d8ctl nwf compute …` calls):
// `GET /app/api/compute` (getComputeSummary) for totals, coverage, collection health and the hourly
// series, and `GET /app/api/compute/breakdown` (getComputeBreakdown) for per-dimension rows. It
// renders API values as given — it never scans transcripts and never recomputes totals in the browser
// (sorting a breakdown only reorders the API's rows).
//
// - Unmeasured is not zero: a null figure renders as "—" and an hour with no measured command is a gap.
// - RSS is a per-command OS maximum (max / P95), NOT host or fleet memory consumption.
// - Coverage (how many commands carried a measurement) is shown apart from collection health
//   (freshness, lag, truncation, errors).
// - CPU per delivery is shown ONLY when the API supplies a delivery denominator.
//
// `renderComputeUsage` is pure (no DOM) so it is unit-tested under Node; the module performs no DOM access
// at load.
import { renderChartDisclosure, renderChartTable } from "./capacity.js";
import { chartWidthFor, continuousHours, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

const POLL_MS = 60_000;
// Anchored to this module's OWN url, like ./capacity.js (#279/#467).
const DEFAULT_DATA_URL = new URL("../app/api/compute", import.meta.url).href;

export const RANGES = ["24h", "7d", "30d", "90d"];
export const DIMENSIONS = ["command", "kind", "scope", "repo", "model", "agent", "worker", "stage", "status", "repoSource"];
/** Sortable breakdown columns: [key, header]. */
export const SORT_COLUMNS = [
  ["key", "value"],
  ["commands", "commands"],
  ["coverage", "coverage"],
  ["cpuSeconds", "CPU s"],
  ["cpuSecondsPerCommand", "CPU s / command"],
  ["wallSeconds", "wall s"],
  ["p95RssBytes", "P95 command RSS"],
  ["maxRssBytes", "max command RSS"],
];
const CHART_ID = "compute-cpu";
const CHART_TITLE = "CPU seconds per hour";
/** Collection lag beyond this marks the data stale. */
export const STALE_LAG_MS = 30 * 60_000;

/** The summary and breakdown request URLs for a selection. */
export function computeUrls(base, sel) {
  const s = new URL(base);
  s.searchParams.set("since", sel.since ?? "24h");
  const b = new URL(`${base.replace(/\/$/, "")}/breakdown`);
  b.searchParams.set("since", sel.since ?? "24h");
  b.searchParams.set("by", sel.by ?? "command");
  return { summary: s.href, breakdown: b.href };
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function num(v, digits = 1) {
  if (!isNum(v)) return "—";
  const f = 10 ** digits;
  return String(Math.round(v * f) / f);
}

/** CPU seconds → hours text, or "—" when unmeasured. */
export function cpuHours(seconds) {
  return isNum(seconds) ? `${num(seconds / 3600, 2)} h` : "—";
}

/** Bytes → a MiB/GiB string, or "—" when unmeasured. */
export function bytes(v) {
  if (!isNum(v)) return "—";
  if (v >= 1024 ** 3) return `${num(v / 1024 ** 3, 2)} GiB`;
  return `${num(v / 1024 ** 2, 1)} MiB`;
}

/** A 0..1 coverage → a percentage, or "—" when there were no commands. */
export function pct(c) {
  return isNum(c) ? `${Math.round(c * 100)}%` : "—";
}

/**
 * Collection health → { state, text }. `state` is one of never, error, stale, partial, fresh.
 * Freshness is distinct from measurement coverage.
 */
export function freshness(c) {
  if (!c || c.neverRan) return { state: "never", text: "The compute collector has not run yet; no data is available." };
  const asOf = c.lastPassAt ? ` Last pass ${c.lastPassAt.slice(0, 16).replace("T", " ")} UTC.` : "";
  const lag = isNum(c.lagMs) ? ` Lag ${Math.round(c.lagMs / 60_000)} min.` : " Lag unknown.";
  // A run-level failure can leave `lastError` null (app/computeUsage.ts counts `runs.errored`
  // separately), so both feed the error state.
  const errored = isNum(c.runs?.errored) && c.runs.errored > 0 ? c.runs.errored : 0;
  if (c.lastError || errored) {
    const what = [c.lastError && `Collection error: ${c.lastError}.`, errored && `${errored} collection run(s) failed.`].filter(Boolean).join(" ");
    return { state: "error", text: `${what}${asOf}${lag}` };
  }
  // Incompleteness is reported in BOTH the stale and partial states: a first pass that exhausts its
  // discovery budget leaves lagMs null (stale), and hiding why would make missing runs look merely old.
  const incomplete = !c.complete || c.partial || c.truncated || c.budgetExhausted;
  const why = [c.partial && "partial reads", c.truncated && "truncated reads", c.budgetExhausted && "read budget exhausted", c.runsPending ? `${c.runsPending} run(s) pending` : ""].filter(Boolean).join(", ");
  const incompleteText = incomplete ? ` Data is incomplete${why ? ` (${why})` : ""}.` : "";
  if (!isNum(c.lagMs) || c.lagMs > STALE_LAG_MS) return { state: "stale", text: `Data is stale.${incompleteText}${asOf}${lag}` };
  if (incomplete) return { state: "partial", text: `${incompleteText.trim()}${asOf}${lag}` };
  return { state: "fresh", text: `Data is current.${asOf}${lag}` };
}

/** Sort breakdown groups by a column (nulls last regardless of direction). Pure; does not mutate. */
export function sortGroups(groups, key = "cpuSeconds", dir = "desc") {
  const sign = dir === "asc" ? 1 : -1;
  return [...(groups ?? [])].sort((a, b) => {
    const x = a?.[key];
    const y = b?.[key];
    const xn = x === null || x === undefined;
    const yn = y === null || y === undefined;
    if (xn || yn) return xn === yn ? 0 : xn ? 1 : -1;
    if (typeof x === "string" || typeof y === "string") return sign * String(x).localeCompare(String(y));
    return sign * (x - y);
  });
}

function select(name, label, value, options) {
  const opts = options.map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`).join("");
  return `<label>${esc(label)} <select data-filter="${esc(name)}" aria-label="Compute ${esc(label)}">${opts}</select></label>`;
}

const tile = (label, value, cls = "") => `<div class="tile${cls ? ` ${cls}` : ""}"><div class="tile-value">${esc(value)}</div><div class="tile-label">${esc(label)}</div></div>`;

function breakdownTable(b, sort) {
  if (!b) return `<section class="compute-breakdown"><p class="muted">Breakdown unavailable.</p></section>`;
  if (b.available === false) return `<section class="compute-breakdown"><p class="muted">${esc(`Breakdown by ${b.by} is not recorded yet.`)}</p></section>`;
  const groups = b.groups ?? [];
  if (!groups.length) return `<section class="compute-breakdown"><p class="muted">${esc(`No commands to break down by ${b.by} in this range.`)}</p></section>`;
  const head = SORT_COLUMNS.map(([k, h]) => {
    const active = sort.key === k;
    const aria = active ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
    return `<th scope="col" aria-sort="${aria}"><button type="button" data-sort="${esc(k)}">${esc(h)}${active ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}</button></th>`;
  }).join("");
  const rows = sortGroups(groups, sort.key, sort.dir)
    .map(
      (g) =>
        `<tr><th scope="row">${esc(g.key)}</th><td>${esc(g.commands)}</td><td>${esc(pct(g.coverage))}</td><td>${esc(num(g.cpuSeconds))}</td><td>${esc(num(g.cpuSecondsPerCommand, 3))}</td><td>${esc(num(g.wallSeconds))}</td><td>${esc(bytes(g.p95RssBytes))}</td><td>${esc(bytes(g.maxRssBytes))}</td></tr>`,
    )
    .join("");
  return `<section class="compute-breakdown quota-table"><table><caption>${esc(`Compute by ${b.by}`)}</caption><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></section>`;
}

function hourLabel(t, since) {
  return since === "24h" ? `${t.slice(11, 13)}:00` : t.slice(5, 10);
}

/**
 * The summary (+ optional breakdown) → the Compute Usage section HTML. Pure.
 * @param {any} s the getComputeSummary body
 * @param {any} [b] the getComputeBreakdown body
 * @param {{ width?: number, since?: string, by?: string, sort?: { key: string, dir: "asc"|"desc" }, tableOpen?: boolean }} [opts]
 */
export function renderComputeUsage(s, b, opts = {}) {
  const since = opts.since ?? s?.since ?? "24h";
  const by = opts.by ?? b?.by ?? "command";
  const sort = opts.sort ?? { key: "cpuSeconds", dir: "desc" };
  const filters = `<div class="capacity-filters">${select("range", "range", since, RANGES)}${select("by", "breakdown", by, DIMENSIONS)}</div>`;
  // Cached data for a different range/breakdown than the live selection (a redraw while the new
  // fetch is pending) is never shown as current: hide the figures until the matching data lands.
  if ((s?.since && s.since !== since) || (b?.by && b.by !== by)) {
    return `<div class="velocity capacity compute">${filters}<p class="muted compute-loading" data-state="loading">${esc(`Loading compute usage for ${since}…`)}</p></div>`;
  }
  const t = s?.totals ?? {};
  const fresh = freshness(s?.collection);
  const tiles = [
    tile("CPU hours", cpuHours(t.cpuSeconds)),
    tile("P95 command RSS (per command, not host)", bytes(t.p95RssBytes)),
    tile("measurement coverage", pct(t.coverage), isNum(t.coverage) && t.coverage < 1 ? "highlight" : ""),
    tile("commands", String(t.commands ?? 0)),
    tile("CPU s / command", num(t.cpuSecondsPerCommand, 3)),
  ];
  // CPU per delivery only when the API supplies the delivery denominator (never derived here).
  if (isNum(t.cpuSecondsPerDelivery)) tiles.push(tile("CPU s / delivery", num(t.cpuSecondsPerDelivery)));
  const tileHtml = `<div class="capacity-tiles">${tiles.join("")}</div>`;
  const unmeasured = (t.commands ?? 0) - (t.measured ?? 0);
  const coverage =
    (t.commands ?? 0) === 0
      ? `<p class="muted coverage">No commands recorded in this range.</p>`
      : `<p class="muted coverage">${esc(`${t.measured ?? 0} of ${t.commands} command(s) measured (${pct(t.coverage)}). ${unmeasured} unmeasured command(s) are excluded from CPU and RSS figures — unmeasured is unknown, not zero. RSS is each command's own peak, not host memory use.`)}</p>`;
  // Visible only: the announcement is the persistent live region `mountComputeUsage` updates in place.
  const health = `<p class="compute-freshness ${fresh.state === "fresh" ? "muted" : "err"}" data-state="${esc(fresh.state)}">${esc(fresh.text)}</p>`;
  const series = s?.series ?? [];
  // One predicate for "this hour has measured compute": the API emits `cpuSeconds: 0` for an
  // empty hour, so a numeric value alone is not evidence of measurement.
  const measuredHour = (p) => Boolean(p) && isNum(p.cpuSeconds) && (p.measured ?? 0) > 0;
  const hasMeasured = series.some(measuredHour);
  let chart;
  if (!series.length || !hasMeasured) {
    chart = `<p class="muted">No measured compute for this range yet.</p>`;
  } else {
    const axis = continuousHours(series);
    const labels = axis.times.map((x) => hourLabel(x, since));
    // An hour with no measured command is a gap, not zero spend.
    const values = axis.rows.map((p) => (measuredHour(p) ? p.cpuSeconds : null));
    chart = `<section class="capacity-chart"><h3>CPU seconds per hour</h3>${renderLineChartSvg(
      labels,
      [{ name: "CPU s", values, title: (i, v) => `${axis.times[i]}: ${v} CPU s over ${axis.rows[i]?.measured ?? 0} measured of ${axis.rows[i]?.commands ?? 0} command(s)` }],
      { label: "CPU seconds per hour", width: opts.width, height: 220, points: axis.times.length <= 48 },
    )}${renderChartDisclosure(CHART_ID, CHART_TITLE, opts.tableOpen ? renderChartTable(CHART_TITLE, axis.times, [{ name: "CPU s", values }]) : "", Boolean(opts.tableOpen))}</section>`;
  }
  return `<div class="velocity capacity compute">${filters}${health}${tileHtml}${coverage}${chart}${breakdownTable(b, sort)}</div>`;
}

/** Mount the polling Compute Usage section into `host` (same lifecycle as ./github-quota.js). */
export function mountComputeUsage(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "24h", by: "command" };
  const sort = { key: "cpuSeconds", dir: "desc" };
  let disposed = false;
  let timer;
  let last;
  let seq = 0;
  let lastBody = null;
  let tableOpen = false;
  // The in-flight refresh's controller: a newer refresh (filter change / poll) or dispose aborts it,
  // so a superseded request never keeps running and never lands after teardown.
  let inflight = null;
  // An EMPTY live region mounted once and updated in place, so every freshness / error transition
  // is announced (a region recreated already populated may not be read out) — as ./capacity.js.
  host.innerHTML = `<p class="visually-hidden" data-part="status" role="status"></p><div data-part="body" tabindex="-1"></div>`;
  const body = host.querySelector?.(`[data-part="body"]`) ?? host;
  function announce(text) {
    if (disposed) return;
    const el = host.querySelector?.(`[data-part="status"]`);
    if (el && el.textContent !== text) el.textContent = text;
  }
  function render(html) {
    if (disposed || html === last) return;
    last = html;
    const active = host.ownerDocument?.activeElement;
    const focused = active && host.contains?.(active) ? (active.dataset?.filter ? `[data-filter="${active.dataset.filter}"]` : active.dataset?.sort ? `[data-sort="${active.dataset.sort}"]` : active.tagName === "SUMMARY" ? `details[data-chart="${CHART_ID}"] > summary` : undefined) : undefined;
    body.innerHTML = html;
    if (focused) (host.querySelector?.(focused) ?? body).focus?.();
  }
  const draw = (width = chartWidthFor(host)) => {
    if (disposed || !lastBody) return;
    // The browser flips `details.open` before its queued `toggle` event runs: read the live state
    // so a refresh landing in between never reverses the user's open/close (as ./capacity.js).
    const mounted = host.querySelector?.(`details[data-chart="${CHART_ID}"]`);
    if (mounted) tableOpen = Boolean(mounted.open);
    const stale = (lastBody.summary?.since && lastBody.summary.since !== sel.since) || (lastBody.breakdown?.by && lastBody.breakdown.by !== sel.by);
    announce(stale ? `Loading compute usage for ${sel.since}…` : freshness(lastBody.summary?.collection).text);
    render(renderComputeUsage(lastBody.summary, lastBody.breakdown, { width, since: sel.since, by: sel.by, sort, tableOpen }));
  };
  async function getJson(url, signal) {
    const res = await fetchFn(url, { ...init, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  async function refresh() {
    if (disposed) return;
    const mine = ++seq;
    inflight?.abort();
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    inflight = ctl;
    try {
      const urls = computeUrls(base, sel);
      const [summary, breakdown] = await Promise.all([getJson(urls.summary, ctl?.signal), getJson(urls.breakdown, ctl?.signal)]);
      if (disposed) return;
      if (mine === seq) {
        lastBody = { summary, breakdown };
        draw();
      }
    } catch (e) {
      // A superseded or disposed request is not a load failure.
      const superseded = disposed || mine !== seq || ctl?.signal.aborted;
      // Abort the sibling request of a partial Promise.all failure so it is not left orphaned.
      ctl?.abort();
      if (superseded) return;
      if (mine === seq) lastBody = null;
      if (mine === seq) announce(`Could not load compute usage: ${e?.message ?? e}`);
      if (mine === seq) render(`<div class="velocity capacity compute"><p class="err">Could not load compute usage: ${esc(e?.message ?? e)}</p></div>`);
    } finally {
      if (inflight === ctl) inflight = null;
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  const onChange = (ev) => {
    const key = ev?.target?.dataset?.filter;
    if (!key) return;
    sel[key === "range" ? "since" : key] = ev.target.value;
    draw();
    refresh();
  };
  const onClick = (ev) => {
    const btn = ev?.target?.closest?.("[data-sort]") ?? ev?.target;
    const key = btn?.dataset?.sort;
    if (!key) return;
    if (sort.key === key) sort.dir = sort.dir === "asc" ? "desc" : "asc";
    else Object.assign(sort, { key, dir: key === "key" ? "asc" : "desc" });
    draw();
  };
  // `toggle` does not bubble: capture it so opening the data-table disclosure fills its rows and the
  // open state survives every redraw.
  const onToggle = (ev) => {
    if (ev?.target?.dataset?.chart !== CHART_ID || ev.target.open === tableOpen) return;
    tableOpen = ev.target.open;
    draw();
  };
  host.addEventListener?.("change", onChange);
  host.addEventListener?.("click", onClick);
  host.addEventListener?.("toggle", onToggle, true);
  const unobserve = observeChartWidth(host, (width) => draw(width));
  loop();
  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    inflight?.abort();
    inflight = null;
    host.removeEventListener?.("change", onChange);
    host.removeEventListener?.("click", onClick);
    host.removeEventListener?.("toggle", onToggle, true);
    unobserve();
  };
}
