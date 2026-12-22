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
  ["gibSeconds", "sampled GiB·s"],
  ["memoryCoverage", "memory sampled"],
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
  const t = new URL(`${base.replace(/\/$/, "")}/tests`);
  t.searchParams.set("since", sel.since ?? "24h");
  if (sel.repo) t.searchParams.set("repo", sel.repo);
  return { summary: s.href, breakdown: b.href, tests: t.href };
}

/** The listComputeExecutions URL for a drilled breakdown row (issue #1560): the same range, the row's
 *  dimension as a filter, most expensive first, optionally from a page cursor. */
export function executionsUrl(base, sel, drill, cursor) {
  const u = new URL(`${base.replace(/\/$/, "")}/executions`);
  u.searchParams.set("since", sel.since ?? "24h");
  u.searchParams.set(drill.by, drill.key);
  u.searchParams.set("sort", drill.sort ?? "cpu");
  if (cursor) u.searchParams.set("cursor", cursor);
  return u.href;
}

/** The app root a row's app-relative `transcriptPath` resolves against (the compute API base minus
 *  `/app/api/compute`), so the link survives a gateway path prefix. */
export function appRootOf(base) {
  return base.replace(/\/app\/api\/compute\/?$/, "");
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

/** Sampled GiB·s (issue #1825), flagging the part from partial samples; "—" when nothing was sampled. */
export function gibS(v, partial) {
  if (!isNum(v)) return "—";
  return isNum(partial) && partial > 0 ? `${num(v, 2)} GiB·s (${num(partial, 2)} partial)` : `${num(v, 2)} GiB·s`;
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
        `<tr><th scope="row"><button type="button" data-drill="${esc(g.key)}" title="${esc(`Show the ${b.by}=${g.key} executions`)}">${esc(g.key)}</button></th><td>${esc(g.commands)}</td><td>${esc(pct(g.coverage))}</td><td>${esc(num(g.cpuSeconds))}</td><td>${esc(num(g.cpuSecondsPerCommand, 3))}</td><td>${esc(num(g.wallSeconds))}</td><td>${esc(bytes(g.p95RssBytes))}</td><td>${esc(bytes(g.maxRssBytes))}</td><td>${esc(gibS(g.gibSeconds, g.partialGibSeconds))}</td><td>${esc(pct(g.memoryCoverage))}</td></tr>`,
    )
    .join("");
  return `<section class="compute-breakdown quota-table"><table><caption>${esc(`Compute by ${b.by}`)}</caption><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></section>`;
}

function hourLabel(t, since) {
  return since === "24h" ? `${t.slice(11, 13)}:00` : t.slice(5, 10);
}

