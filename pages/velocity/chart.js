// pages/velocity/chart.js — the ONE SVG line-chart implementation the Velocity tab uses (issue #1187
// merged-per-day, issue #1262 capacity charts). Urban has no chart page-node, so each chart is drawn
// here and mounted by an App View embed. Pure (no DOM), so it is unit-tested under Node.

/** Escape untrusted strings before they touch innerHTML. */
export function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
}

/** The fallback chart width (viewBox units) when the container can't be measured (e.g. under Node). */
export const DEFAULT_CHART_WIDTH = 800;
/** The narrowest chart we draw; below it the axis labels collide. */
export const MIN_CHART_WIDTH = 320;

/**
 * The chart width for a container: its measured CSS width (so one viewBox unit is one CSS pixel and a
 * wider page draws a wider chart at the same height — issue #1340), floored at MIN_CHART_WIDTH.
 * Falls back to DEFAULT_CHART_WIDTH when the container has no measurable width. Pure.
 * @param {{ clientWidth?: number } | null | undefined} host
 */
export function chartWidthFor(host) {
  const w = Math.round(Number(host?.clientWidth ?? 0));
  if (!Number.isFinite(w) || w <= 0) return DEFAULT_CHART_WIDTH;
  return Math.max(MIN_CHART_WIDTH, w);
}

/**
 * Call `onResize` whenever `host`'s chart width changes. Returns a cleanup. A no-op where
 * ResizeObserver is unavailable (Node tests).
 */
export function observeChartWidth(host, onResize) {
  const RO = globalThis.ResizeObserver;
  if (typeof RO !== "function" || !host) return () => {};
  let width = chartWidthFor(host);
  const ro = new RO(() => {
    const next = chartWidthFor(host);
    if (next === width) return;
    width = next;
    onResize(next);
  });
  ro.observe(host);
  return () => ro.disconnect();
}

const HOUR_MS = 3_600_000;

/**
 * Lay hourly points on a CONTINUOUS time axis (issue #1377): every hour between the first and last
 * point gets a slot, and an hour with no point is `null` — a sampling gap, drawn as a break in the
 * line, never compressed out of the axis. Points are keyed by their hour timestamp `t` (ISO). Falls
 * back to the points as given when a timestamp is unparsable or not hour-aligned. Pure.
 * @template {{ t: string }} P
 * @param {P[]} series hourly points, sorted by `t`
 * @returns {{ times: string[], rows: Array<P | null> }}
 */
export function continuousHours(series) {
  const ms = series.map((p) => Date.parse(p.t));
  const aligned = ms.every((m, i) => Number.isFinite(m) && m % HOUR_MS === 0 && (i === 0 || m > ms[i - 1]));
  if (!aligned || series.length < 2) return { times: series.map((p) => p.t), rows: [...series] };
  const byMs = new Map(ms.map((m, i) => [m, series[i]]));
  const times = [];
  const rows = [];
  for (let h = ms[0]; h <= ms[ms.length - 1]; h += HOUR_MS) {
    const p = byMs.get(h) ?? null;
    times.push(p ? p.t : new Date(h).toISOString());
    rows.push(p);
  }
  return { times, rows };
}

/** A "nice" y-axis ceiling and tick step for a max value. */
export function yScale(max, integer = false) {
  if (max <= 0) return { top: 1, step: 1 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  let step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  if (integer) step = Math.max(1, step);
  const top = Math.max(step, Math.ceil(max / step) * step);
  return { top, step };
}

function fmtTick(v) {
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

/**
 * Draw one or more lines over shared x labels. Pure.
 * @param {string[]} labels  x-axis labels, one per point
 * @param {Array<{ name: string, values: Array<number|null>, cls?: string, title?: (i: number, v: number) => string }>} lines
 *   a null value breaks the line (no data for that point)
 * @param {{ width?: number, height?: number, label?: string, className?: string, points?: boolean, yMax?: number, integer?: boolean }} [opts]
 */
export function renderLineChartSvg(labels, lines, opts = {}) {
  const W = opts.width ?? DEFAULT_CHART_WIDTH;
  const H = opts.height ?? 320;
  // Legend entries are LEGEND_STEP apart and wrap onto extra rows when they would overflow the
  // supplied width, so a narrow container never clips an entry; the top pad grows per row.
  const LEGEND_STEP = 140;
  const LEGEND_ROW = 14;
  const perRow = Math.max(1, Math.floor((W - 48 - 16) / LEGEND_STEP));
  const legendRows = lines.length > 1 ? Math.ceil(lines.length / perRow) : 1;
  const pad = { l: 48, r: 16, t: 16 + (legendRows - 1) * LEGEND_ROW, b: 32 };
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const all = lines.flatMap((l) => l.values.filter((v) => typeof v === "number" && Number.isFinite(v)));
  const { top, step } = yScale(opts.yMax ?? Math.max(0, ...all), opts.integer === true);
  const n = labels.length;
  const x = (i) => pad.l + (n > 1 ? (i / (n - 1)) * iw : iw / 2);
  const y = (v) => pad.t + ih - (v / top) * ih;

  const parts = [];
  for (let v = 0; v <= top + 1e-9; v += step) {
    parts.push(`<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>`);
    parts.push(`<text class="ytick" x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${fmtTick(v)}</text>`);
  }
  const every = Math.max(1, Math.ceil(n / 8));
  labels.forEach((label, i) => {
    if (i % every === 0 || i === n - 1) {
      parts.push(`<text class="xtick" x="${x(i)}" y="${H - 10}" text-anchor="middle">${esc(label)}</text>`);
    }
  });
  for (const line of lines) {
    const cls = line.cls ? `line ${line.cls}` : "line";
    // Split at nulls so a gap is drawn as a gap, never interpolated.
    let run = [];
    const runs = [];
    line.values.forEach((v, i) => {
      if (typeof v === "number" && Number.isFinite(v)) run.push(`${x(i).toFixed(1)},${y(v).toFixed(1)}`);
      else if (run.length) {
        runs.push(run);
        run = [];
      }
    });
    if (run.length) runs.push(run);
    for (const r of runs) parts.push(`<polyline class="${esc(cls)}" data-series="${esc(line.name)}" points="${r.join(" ")}"/>`);
    const finite = (v) => typeof v === "number" && Number.isFinite(v);
    line.values.forEach((v, i) => {
      if (!finite(v)) return;
      // An isolated value is a one-point polyline (invisible), so it always gets a marker.
      const isolated = !finite(line.values[i - 1]) && !finite(line.values[i + 1]);
      if (opts.points !== false || isolated) {
        const title = line.title ? line.title(i, v) : `${labels[i]}: ${v}`;
        parts.push(
          `<circle class="pt${line.cls ? ` ${esc(line.cls)}` : ""}" cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3"><title>${esc(title)}</title></circle>`,
        );
      }
    });
  }
  const legend = lines.length > 1
    ? lines.map((l, i) => `<text class="legend ${esc(l.cls ?? "")}" x="${pad.l + (i % perRow) * LEGEND_STEP}" y="${12 + Math.floor(i / perRow) * LEGEND_ROW}">${esc(l.name)}</text>`).join("")
    : "";
  return `<svg class="${esc(opts.className ?? "velocity-chart")}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opts.label ?? "chart")}">${parts.join("")}${legend}</svg>`;
}
