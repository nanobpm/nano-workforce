// pages/velocity/github-quota.js — the Velocity tab's GitHub quota section (issue #1345).
//
// Reads the ONE canonical read, `GET /app/api/github-usage` (operation `getGithubUsage`,
// app/githubUsage.ts — the same one `d8ctl … github-usage` calls), and draws the pool's spend split
// into nwf / agents / unattributed with the shared line-chart module (./chart.js). Every figure states
// the time it covers: unsampled time is unknown, not zero spend.
//
// `renderGithubQuota` is pure (no DOM) so it is unit-tested under Node; the module performs no DOM
// access at load.
import { chartWidthFor, continuousHours, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

const POLL_MS = 60_000;
// Anchored to this module's OWN url, like ./capacity.js (#279/#467).
const DEFAULT_DATA_URL = new URL("../app/api/github-usage", import.meta.url).href;

export const RANGES = ["24h", "7d", "30d", "90d"];

/** The request URL for a filter selection. */
export function githubQuotaUrl(base, sel) {
  const u = new URL(base);
  u.searchParams.set("since", sel.since ?? "24h");
  if (sel.pool) u.searchParams.set("pool", sel.pool);
  return u.href;
}

function num(v) {
  if (v === null || v === undefined) return "—";
  return String(Math.round(v * 10) / 10);
}

function hourLabel(t, since) {
  return since === "24h" ? `${t.slice(11, 13)}:00` : t.slice(5, 10);
}

function select(name, value, options) {
  const opts = options.map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`).join("");
  return `<label>${esc(name)} <select data-filter="${esc(name)}">${opts}</select></label>`;
}

/** The share of `part` in `whole` as a percentage string, or "—". */
function share(part, whole) {
  return whole ? `${Math.round((part / whole) * 100)}%` : "—";
}

/** The coverage statement: how much of the range the pool samples cover. */
export function coverageText(c) {
  if (!c || !c.rangeMinutes) return "No coverage.";
  const pctCovered = Math.round((c.sampledMinutes / c.rangeMinutes) * 100);
  const since = c.firstSampleAt ? ` since ${c.firstSampleAt.slice(0, 16).replace("T", " ")} UTC` : "";
  return `Pool samples cover ${pctCovered}% of this range${since}. Unsampled time is unknown, not zero.`;
}

function table(title, rows) {
  if (!rows?.length) return `<section class="quota-table"><h3>${esc(title)}</h3><p class="muted">None.</p></section>`;
  const body = rows
    .map((r) => `<tr><td>${esc(r.key)}</td><td>${esc(r.calls)}</td><td>${esc(num(r.cost))}</td><td>${esc(r.uncostedCalls)}</td><td>${esc(r.rateLimitedCalls)}</td></tr>`)
    .join("");
  return `<section class="quota-table"><h3>${esc(title)}</h3><table><thead><tr><th>key</th><th>calls</th><th>points</th><th>uncosted</th><th>rate limited</th></tr></thead><tbody>${body}</tbody></table></section>`;
}

/**
 * The summary → the GitHub quota section HTML (filters, tiles, chart, breakdowns, alerts). Pure.
 * @param {any} s the getGithubUsage body
 * @param {{ width?: number }} [opts] chart width (the container's measured width, issue #1340)
 */
export function renderGithubQuota(s, opts = {}) {
  const since = s.since ?? "24h";
  const pools = s.pools?.length ? s.pools : [s.pool ?? "graphql"];
  const filters = `<div class="capacity-filters">${select("range", since, RANGES)}${select("pool", s.pool ?? "graphql", pools)}</div>`;
  const t = s.totals ?? {};
  const attributed = (t.nwf ?? 0) + (t.agent ?? 0);
  const tile = (label, value, cls = "") => `<div class="tile${cls ? ` ${cls}` : ""}"><div class="tile-value">${esc(value)}</div><div class="tile-label">${esc(label)}</div></div>`;
  const tiles = `<div class="capacity-tiles">${[
    tile("pool points used", num(t.used)),
    tile(`nwf (${share(t.nwf ?? 0, t.used)})`, num(t.nwf)),
    tile(`agents (${share(t.agent ?? 0, t.used)})`, num(t.agent)),
    tile(`unattributed (${share(t.unattributed ?? 0, t.used)})`, num(t.unattributed), "highlight"),
    tile("attributed points", num(attributed)),
    tile("uncosted calls", String(t.uncostedCalls ?? 0)),
  ].join("")}</div>`;
  const coverage = `<p class="muted coverage">${esc(coverageText(s.coverage))} Attributed spend counts only costed calls; ${esc(t.uncostedCalls ?? 0)} of ${esc(t.calls ?? 0)} call(s) hid their cost.</p>`;
  const alerts = (s.alerts ?? []).length
    ? `<section class="quota-alerts"><h3>Exhausted / rate-limited hours</h3><ul>${s.alerts
        .map((a) => `<li class="err">${esc(a.t)} · ${esc(a.pool)}${a.exhausted ? " · hit 0 remaining" : ""}${a.rateLimitedCalls ? ` · ${esc(a.rateLimitedCalls)} rate-limited call(s)` : ""}</li>`)
        .join("")}</ul></section>`
    : "";
  const series = s.series ?? [];
  const b = s.breakdown ?? {};
  const tables = [
    table("Top spenders", s.topSpenders),
    table("nwf by site", b.nwfBySite),
    table("Agents by command", b.agentByCommand),
    table("Agents by job type", b.agentByJobType),
    table("Agents by host", b.agentByHost),
  ].join("");
  if (!series.length) {
    return `<div class="velocity capacity github-quota">${filters}${tiles}${coverage}<p class="muted">No GitHub quota samples recorded for this range yet.</p>${alerts}${tables}</div>`;
  }
  const axis = continuousHours(series);
  const labels = axis.times.map((t) => hourLabel(t, since));
  const at = (i) => axis.times[i];
  // An hour with no pool coverage (missing, or `used` null) is a gap: EVERY line breaks there
  // (#1377/#1410) — attributed spend is only charted against the sampled burn it is compared with.
  const col = (f) => axis.rows.map((p) => (p && p.used !== null && p.used !== undefined ? f(p) : null));
  const chart = `<section class="capacity-chart"><h3>${esc(`${s.pool} points per hour`)}</h3>${renderLineChartSvg(
    labels,
    [
      { name: "pool used", values: col((p) => p.used), title: (i, v) => `${at(i)}: ${v} used of ${axis.rows[i]?.limit ?? "?"}` },
      { name: "nwf", values: col((p) => p.nwf), cls: "alt", title: (i, v) => `${at(i)}: nwf ${v}` },
      { name: "agents", values: col((p) => p.agent), cls: "alt2", title: (i, v) => `${at(i)}: agents ${v}` },
      { name: "unattributed", values: col((p) => p.unattributed), cls: "highlight", title: (i, v) => `${at(i)}: unattributed ${v}` },
      // The pool limit is its own series (issue #1345): visible even when point markers are off.
      { name: "limit", values: col((p) => p.limit), cls: "limit", title: (i, v) => `${at(i)}: limit ${v}` },
    ],
    { label: `${s.pool} points per hour`, width: opts.width, height: 240, points: axis.times.length <= 48 },
  )}</section>`;
  return `<div class="velocity capacity github-quota">${filters}${tiles}${coverage}<p class="muted">${esc(series.length)} hour(s) · ${esc(s.source === "raw" ? "raw samples" : "hourly rollup")}</p>${chart}${alerts}${tables}</div>`;
}

/** Mount the polling GitHub quota section into `host` (same lifecycle as ./capacity.js). */
export function mountGithubQuota(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "24h", pool: "graphql" };
  let disposed = false;
  let timer;
  let last;
  let seq = 0;
  let lastBody = null;
  function render(html) {
    if (disposed || html === last) return;
    last = html;
    const active = host.ownerDocument?.activeElement;
    const focused = active && host.contains?.(active) ? active.dataset?.filter : undefined;
    host.innerHTML = html;
    if (focused) host.querySelector?.(`[data-filter="${focused}"]`)?.focus?.();
  }
  async function refresh() {
    const mine = ++seq;
    try {
      const res = await fetchFn(githubQuotaUrl(base, sel), init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (mine === seq) {
        lastBody = body;
        render(renderGithubQuota(body, { width: chartWidthFor(host) }));
      }
    } catch (e) {
      // Drop the cached body so a resize can't redraw stale data over the error.
      if (mine === seq) lastBody = null;
      if (mine === seq) render(`<div class="velocity capacity github-quota"><p class="err">Could not load GitHub quota: ${esc(e?.message ?? e)}</p></div>`);
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  host.addEventListener?.("change", (ev) => {
    const key = ev?.target?.dataset?.filter;
    if (!key) return;
    sel[key === "range" ? "since" : key] = ev.target.value;
    refresh();
  });
  // Redraw at the new width when the container resizes, so a wider page draws a wider chart (#1340).
  const unobserve = observeChartWidth(host, (width) => {
    if (lastBody !== null) render(renderGithubQuota(lastBody, { width }));
  });
  loop();
  return () => {
    disposed = true;
    clearTimeout(timer);
    unobserve();
  };
}