/** The memory-sample coverage sentence: sampled and partial kept apart, unsampled never zero. */
export function memoryNote(t) {
  if (!t || !(t.commands > 0)) return "";
  const st = t.byMemoryState ?? {};
  const unsampled = (st.none ?? 0) + (st.unknown_version ?? 0) + (st.malformed ?? 0) + (st.unmeasured ?? 0);
  return `<p class="muted coverage memory">${esc(
    `${t.memorySampled ?? 0} command(s) fully sampled, ${t.memoryPartial ?? 0} partially sampled; ${unsampled} command(s) without a usable memory sample (none ${st.none ?? 0}, unknown version ${st.unknown_version ?? 0}, malformed ${st.malformed ?? 0}, unmeasured ${st.unmeasured ?? 0}) and are excluded — not zero, not extrapolated. GiB·s sums each process's sampled RSS, so shared pages count once per process: it is not physical host memory.`,
  )}</p>`;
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
    tile("sampled memory (process RSS, not host)", gibS(t.gibSeconds, t.partialGibSeconds)),
    tile("memory sampled", pct(t.memoryCoverage), isNum(t.memoryCoverage) && t.memoryCoverage < 1 ? "highlight" : ""),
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
      : `<p class="muted coverage">${esc(`${t.measured ?? 0} of ${t.commands} command(s) measured (${pct(t.coverage)}). ${unmeasured} unmeasured command(s) are excluded from CPU and RSS figures — unmeasured is unknown, not zero. RSS is each command's own peak, not host memory use.`)}</p>${memoryNote(t)}`;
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
  const testsHtml = opts.tests === undefined ? "" : renderTestEconomics(opts.tests, { since, repo: opts.repo ?? "", trendOpen: Boolean(opts.trendOpen) });
  const execHtml = opts.drill ? renderExecutions(opts.executions, opts.drill, { since, appRoot: opts.appRoot ?? "" }) : "";
  return `<div class="velocity capacity compute">${filters}${health}${tileHtml}${coverage}${chart}${breakdownTable(b, sort)}${execHtml}${testsHtml}</div>`;
}

const EXEC_SORTS = [
  ["cpu", "CPU"],
  ["wall", "wall time"],
  ["rss", "max RSS"],
];

/**
 * The executions behind one breakdown row (issue #1560) from the listComputeExecutions body. Pure.
 * Identifiers, classification and counters only; the transcript is linked, never copied.
 * @param {any} e the listComputeExecutions body, `{ error }`, or undefined while loading
 * @param {{ by: string, key: string, sort?: string }} drill
 * @param {{ since: string, appRoot?: string }} ctx
 */
export function renderExecutions(e, drill, ctx) {
  const title = `Executions where ${drill.by} = ${drill.key}`;
  const sorts = EXEC_SORTS.map(([k, h]) => `<button type="button" data-exec-sort="${esc(k)}" aria-pressed="${(drill.sort ?? "cpu") === k}">${esc(h)}</button>`).join("");
  const head = `<h3>${esc(title)}</h3><div class="capacity-filters">most expensive by ${sorts} <button type="button" data-drill-close="1">close</button></div>`;
  const wrap = (inner) => `<section class="compute-executions quota-table" data-part="executions" tabindex="-1">${head}${inner}</section>`;
  if (e === undefined || (e && !e.error && (e.since !== ctx.since || e.filters?.[drill.by] !== drill.key || e.sort !== (drill.sort ?? "cpu")))) return wrap(`<p class="muted" data-state="loading">Loading executions…</p>`);
  if (e?.error) return wrap(`<p class="err">${esc(`Could not load executions: ${e.error}`)}</p>`);
  const items = e.items ?? [];
  if (!items.length) return wrap(`<p class="muted">No executions in this range.</p>`);
  const rows = items
    .map((i) => {
      const link = i.transcriptPath ? `<a href="${esc(`${ctx.appRoot ?? ""}${i.transcriptPath}`)}" target="_top" data-exec-transcript="${esc(`${i.agentInstanceKey}/${i.historyItemKey}`)}">transcript</a>` : `<span class="muted">${esc(i.history === "expired" ? "history expired" : "unlinked")}</span>`;
      return `<tr><td>${esc(i.producedAt)}</td><td>${esc(`${i.command} · ${i.kind} · ${i.scope}`)}</td><td>${esc(i.repo)}</td><td>${esc(i.agent)}</td><td>${esc(i.stage)}</td><td>${esc(i.status)}</td><td>${esc(sec(i.cpuSeconds))}</td><td>${esc(sec(i.wallSeconds))}</td><td>${esc(bytes(i.maxRssBytes))}</td><td><code>${esc(`${i.agentInstanceKey}/${i.historyItemKey}`)}</code></td><td>${link}</td></tr>`;
    })
    .join("");
  const more = e.page?.nextCursor ? `<button type="button" data-exec-next="${esc(e.page.nextCursor)}">next ${esc(e.page.limit)}</button>` : "";
  return wrap(
    `<p class="muted">${esc(`${items.length} of ${e.page?.totalItems ?? items.length} execution(s); unmeasured figures are unknown (—), not zero.`)}</p><table><thead><tr><th scope="col">at</th><th scope="col">command</th><th scope="col">repo</th><th scope="col">agent</th><th scope="col">stage</th><th scope="col">status</th><th scope="col">CPU</th><th scope="col">wall</th><th scope="col">max RSS</th><th scope="col">history item</th><th scope="col">Agent History</th></tr></thead><tbody>${rows}</tbody></table>${more}`,
  );
}

/** A CSS attribute-selector value literal (quotes and backslashes escaped). */
const attr = (v) => `"${String(v).replace(/["\\]/g, "\\$&")}"`;

