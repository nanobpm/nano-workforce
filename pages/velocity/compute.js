// pages/velocity/compute.js — the Velocity tab's compute section (issue #1558).
//
// Reads the ONE canonical attribution (app/computeAttribution.ts) through the same doors
// `d8ctl … compute deliveries|delivery` call: `GET /app/api/compute/deliveries` for the list and the
// per-merged-PR / per-completed-feature cohorts, and `GET /app/api/compute/delivery?id=…` for the
// delivery panel (CPU by stage, attempt status, activation count, coverage, most expensive command
// classes). Unmeasured is unknown, not zero: a null CPU renders "unknown", never 0.
//
// The render functions are pure (no DOM) so they are unit-tested under Node; the module performs no
// DOM access at load.
import { esc } from "./chart.js";

const POLL_MS = 60_000;
const DEFAULT_DATA_URL = new URL("../app/api/compute/deliveries", import.meta.url).href;

export const RANGES = ["24h", "7d", "30d", "90d"];

/** CPU microseconds → a human figure; null (nothing measured) is "unknown", never 0. */
export function cpuText(us) {
  if (us === null || us === undefined) return "unknown";
  if (us >= 3_600_000_000) return `${(us / 3_600_000_000).toFixed(1)} h`;
  if (us >= 60_000_000) return `${(us / 60_000_000).toFixed(1)} min`;
  if (us >= 1_000_000) return `${(us / 1_000_000).toFixed(1)} s`;
  return `${Math.round(us / 1000)} ms`;
}

/** "measured of executions" with the unmeasured reasons. */
export function coverageText(c) {
  if (!c || !c.executions) return "no executions";
  const u = c.unmeasured ?? {};
  const missing = (u.absent ?? 0) + (u.unknown_version ?? 0) + (u.malformed ?? 0);
  return `${c.measured} of ${c.executions} measured${missing ? ` (${missing} unmeasured)` : ""}`;
}

function cohortText(label, unit, c) {
  if (!c) return "";
  return `<li>${esc(label)}: <strong>${esc(cpuText(c.cpuUsPer))}</strong> per ${esc(unit)} — ${esc(c.measured)} measured of ${esc(c.withExecutions)} with executions of ${esc(c.completed)} completed; total ${esc(cpuText(c.cpuUs))}, ${esc(coverageText(c.coverage))}.</li>`;
}

