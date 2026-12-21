// pages/velocity/host-memory.js — the Velocity capacity section's per-host memory view (issue #1824).
//
// Reads the ONE canonical read, `GET /app/api/capacity/host-memory` (operation `getHostMemory`,
// app/hostMemory.ts — the same one `d8ctl … capacity host-memory` calls), and draws one card per host with
// the shared line-chart module (./chart.js). Sampled concurrent worker RSS is shown APART from the host's
// available/total memory, pressure and swap. A bucket without samples is a gap (null): the chart breaks
// there and nothing is bridged, summed or zero-filled. Estimates, partial coverage, stale/offline hosts
// and missing intervals are labelled.
//
// `renderHostMemory` is pure (no DOM) so it is unit-tested under Node; the module does no DOM work at load.
import { renderChartTable } from "./capacity.js";
import { chartWidthFor, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

const POLL_MS = 30_000;
const DEFAULT_DATA_URL = new URL("../app/api/capacity/host-memory", import.meta.url).href;

export const HOST_MEMORY_RANGES = ["1h", "24h", "7d", "30d"];

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** The request URL for a filter selection. */
export function hostMemoryUrl(base, sel) {
  const u = new URL(base);
  u.searchParams.set("since", sel.since ?? "24h");
  if (sel.host) u.searchParams.set("host", sel.host);
  return u.href;
}

/** Bytes → a short human figure; null stays "—" (missing is never shown as zero). */
export function bytes(v) {
  if (v === null || v === undefined) return "—";
  if (v >= GIB) return `${Math.round((v / GIB) * 10) / 10} GiB`;
  return `${Math.round(v / MIB)} MiB`;
}

function rate(v) {
  return v === null || v === undefined ? "—" : `${Math.round((v / MIB) * 100) / 100} MiB/s`;
}

function age(s) {
  if (s === null || s === undefined) return "never";
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  return `${Math.round((s / 3600) * 10) / 10} h ago`;
}

const gib = (v) => (v === null || v === undefined ? null : Math.round((v / GIB) * 100) / 100);
const mibps = (v) => (v === null || v === undefined ? null : Math.round((v / MIB) * 100) / 100);

function label(t, since) {
  return since === "1h" || since === "24h" ? t.slice(11, 16) : t.slice(5, 13).replace("T", " ");
}

/** One host → its card HTML. Pure. */
export function renderHostCard(h, since, width) {
  const l = h.latest;
  const tile = (name, value, cls = "") => `<div class="tile${cls ? ` ${cls}` : ""}"><div class="tile-value">${esc(value)}</div><div class="tile-label">${esc(name)}</div></div>`;
  const stale = h.status !== "live";
  const status = `<span class="badge host-status-${esc(h.status)}">${esc(h.status)}</span> <span class="muted">last sample ${esc(age(h.latestAgeS))}</span>`;
  const workers = l && l.workerCount !== null ? `${l.workerCount} worker(s)${l.missingWorkerCount ? `, ${l.missingWorkerCount} not measured` : ""}` : "worker count unknown";
  const pressure = l?.pressure ? `${l.pressure}${l.pressureSource ? ` (${l.pressureSource})` : ""}` : "—";
  const tiles = `<div class="capacity-tiles">${[
    tile(stale ? "sampled worker RSS (last known, ≈)" : "sampled worker RSS now (≈)", bytes(h.currentWorkerTreeRssBytes), "highlight"),
    tile(`peak sampled worker RSS (≈)${h.peakAt ? ` at ${h.peakAt.slice(11, 16)} UTC` : ""}`, bytes(h.peakWorkerTreeRssBytes), "highlight"),
    tile("host available / total", `${bytes(l?.availableBytes)} / ${bytes(l?.totalBytes)}`),
    tile("memory pressure", pressure),
    tile("swap used", bytes(l?.swapUsedBytes)),
    tile("swap in / out", `${rate(l?.swapInBytesPerSec)} / ${rate(l?.swapOutBytesPerSec)}`),
  ].join("")}</div>`;
  const notes = [
    `<span>${esc(workers)}.</span>`,
    "<span>Worker RSS is the sum over the live worker process trees at each sample, an estimate (shared pages count once per process).</span>",
    h.partialCoverage ? `<span class="warn">Partial coverage: some worker trees were not measured in this range.</span>` : "",
    h.unknownCoverage ? `<span class="warn">Coverage unknown: some samples did not report how many worker trees were measured.</span>` : "",
    h.missingBuckets > 0 ? `<span class="warn">${esc(h.missingBuckets)} of ${esc(h.series.length)} interval(s) have no samples and are shown as gaps.</span>` : "",
    stale ? `<span class="warn">This host is ${esc(h.status)}: its figures are the last sample, not current.</span>` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const times = h.series.map((p) => label(p.t, since));
  const at = (i) => h.series[i]?.t;
  const charts = [
    ["Sampled concurrent worker RSS (GiB, estimate)", [{ name: "worker RSS (max)", values: h.series.map((p) => gib(p.workerTreeRssBytesMax)), title: (i, v) => `${at(i)}: ${v} GiB` }]],
    ["Host memory (GiB)", [
      { name: "available (min)", values: h.series.map((p) => gib(p.availableBytesMin)), title: (i, v) => `${at(i)}: ${v} GiB available` },
      { name: "total", values: h.series.map((p) => gib(p.totalBytes)), cls: "alt", title: (i, v) => `${at(i)}: ${v} GiB total` },
    ]],
    ["Swap activity (MiB/s)", [
      { name: "swap in (max)", values: h.series.map((p) => mibps(p.swapInBytesPerSecMax)), title: (i, v) => `${at(i)}: ${v} MiB/s in` },
      { name: "swap out (max)", values: h.series.map((p) => mibps(p.swapOutBytesPerSecMax)), cls: "alt", title: (i, v) => `${at(i)}: ${v} MiB/s out` },
    ]],
  ]
    .map(([title, lines], i) => `<section class="capacity-chart"><h4>${esc(title)}</h4>${renderLineChartSvg(times, lines, { label: `${h.host}: ${title}`, width, height: 180, points: times.length <= 60 })}<details class="capacity-table" data-chart="${esc(`${h.host}:${i}`)}"><summary>Data table</summary>${renderChartTable(`${h.host}: ${title}`, h.series.map((p) => p.t), lines, "Interval start (UTC)")}</details></section>`)
    .join("");
  const pressureRow = h.series.some((p) => p.pressure)
    ? `<p class="muted host-memory-pressure" style="overflow-wrap:anywhere;word-break:break-all">Worst pressure per interval: ${h.series
        .map((p) => (p.samples === 0 ? "·" : p.pressure === "critical" ? "C" : p.pressure === "warning" ? "W" : p.pressure === "normal" ? "n" : "?"))
        .join("")} <span>(n normal, W warning, C critical, ? unknown, · no samples)</span></p>`
    : "";
  return `<article class="host-memory-host" data-host="${esc(h.host)}"><h3>${esc(h.host)} ${status}</h3>${tiles}<p class="muted">${notes}</p>${pressureRow}${charts}</article>`;
}

/** Escape a value for a double-quoted CSS attribute selector. */
const CSS_ESCAPE = (v) => String(v).replace(/["\\]/g, "\\$&");

/** The summary → the section HTML. Pure. */
export function renderHostMemory(s, opts = {}) {
  const since = s.since ?? "24h";
  const hosts = s.hosts ?? [];
  const select = (name, value, options, allLabel) =>
    `<label>${esc(name)} <select data-filter="${esc(name)}">${allLabel === null ? "" : `<option value="">${esc(allLabel)}</option>`}${options
      .map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`)
      .join("")}</select></label>`;
  const hostNames = opts.hostNames ?? hosts.map((h) => h.host);
  const filters = `<div class="capacity-filters">${select("range", since, HOST_MEMORY_RANGES, null)}${select("host", opts.host ?? "", hostNames, "all hosts")}</div>`;
  const body = hosts.length
    ? hosts.map((h) => renderHostCard(h, since, opts.width)).join("")
    : `<p class="muted">No host memory samples recorded for this range yet. Worker hosts' supervisors report them (see docs/host-memory.md).</p>`;
  return `<div class="velocity capacity host-memory">${filters}${body}</div>`;
}

/** Mount the polling host-memory section into `host`. Returns a cleanup. */
export function mountHostMemory(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "24h", host: "" };
  let disposed = false;
  let timer;
  let body = null;
  let last = "";
  let seq = 0;
  let hostNames = [];
  let width = chartWidthFor(host);
  // Replacing the markup must not drop keyboard focus off a selector or a data-table summary, nor
  // collapse an opened data table (PR #1827 review): capture both, then restore them by chart id.
  function replace(html) {
    const active = host.ownerDocument?.activeElement;
    const inside = active && host.contains?.(active);
    const key = inside ? active.dataset?.filter : undefined;
    const focusChart = inside && active.tagName === "SUMMARY" ? active.parentElement?.dataset?.chart : undefined;
    const open = [];
    for (const d of host.querySelectorAll?.("details[data-chart]") ?? []) if (d.open && d.dataset?.chart) open.push(d.dataset.chart);
    host.innerHTML = html;
    const details = (id) => host.querySelector?.(`details[data-chart="${CSS_ESCAPE(id)}"]`);
    for (const id of open) {
      const d = details(id);
      if (d) d.open = true;
    }
    if (key) host.querySelector?.(`select[data-filter="${key}"]`)?.focus?.();
    if (focusChart) details(focusChart)?.querySelector?.("summary")?.focus?.();
  }
  function draw() {
    if (disposed || !body) return;
    const html = renderHostMemory(body, { width, host: sel.host, hostNames });
    if (html !== last) {
      last = html;
      replace(html);
    }
  }
  async function refresh() {
    const mine = ++seq;
    try {
      const res = await fetchFn(hostMemoryUrl(base, sel), init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json || typeof json !== "object" || !Array.isArray(json.hosts)) throw new Error("malformed host-memory response");
      if (mine !== seq || disposed) return;
      body = json;
      if (!sel.host) hostNames = json.hosts.map((h) => h.host);
      width = chartWidthFor(host);
      draw();
    } catch (e) {
      if (mine !== seq || disposed) return;
      const msg = esc(String(e?.message ?? e));
      replace((last = `<div class="velocity capacity host-memory"><p class="err">Could not load host memory: ${msg}</p></div>`));
      body = null;
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  const onChange = (ev) => {
    const key = ev?.target?.dataset?.filter;
    if (disposed || !key) return;
    sel[key === "range" ? "since" : key] = ev.target.value;
    refresh();
  };
  host.addEventListener?.("change", onChange);
  const unobserve = observeChartWidth(host, (w) => {
    width = w;
    draw();
  });
  loop();
  return () => {
    disposed = true;
    seq++;
    clearTimeout(timer);
    host.removeEventListener?.("change", onChange);
    unobserve();
  };
}