/**
 * Where keyboard focus goes after a redraw replaces `active` (issue #1560): its re-rendered twin first,
 * then a stable fallback — the executions region for an executions control that disappeared (a
 * consumed `next` cursor, a sort while loading, a transcript link whose row left the page), the breakdown row for a closed drill. Pure.
 * @param {any} active the focused element before the redraw
 * @returns {string[] | undefined} selectors in preference order
 */
export function focusSelectorFor(active) {
  const d = active?.dataset ?? {};
  const region = `[data-part="executions"]`;
  if (d.filter) return [`[data-filter=${attr(d.filter)}]`];
  if (d.sort) return [`[data-sort=${attr(d.sort)}]`];
  if (d.drill !== undefined) return [`[data-drill=${attr(d.drill)}]`, region];
  if (d.execSort !== undefined) return [`[data-exec-sort=${attr(d.execSort)}]`, region];
  if (d.execNext !== undefined) return [`[data-exec-next]`, region];
  if (d.execTranscript !== undefined) return [`[data-exec-transcript=${attr(d.execTranscript)}]`, region];
  if (d.drillClose !== undefined) return [`[data-drill-close]`, `[data-drill]`];
  if (d.part === "executions") return [region];
  if (active?.tagName === "SUMMARY") return [active.parentElement?.dataset?.part === "test-trend" ? `details[data-part="test-trend"] > summary` : `details[data-chart="${CHART_ID}"] > summary`];
  return undefined;
}

const SCOPES = ["workspace", "package", "targeted", "unknown"];
const sec = (v) => (isNum(v) ? `${num(v, 1)} s` : "—");
const TREND_TEXT = { measured: "", unmeasured: "unmeasured", "no-data": "no data", "not-collected": "not collected yet" };

/**
 * The Test economics section (issue #1707) from the getComputeTestEconomics body. Pure. Renders API
 * values as given (never recomputed); an error body or a read for another range renders a notice.
 * @param {any} t the getComputeTestEconomics body, or `{ error }`
 * @param {{ since: string, repo?: string, trendOpen?: boolean }} sel
 */
