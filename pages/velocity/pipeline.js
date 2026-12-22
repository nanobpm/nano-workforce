import { chartWidthFor, esc, observeChartWidth, renderLineChartSvg } from "./chart.js";

export function signal(p) {
  if (!p.busy && !p.idle) return "No live worker slots observed";
  if (p.ready && p.idle) return "Jobs queued alongside idle slots — check worker eligibility and pickup";
  if (p.ready) return "All slots busy with jobs queued — possible capacity pressure";
  if (!p.idle) return "All slots busy · no agent queue";
  return "Spare slots · no queued agent jobs";
}

/** Human age, e.g. "45s", "4m 11s". */
export function formatAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Collector health line (issue #1717): distinguishes startup, slow, failed and recovered scans.
 * Built only from phase and counters — the API carries no error details. */
export function collectorHtml(c, now) {
  if (!c) return "";
  const since = (t) => t == null ? "never" : `${formatAge(now - t)} ago`;
  const text = {
    starting: ["signal", "Collector starting — first scan in progress"],
    healthy: ["signal", "Collector healthy"],
    slow: ["err", `Collector slow — last scan took ${formatAge(c.lastDurationMs ?? 0)}, ${c.skippedTicks} tick(s) skipped`],
    failed: ["err", `Collector failing — ${c.consecutiveFailures} consecutive failed scan(s), retrying every ${formatAge(c.intervalMs)}`],
    recovered: ["signal", "Collector recovered after failed scans"],
    stopped: ["err", "Collector stopped"],
  }[c.phase] ?? ["err", "Collector state unknown"];
  return `<p class="${text[0]} collector" data-phase="${esc(c.phase)}">${esc(text[1])} · last complete scan ${esc(since(c.lastSuccessAt))}</p>`;
}

export function pipelineHtml(data, width, openTables = new Set()) {
  const { latest: p, now, series, step, start, end } = data;
  const health = collectorHtml(data.collector, now);
  if (!p) return `${health}<p>No pipeline samples in this window yet.</p>`;
  const age = typeof data.ageMs === "number" ? data.ageMs : now - p.observed;
  const stale = age > 120000;
  const card = (name, value, cls = "") => `<div class="${cls}">${name}<b>${esc(value)}</b></div>`;
  const total = (k) => series.reduce((n, row) => n + row[k], 0);
  const samples = total("samples");
  const pct = (k) => samples ? `${(100 * total(k) / samples).toFixed(1)}%` : "—";
  const byTime = new Map(series.map((r) => [r.bucket, r]));
  const times = [];
  for (let t = Math.floor(start / step) * step; t <= end; t += step) times.push(t);
  const labels = times.map((t) => new Date(t * 60000).toISOString().slice(step === 1440 ? 5 : 11, step === 1440 ? 10 : 16));
  const table = (label, lines) =>
    `<details data-chart="${esc(label)}"${openTables.has(label) ? " open" : ""}><summary>${esc(label)} data table</summary><table><caption>${esc(label)}</caption><thead><tr><th scope="col">Time (UTC)</th>${
      lines.map(([name]) => `<th scope="col">${esc(name)}</th>`).join("")
    }<th scope="col">Samples</th></tr></thead><tbody>${
      times.map((t) => {
        const row = byTime.get(t);
        const cells = lines.map(([, key]) => `<td>${row ? esc(row[key]) : "—"}</td>`).join("");
        return `<tr><th scope="row">${esc(new Date(t * 60000).toISOString())}</th>${cells}<td>${row ? esc(row.samples) : "0 (gap)"}</td></tr>`;
      }).join("")
    }</tbody></table></details>`;
  const chart = (label, lines) =>
    renderLineChartSvg(
      labels,
      lines.map(([name, key, cls]) => ({
        name,
        cls,
        values: times.map((t) => byTime.get(t)?.[key] ?? null),
        title: (i, v) => `${new Date(times[i] * 60000).toISOString()} · ${name}: ${v} · ${byTime.get(times[i]).samples} samples`,
      })),
      { width, height: 210, label },
    ) + table(label, lines);
  return `${health}<p class="${stale ? "err" : "signal"}"><strong>${stale ? "Stale sample — live state unknown" : signal(p)}</strong> · ${
    esc(new Date(p.observed).toLocaleString())
  } · <span class="age">sample age ${esc(formatAge(age))}</span></p>
 <div class="strip">${card("Queued jobs", p.ready)}${card("Busy slots", p.busy)}${card("Idle slots", p.idle)}</div>
 <strong>Tracked PRs</strong><div class="strip">${card("Converging", p.convergence)}${
    card("Awaiting review", p.review, "waiting")
  }${card("Dependencies", p.dependencies, "waiting")}${card("Merge wait / queue", p.merge_wait, "waiting")}${
    card("Merging", p.merging)
  }${card("Escalated / incident", p.attention, "attention")}${p.other ? card("Other", p.other) : ""}</div>
 <p class="muted">PR waits are not queued agent jobs. An empty queue can mean blocked work or too little input. Counts show occupancy, not the cause of a delay.</p>
 <strong>Share of observed minutes</strong>
 <div class="strip">${card("Idle slots, no queue", pct("spare"))}${card("Busy fleet + queue", pct("contended"))}${
    card("Idle slots + queue", pct("unclaimed"))
  }</div>
 <p class="muted">${samples} / ${end - start + 1} minutes sampled · ${
    step === 1440 ? "Daily" : step === 60 ? "Hourly" : "15-minute"
  } means (UTC) · gaps are unobserved</p>
 ${chart("Agent work and slots", [["Queued jobs", "ready", "alt"], ["Busy slots", "busy", ""], ["Idle slots", "idle", "alt2"]])}
 ${
    chart("PR waits", [["Review", "review", ""], ["Dependencies", "dependencies", "alt2"], ["Merge wait", "merge_wait", "alt"], [
      "Attention",
      "attention",
      "highlight",
    ]])
  }`;
}

export function mountPipeline(host, opts = {}) {
  host.innerHTML = `<section class="velocity pipeline"><header><h2>Delivery pipeline</h2><label>History <select>${
    ["24h", "7d", "30d", "90d"].map((r) => `<option>${r}</option>`).join("")
  }</select></label></header><div role="status" class="err"></div><article>Loading pipeline…</article></section>`;
  const range = host.querySelector("select"),
    article = host.querySelector("article"),
    error = host.querySelector("[role=status]");
  let data, controller, timer, stopped = false;
  // A redraw (poll or resize) replaces the markup: keep open data tables open and the focused
  // table summary focused, as the Capacity panel does.
  const draw = () => {
    if (!data) return;
    const open = new Set();
    for (const d of article.querySelectorAll?.("details[data-chart]") ?? []) if (d.open) open.add(d.dataset.chart);
    const active = host.ownerDocument?.activeElement;
    const focused = active?.tagName === "SUMMARY" && article.contains?.(active) ? active.parentElement?.dataset?.chart : null;
    article.innerHTML = pipelineHtml(data, chartWidthFor(host), open);
    if (focused) {
      for (const d of article.querySelectorAll?.("details[data-chart]") ?? []) {
        if (d.dataset.chart === focused) d.querySelector("summary")?.focus?.();
      }
    }
  };
  const unobserve = observeChartWidth(host, draw);
  async function refresh() {
    clearTimeout(timer);
    controller?.abort();
    const request = new AbortController();
    controller = request;
    const url = new URL(opts.dataUrl ?? "../app/api/pipeline", import.meta.url);
    url.searchParams.set("since", range.value);
    try {
      const res = await (opts.fetch ?? fetch)(url, {
        signal: request.signal,
        headers: opts.hookSecret ? { "x-hook-secret": opts.hookSecret } : {},
      });
      // A superseded (aborted) request's late answer must never touch shared state — not even the
      // authorization stop flag, or a stale 401 would silently end the current request's polling.
      if (request.signal.aborted) return;
      if (res.status === 401 || res.status === 403) stopped = true;
      if (!res.ok) throw new Error("pipeline unavailable");
      const json = await res.json();
      if (request.signal.aborted) return;
      if (json.since !== range.value || !Array.isArray(json.series) || !(json.step > 0)) throw new Error("invalid pipeline");
      data = json;
      draw();
      error.textContent = "";
    } catch {
      if (request.signal.aborted) return;
      data = null;
      article.innerHTML = "";
      error.textContent = stopped ? "Access denied. Reload after signing in." : "Pipeline unavailable. Retrying in 30 seconds.";
    } finally {
      if (!stopped && !request.signal.aborted) timer = setTimeout(refresh, opts.pollMs ?? 30000);
    }
  }
  range.onchange = () => {
    data = null;
    article.textContent = "Loading pipeline…";
    refresh();
  };
  refresh();
  return () => {
    stopped = true;
    controller?.abort();
    clearTimeout(timer);
    range.onchange = null;
    unobserve?.();
  };
}