function select(value) {
  const opts = RANGES.map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${esc(o)}</option>`).join("");
  return `<label>range <select data-filter="range">${opts}</select></label>`;
}

/** The deliveries list body → the section HTML (cohorts + delivery table). Pure. */
export function renderComputeDeliveries(s, selected = null) {
  const since = s.since ?? "7d";
  const w = s.window ?? {};
  const cohorts = `<ul class="compute-cohorts">${cohortText("CPU per merged PR", "merged PR", s.perMergedPr)}${cohortText("CPU per completed feature", "completed feature", s.perCompletedFeature)}</ul><p class="muted">Cohort window ${esc((w.from ?? "").slice(0, 16))} → ${esc((w.to ?? "").slice(0, 16))} UTC (by merge / completion time). Unattributed executions: ${esc(cpuText(s.unattributed?.cpuUs))} (${esc(coverageText(s.unattributed?.coverage))}). Model: unknown (not recorded).</p>`;
  const rows = (s.deliveries ?? [])
    .map(
      (d) =>
        `<tr${d.deliveryId === selected ? ' class="selected"' : ""}><td><button type="button" data-delivery="${esc(d.deliveryId)}">${esc(d.deliveryId)}</button></td><td>${esc(d.repo ?? "")}</td><td>${esc(d.state === "completed" ? "completed" : "in flight")}</td><td>${esc(cpuText(d.cpuUs))}</td><td>${esc(d.activations)}</td><td>${esc(coverageText(d.coverage))}</td></tr>`,
    )
    .join("");
  const table = rows
    ? `<table><thead><tr><th>delivery</th><th>repo</th><th>state</th><th>CPU</th><th>activations</th><th>coverage</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p class="muted">No attributed executions yet.</p>`;
  return `<div class="velocity capacity compute"><div class="capacity-filters">${select(since)}</div>${cohorts}<section class="quota-table"><h3>Deliveries</h3>${table}</section></div>`;
}

function buckets(title, list) {
  if (!list?.length) return `<section class="quota-table"><h3>${esc(title)}</h3><p class="muted">None.</p></section>`;
  const body = list.map((b) => `<tr><td>${esc(b.key)}</td><td>${esc(cpuText(b.cpuUs))}</td><td>${esc(b.executions)}</td><td>${esc(coverageText(b.coverage))}</td></tr>`).join("");
  return `<section class="quota-table"><h3>${esc(title)}</h3><table><thead><tr><th>key</th><th>CPU</th><th>executions</th><th>coverage</th></tr></thead><tbody>${body}</tbody></table></section>`;
}

/** One delivery's breakdown → the delivery panel HTML. Pure. */
export function renderComputeDelivery(d) {
  const t = d.totals ?? {};
  return `<section class="compute-delivery"><h3>${esc(d.deliveryId)} · ${esc(d.state === "completed" ? "completed" : "in flight")}</h3><p>CPU <strong>${esc(cpuText(t.cpuUs))}</strong> · ${esc(d.activations)} activation(s) · ${esc(d.agentInstances)} agent instance(s) · coverage ${esc(coverageText(t.coverage))}</p>${[
    buckets("CPU by stage", d.byStage),
    buckets("CPU by command purpose", d.byPurpose),
    buckets("Attempt status", d.byAttemptStatus),
    buckets("Rounds", d.byRound),
    buckets("Hosts", d.byHost),
    buckets("Most expensive commands", d.topCommands),
  ].join("")}</section>`;
}

/** Escape a value for a double-quoted CSS attribute selector (delivery ids carry `#`, `/`, `:`). */
export function cssAttr(v) {
  return String(v).replace(/["\\]/g, "\\$&");
}

/** Mount the polling compute section into `host` (same lifecycle as ./github-quota.js). */
export function mountCompute(host, opts = {}) {
  const base = opts.dataUrl ?? DEFAULT_DATA_URL;
  const fetchFn = opts.fetch ?? fetch;
  const init = opts.hookSecret ? { headers: { "x-hook-secret": opts.hookSecret } } : {};
  const pollMs = opts.pollMs ?? POLL_MS;
  const sel = { since: "7d", delivery: null };
  let disposed = false;
  let timer;
  let last;
  let seq = 0;
  function render(html) {
    if (disposed || html === last) return;
    last = html;
    // Replacing the host drops the focused control (range selector / delivery button); restore it by
    // its stable data attribute, as ./github-quota.js does, so polling never steals keyboard focus.
    const active = host.ownerDocument?.activeElement;
    const inside = active && host.contains?.(active);
    const filter = inside ? active.dataset?.filter : undefined;
    const delivery = inside ? active.dataset?.delivery : undefined;
    host.innerHTML = html;
    if (filter) host.querySelector?.(`[data-filter="${cssAttr(filter)}"]`)?.focus?.();
    else if (delivery) host.querySelector?.(`[data-delivery="${cssAttr(delivery)}"]`)?.focus?.();
  }
  async function getJson(url) {
    const res = await fetchFn(url, init);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }
  async function refresh() {
    const mine = ++seq;
    try {
      const listUrl = new URL(base);
      listUrl.searchParams.set("since", sel.since);
      const list = await getJson(listUrl.href);
      let panel = "";
      if (sel.delivery) {
        const u = new URL("./delivery", listUrl);
        u.searchParams.set("id", sel.delivery);
        panel = renderComputeDelivery(await getJson(u.href));
      }
      if (mine === seq) render(renderComputeDeliveries(list, sel.delivery) + panel);
    } catch (e) {
      if (mine === seq) render(`<div class="velocity capacity compute"><p class="err">Could not load compute: ${esc(e?.message ?? e)}</p></div>`);
    }
  }
  async function loop() {
    await refresh();
    if (!disposed) timer = setTimeout(loop, pollMs);
  }
  host.addEventListener?.("change", (ev) => {
    if (ev?.target?.dataset?.filter !== "range") return;
    sel.since = ev.target.value;
    refresh();
  });
  host.addEventListener?.("click", (ev) => {
    const id = ev?.target?.dataset?.delivery;
    if (!id) return;
    sel.delivery = id;
    refresh();
  });
  loop();
  return () => {
    disposed = true;
    clearTimeout(timer);
  };
}