export function renderTestEconomics(t, sel) {
  const head = `<h3>Test economics</h3>`;
  const wrap = (inner) => `<section class="test-economics" aria-label="Test economics">${head}${inner}</section>`;
  if (!t || t.error) return wrap(`<p class="err">${esc(`Test economics unavailable${t?.error ? `: ${t.error}` : "."}`)}</p>`);
  if (t.since !== sel.since || (t.drilldown?.repo ?? "") !== (sel.repo ?? "")) return wrap(`<p class="muted" data-state="loading">${esc(`Loading test economics for ${sel.since}…`)}</p>`);
  const repos = t.repos ?? [];
  const c = t.coverage ?? {};
  const repoOpts = ["", ...new Set([...(sel.repo ? [sel.repo] : []), ...repos.map((r) => r.repo)])];
  const picker = `<div class="capacity-filters"><label>drill-down repo <select data-filter="repo" aria-label="Test economics repository">${repoOpts
    .map((o) => `<option value="${esc(o)}"${o === (sel.repo ?? "") ? " selected" : ""}>${esc(o || "all repositories")}</option>`)
    .join("")}</select></label></div>`;
  const cov = `<p class="muted coverage">${esc(
    `${c.testCommands ?? 0} test invocation(s); ${c.measured ?? 0} measured (${pct(c.measurementCoverage)}); ${c.attributed ?? 0} attributed to a repository (${pct(c.attributionCoverage)}). Residual compound/unknown commands: ${c.residualCommands ?? 0} (${cpuHours(c.residualCpuSeconds)} CPU) — they may contain tests the classifier could not prove and are never charged to tests.`,
  )}</p>`;
  const scopeHead = SCOPES.map((s) => `<th scope="col">${esc(s)}</th>`).join("");
  const scopeCell = (x) => (x && x.commands > 0 ? `${x.commands} · ${pct(x.coverage)} · ${cpuHours(x.cpuSeconds)} · p50 ${sec(x.medianCpuSeconds)}` : "—");
  const rows = repos
    .map((r) => {
      const by = Object.fromEntries((r.scopes ?? []).map((x) => [x.scope, x]));
      return `<tr><th scope="row">${esc(r.attributed ? r.repo : "unknown (unattributed)")}</th><td>${esc(cpuHours(r.cpuSeconds))}</td><td>${esc(r.commands)}</td><td>${esc(pct(r.coverage))}</td><td>${esc(pct(r.fullSuiteShare))}</td><td>${esc(`${sec(r.medianWallSeconds)} / ${sec(r.p95WallSeconds)}`)}</td><td>${esc(`${sec(r.medianCpuSeconds)} / ${sec(r.p95CpuSeconds)}`)}</td><td>${esc(bytes(r.p95RssBytes))}</td><td>${esc(`${gibS(r.gibSeconds, r.partialGibSeconds)} · ${pct(r.memoryCoverage)}`)}</td><td>${esc(cpuHours(r.residual?.cpuSeconds))}</td>${SCOPES.map((s) => `<td>${esc(scopeCell(by[s]))}</td>`).join("")}</tr>`;
    })
    .join("");
  const board = !repos.length ? `<p class="muted">No test invocations in this range.</p>` : `<div class="quota-table"><table><caption>Repositories ranked by measured test CPU (scope cells: runs · coverage · CPU · median CPU)</caption><thead><tr><th scope="col">repository</th><th scope="col">test CPU</th><th scope="col">runs</th><th scope="col">coverage</th><th scope="col">full-suite share</th><th scope="col">wall p50 / p95</th><th scope="col">CPU p50 / p95</th><th scope="col">P95 command RSS</th><th scope="col">sampled GiB·s · memory sampled</th><th scope="col">residual CPU</th>${scopeHead}</tr></thead><tbody>${rows}</tbody></table></div>`;
  const d = t.drilldown ?? {};
  const group = (caption, gs) =>
    gs?.length
      ? `<div class="quota-table"><table><caption>${esc(caption)}</caption><thead><tr><th scope="col">key</th><th scope="col">runs</th><th scope="col">coverage</th><th scope="col">CPU</th><th scope="col">CPU p50 / p95</th><th scope="col">wall p50 / p95</th></tr></thead><tbody>${gs
          .map((g) => `<tr><th scope="row">${esc(g.key)}</th><td>${esc(g.commands)}</td><td>${esc(pct(g.coverage))}</td><td>${esc(cpuHours(g.cpuSeconds))}</td><td>${esc(`${sec(g.medianCpuSeconds)} / ${sec(g.p95CpuSeconds)}`)}</td><td>${esc(`${sec(g.medianWallSeconds)} / ${sec(g.p95WallSeconds)}`)}</td></tr>`)
          .join("")}</tbody></table></div>`
      : "";
  const rp = d.repeats ?? {};
  const pr = d.perMergedPr ?? {};
  const facts = `<ul class="muted">${[
    `Runs with tests: ${rp.runs ?? 0}; with a full-suite run: ${rp.fullSuiteRuns ?? 0}; full-suite runs per run: ${num(rp.fullSuitePerRun, 2)}; runs repeating a test: ${rp.runsWithRepeats ?? 0} (median ${num(rp.medianPerRun, 1)}, max ${num(rp.maxPerRun, 0)} per run); ${rp.unlinked ?? 0} invocation(s) without run linkage.`,
    `Tests per merged PR: ${num(pr.testsPerMergedPr, 2)} (${pr.testCommands ?? 0} test invocation(s) linked to ${pr.withTests ?? 0} of ${pr.mergedPrs ?? 0} PR(s) merged in this range — the denominator); measured test CPU per merged PR: ${sec(pr.cpuSecondsPerMergedPr)}.`,
    ...(t.unavailable ?? []).map((u) => `Unavailable: ${u.dimension} — ${u.reason}.`),
  ]
    .map((x) => `<li>${esc(x)}</li>`)
    .join("")}</ul>`;
  const points = d.trend?.points ?? [];
  const trendRows = points
    .map((p) => `<tr><th scope="row">${esc(d.trend?.bucket === "hour" ? `${p.t.slice(11, 13)}:00` : p.t.slice(0, 10))}</th><td>${esc(p.commands)}</td><td>${esc(p.state === "measured" ? cpuHours(p.cpuSeconds) : TREND_TEXT[p.state] ?? p.state)}</td></tr>`)
    .join("");
  const trendHtml = `<details data-part="test-trend"${sel.trendOpen ? " open" : ""}><summary>Test CPU trend (${esc(points.length)} ${esc(d.trend?.bucket ?? "")} intervals; no data and not-yet-collected intervals are marked, never zero)</summary><div class="quota-table"><table><thead><tr><th scope="col">interval</th><th scope="col">runs</th><th scope="col">test CPU</th></tr></thead><tbody>${trendRows}</tbody></table></div></details>`;
  const th = t.thresholds ?? {};
  const cands = repos.flatMap((r) => r.candidates ?? []);
  const candHtml = `<h4>Advisory candidates</h4><p class="muted">${esc(
    `Flagged only with ≥${th.minSamples} measured runs at ≥${pct(th.minCoverage)} coverage, per runner. Different scopes test different populations: no savings or equivalence are implied, and verification gates are unchanged.`,
  )}</p>${cands.length ? `<ul class="candidates">${cands.map((x) => `<li><strong>${esc(x.kind)}</strong> ${esc(`${x.repo} (${x.runner}): ${x.text}`)}</li>`).join("")}</ul>` : `<p class="muted">No candidates in this range.</p>`}`;
  return wrap(`${picker}${cov}${board}<h4>${esc(`Drill-down — ${d.repo || "all repositories"}`)}</h4>${facts}${group("By runner and scope", d.byRunner)}${group("By workflow stage", d.byStage)}${trendHtml}${candHtml}`);
}

/** A disclosure's live open state (the property, else the attribute where the DOM lacks it). */
const isOpen = (d) => Boolean(d.open ?? d.hasAttribute?.("open"));

/** Mount the polling Compute Usage section into `host` (same lifecycle as ./github-quota.js). */
export function mountComputeUsage(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "24h", by: "command", repo: "" };
  const sort = { key: "cpuSeconds", dir: "desc" };
  let disposed = false;
  let timer;
  let last;
  let seq = 0;
  let lastBody = null;
  let tableOpen = false;
  let trendOpen = false;
  /** The drilled breakdown row ({ by, key, sort }) and its executions page (issue #1560). */
  let drill = null;
  let executions;
  let execSeq = 0;
  // The pending executions read's controller: a newer drill/sort/page, drill-close, a filter change
  // that clears the drill, or dispose aborts it so a superseded read never keeps running.
  let execInflight = null;
  const abortExecutions = () => {
    execInflight?.abort();
    execInflight = null;
  };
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
    const focused = active && host.contains?.(active) ? focusSelectorFor(active) : undefined;
    body.innerHTML = html;
    if (focused) (focused.map((q) => host.querySelector?.(q)).find(Boolean) ?? body).focus?.();
  }
  const draw = (width = chartWidthFor(host)) => {
    if (disposed || !lastBody) return;
    // The browser flips `details.open` before its queued `toggle` event runs: read the live state
    // so a refresh landing in between never reverses the user's open/close (as ./capacity.js).
    const mounted = host.querySelector?.(`details[data-chart="${CHART_ID}"]`);
    if (mounted) tableOpen = isOpen(mounted);
    const trend = host.querySelector?.(`details[data-part="test-trend"]`);
    if (trend) trendOpen = isOpen(trend);
    const stale = (lastBody.summary?.since && lastBody.summary.since !== sel.since) || (lastBody.breakdown?.by && lastBody.breakdown.by !== sel.by);
    announce(stale ? `Loading compute usage for ${sel.since}…` : freshness(lastBody.summary?.collection).text);
    render(renderComputeUsage(lastBody.summary, lastBody.breakdown, { width, since: sel.since, by: sel.by, sort, tableOpen, trendOpen, tests: lastBody.tests, repo: sel.repo, drill, executions, appRoot: appRootOf(base) }));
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
      // The test-economics read is independent: usage renders as soon as its own two reads land, and a
      // stalled or failed economics read never holds the usage panel (or the poll) back.
      const testsP = getJson(urls.tests, ctl?.signal).catch((e) => ({ error: String(e?.message ?? e) }));
      const [summary, breakdown] = await Promise.all([getJson(urls.summary, ctl?.signal), getJson(urls.breakdown, ctl?.signal)]);
      if (disposed) return;
      if (mine === seq) {
        lastBody = { summary, breakdown, tests: lastBody?.tests };
        draw();
      }
      testsP.then((tests) => {
        if (disposed || mine !== seq || ctl?.signal.aborted || !lastBody) return;
        lastBody = { ...lastBody, tests };
        draw();
      });
    } catch (e) {
      // A superseded or disposed request is not a load failure.
      const superseded = disposed || mine !== seq || ctl?.signal.aborted;
      // Abort the sibling request of a partial Promise.all failure so it is not left orphaned.
      ctl?.abort();
      if (superseded) return;
      if (mine === seq) lastBody = null;
      if (mine === seq) announce(`Could not load compute usage: ${e?.message ?? e}`);
      if (mine === seq) render(`<div class="velocity capacity compute"><p class="err">Could not load compute usage: ${esc(e?.message ?? e)}</p></div>`);
    }
    // `inflight` stays set after usage lands: the economics read may still be pending, and the next
    // refresh or dispose must still be able to abort it (aborting a settled controller is a no-op).
  }
  async function loadExecutions(cursor) {
    if (disposed || !drill) return;
    const mine = ++execSeq;
    abortExecutions();
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    execInflight = ctl;
    executions = undefined;
    draw();
    const body = await getJson(executionsUrl(base, sel, drill, cursor), ctl?.signal).catch((e) => ({ error: String(e?.message ?? e) }));
    if (disposed || mine !== execSeq || ctl?.signal.aborted) return;
    if (execInflight === ctl) execInflight = null;
    executions = body;
    draw();
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  const onChange = (ev) => {
    const key = ev?.target?.dataset?.filter;
    if (!key) return;
    sel[key === "range" ? "since" : key] = ev.target.value;
    if (key !== "repo" && drill) {
      drill = null;
      execSeq++;
      abortExecutions();
    }
    draw();
    if (key === "range" && drill) loadExecutions();
    refresh();
  };
  const onClick = (ev) => {
    const d = ev?.target?.closest?.("[data-drill],[data-drill-close],[data-exec-sort],[data-exec-next]")?.dataset ?? ev?.target?.dataset ?? {};
    if (d.drill !== undefined) {
      drill = { by: sel.by, key: d.drill, sort: "cpu" };
      loadExecutions();
      return;
    }
    if (d.execTranscript !== undefined) return [`[data-exec-transcript=${attr(d.execTranscript)}]`, region];
  if (d.drillClose !== undefined) {
      drill = null;
      execSeq++;
      abortExecutions();
      draw();
      return;
    }
    if (d.execSort !== undefined && drill) {
      drill = { ...drill, sort: d.execSort };
      loadExecutions();
      return;
    }
    if (d.execNext !== undefined && drill) {
      loadExecutions(d.execNext);
      return;
    }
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
    if (ev?.target?.dataset?.part === "test-trend") {
      trendOpen = Boolean(ev.target.open);
      return;
    }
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
    abortExecutions();
    host.removeEventListener?.("change", onChange);
    host.removeEventListener?.("click", onClick);
    host.removeEventListener?.("toggle", onToggle, true);
    unobserve();
  };
}
