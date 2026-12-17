// Browser adapter for the SUPPLY-only agentic cockpit (H5 / #148).
//
// This is the ONE wiring both the standalone shell and the console App-View embed call — they differ
// only in the host element they pass, so the supply cockpit renders identically embedded and
// standalone. It supplies the browser capabilities the injection-based core needs: the real
// `document`, a `fetch`-based supply report source, a `WebSocket` relay socket factory, and a
// rendered-transcript sink (message turns + tool/diff/permission cards) over the relay stream.
//
// The genuinely reusable, correctness-critical parts — the relay client and the resume-from-offset
// terminal session — are REUSED from `@nanobpm/agentic/cockpit` (resolved via the host page's import
// map). Only the SUPPLY projection + render + poll orchestration the package does NOT provide is
// re-expressed here in plain browser ESM (the app has no build step, so the typed core under
// `app/agentic/cockpit/` cannot be imported directly by the browser). It is kept faithful to that
// tested TypeScript core: same DOM shape (`data-worker`, `data-liveness`, `data-stream`, …), same
// liveness grading, same self-scheduling poll + persistent-terminal discipline.
//
// It renders the SUPPLY worker list ONLY — NOT the packaged demand×supply matrix / missing-agent reds
// / diversity-SLO light (deferred to enrolment epic #152).
//
// The transcript is RENDERED, not dumped (#660): both the live drill and the past-session replay feed
// their `nwfTranscriptEvent` chunks through `renderDerivedTranscript` — the SAME parse→derive→render
// path the typed core uses — so the operator sees readable message turns + tool/diff/permission cards
// instead of raw event JSON. That renderer is NOT re-copied here (the drift that caused #660): it is
// imported from `./generated/transcript-derive.js`, a build-step emit of the ONE typed core
// (`app/agentic/cockpit/transcript-derive.ts` + `app/agentic/transcript-events.ts`) that a drift-guard
// test keeps byte-identical to its source.
import { RelayChannelClient, TerminalSession } from "@nanobpm/agentic/cockpit";
import { createIncrementalTranscript } from "./generated/transcript-derive.js";

const DEFAULT_REFRESH_MS = 2000;
const DEFAULT_STALE_AFTER_MS = 15_000;
const DEFAULT_PAST_FETCH_TIMEOUT_MS = 15_000;
// Engine agent-history list cadence (#1368). Each refresh is a full engine agent-instances search,
// far heavier than the supply poll, so it runs on its OWN slower clock rather than every supply tick
// (a 2 s unconditional search per tab held the engine read lock most of the time). Focus changes and
// run selection still refresh it immediately.
const DEFAULT_AGENT_HISTORY_REFRESH_MS = 20_000;
// Adaptive backoff: the next agent-history refresh waits max(base, FACTOR × last duration), capped;
// a failure doubles the previous delay (capped). A fast response restores the base interval.
const DEFAULT_AGENT_HISTORY_MAX_MS = 120_000;
const AGENT_HISTORY_BACKOFF_FACTOR = 5;

/**
 * The delay before the next agent-history refresh (#1368) — pure, so the policy is pinned by tests.
 * @param {{ baseMs: number, maxMs: number, prevDelayMs: number, durationMs: number, failed: boolean }} p
 */
export function nextAgentHistoryDelay({ baseMs, maxMs, prevDelayMs, durationMs, failed }) {
  const wanted = failed ? Math.max(baseMs, prevDelayMs * 2) : Math.max(baseMs, AGENT_HISTORY_BACKOFF_FACTOR * durationMs);
  return Math.min(maxMs, wanted);
}

function isPosInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function decodeSegment(raw) {
  if (raw === "") return undefined;
  try {
    const value = decodeURIComponent(raw);
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

// Mirrors app/agentic/cockpit/cockpit-route.ts `parseCockpitRoute` (keep in lockstep).
function parseCockpitRoute(hash) {
  const route = hash.startsWith("#") ? hash.slice(1) : hash;
  const worker = "/cockpit/worker/";
  if (route.startsWith(worker)) {
    const instance = decodeSegment(route.slice(worker.length));
    return instance === undefined ? { kind: "main" } : { kind: "worker", instance };
  }
  const process = "/cockpit/process/";
  if (route.startsWith(process)) {
    const processInstanceKey = decodeSegment(route.slice(process.length));
    return processInstanceKey === undefined ? { kind: "main" } : { kind: "process", processInstanceKey };
  }
  return { kind: "main" };
}

// Mirrors app/agentic/cockpit/cockpit-route.ts `parseHostCockpitParam` (#833): the process key an
// "Agent" grid link put on the HOST page's `#/cockpit/<param>` route.
function parseHostCockpitParam(hash) {
  const route = hash.startsWith("#") ? hash.slice(1) : hash;
  const prefix = "/cockpit/";
  if (!route.startsWith(prefix)) return undefined;
  const raw = route.slice(prefix.length);
  if (raw.includes("/")) return undefined;
  return decodeSegment(raw);
}

// The host page's cockpit param, when this module runs in a same-origin App-View iframe. A
// cross-origin parent throws on `location` access — no focus then.
function hostCockpitParam() {
  try {
    const parent = window.parent;
    if (parent == null || parent === window) return undefined;
    const hash = parent.location?.hash;
    return typeof hash === "string" ? parseHostCockpitParam(hash) : undefined;
  } catch {
    return undefined;
  }
}

// ── supply projection (mirrors app/agentic/cockpit/supply-view.ts) ─────────────────────────────

function liveness(worker, staleAfterMs) {
  if (!worker.live) return "down";
  return worker.staleMs >= staleAfterMs ? "stale" : "live";
}

function correlationLabel(c) {
  const parts = [];
  if (c.processDefinitionId != null) parts.push(c.processDefinitionId);
  if (c.elementId != null) parts.push(c.elementId);
  if (c.processInstanceKey != null) parts.push(`inst ${c.processInstanceKey}`);
  if (c.planKey != null) parts.push(c.planKey);
  return parts.length > 0 ? parts.join(" \u00b7 ") : `job ${c.jobKey}`;
}

function workerView(worker, staleAfterMs, byJobKey) {
  const jobKeys = [...(worker.jobKeys ?? [])].sort((a, b) => a.localeCompare(b));
  const correlations = jobKeys
    .map((jobKey) => byJobKey.get(jobKey))
    .filter((c) => c != null)
    .map((c) => ({ jobKey: c.jobKey, stream: c.stream, label: correlationLabel(c) }));
  return {
    instance: worker.instance,
    identity: worker.identity,
    stream: worker.stream,
    family: worker.family ?? "\u2014",
    host: worker.host ?? "\u2014",
    jobKeys,
    jobs: jobKeys.length,
    drillable: jobKeys.length > 0,
    correlations,
    liveness: liveness(worker, staleAfterMs),
    staleMs: worker.staleMs,
    // Fail loud: default a missing harness verdict to STALE (mirrors the typed cockpit view and the
    // server's fail-loud assessment) so an older/cached response can't hide a stale/unknown worker.
    harnessStale: worker.harnessStale ?? true,
    ...(worker.harnessProtocol !== undefined ? { harnessProtocol: worker.harnessProtocol } : {}),
  };
}

function supplyView(report, staleAfterMs) {
  const byInstance = (a, b) => a.instance.localeCompare(b.instance);
  const byJobKey = new Map();
  for (const c of report.correlations ?? []) byJobKey.set(c.jobKey, c);
  const leaves = (report.leaves ?? [])
    .map((leaf) => {
      const workers = leaf.workers.map((w) => workerView(w, staleAfterMs, byJobKey)).sort(byInstance);
      return {
        token: leaf.token,
        workers,
        liveCount: workers.filter((w) => w.liveness === "live").length,
        total: workers.length,
      };
    })
    .sort((a, b) => a.token.localeCompare(b.token));
  const workers = (report.workers ?? []).map((w) => workerView(w, staleAfterMs, byJobKey)).sort(byInstance);
  return { leaves, workers, count: workers.length, live: workers.filter((w) => w.liveness === "live").length };
}

// ── supply render (mirrors app/agentic/cockpit/supply-render.ts) ───────────────────────────────

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className !== undefined) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function dot(doc, live) {
  const node = el(doc, "span", "cockpit-dot");
  node.setAttribute("data-liveness", live);
  return node;
}

function currentJob(worker) {
  const correlation = worker.correlations[0];
  if (correlation != null) return { jobKey: correlation.jobKey, stream: correlation.stream, label: correlation.label };
  const jobKey = worker.jobKeys[0];
  if (jobKey == null) return undefined;
  return { jobKey, stream: worker.stream, label: `job ${jobKey}` };
}

function workerDetailView(view, instance) {
  const worker = view.workers.find((w) => w.instance === instance);
  if (worker == null) return { kind: "missing", instance };
  const job = currentJob(worker);
  return job == null ? { kind: "found", worker } : { kind: "found", worker, currentJob: job };
}

function workerRow(doc, worker, onDrill, onOpenWorker) {
  const row = el(doc, "tr", "cockpit-supply-worker");
  row.setAttribute("data-worker", worker.instance);
  row.setAttribute("data-liveness", worker.liveness);
  row.setAttribute("data-stream", worker.stream);
  row.setAttribute("data-harness-stale", String(worker.harnessStale));

  const nameCell = el(doc, "td", "cockpit-td cockpit-supply-name");
  nameCell.appendChild(dot(doc, worker.liveness));
  const button = el(doc, "button", "cockpit-worker", worker.instance);
  button.setAttribute("type", "button");
  button.setAttribute("data-instance", worker.instance);
  button.setAttribute("data-stream", worker.stream);
  if (onOpenWorker) button.addEventListener("click", () => onOpenWorker(worker.instance));
  nameCell.appendChild(button);
  // The inline live-terminal drill — ONLY for a worker that currently holds a job. An idle worker's
  // `stream` is its bare instance id, which no producer writes to, so drilling it opens a permanently
  // blank "live" terminal. Suppress the affordance when there is nothing live to stream (mirrors
  // app/agentic/cockpit/supply-render.ts).
  if (worker.drillable) {
    const drill = el(doc, "button", "cockpit-worker-drill", "terminal");
    drill.setAttribute("type", "button");
    drill.setAttribute("data-instance", worker.instance);
    drill.setAttribute("data-stream", worker.stream);
    if (onDrill) drill.addEventListener("click", () => onDrill(worker.stream));
    nameCell.appendChild(drill);
  }
  // A stale harness silently swallows machine-readable artifacts (issue #802) — surface it as a
  // distinct badge (mirrors app/agentic/cockpit/supply-render.ts).
  if (worker.harnessStale) {
    const badge = el(
      doc,
      "span",
      "cockpit-supply-harness-stale",
      worker.harnessProtocol === undefined ? "stale harness" : `stale harness (v${worker.harnessProtocol})`,
    );
    badge.setAttribute("data-harness-stale", "true");
    badge.setAttribute("title", "Harness protocol below the configured minimum (or none advertised); jobs may dead-end.");
    nameCell.appendChild(badge);
  }
  row.appendChild(nameCell);

  row.appendChild(el(doc, "td", "cockpit-td cockpit-supply-family", worker.family));
  row.appendChild(el(doc, "td", "cockpit-td cockpit-supply-host", worker.host));
  const jobsCell = el(doc, "td", "cockpit-td cockpit-supply-jobs", worker.jobs === 0 ? "\u2014" : worker.jobKeys.join(", "));
  jobsCell.setAttribute("data-jobs", String(worker.jobs));
  row.appendChild(jobsCell);
  const processCell = el(doc, "td", "cockpit-td cockpit-supply-process");
  processCell.setAttribute("data-correlations", String(worker.correlations.length));
  if (worker.correlations.length === 0) {
    processCell.textContent = "\u2014";
  } else {
    for (const correlation of worker.correlations) {
      const link = el(doc, "button", "cockpit-correlation", correlation.label);
      link.setAttribute("type", "button");
      link.setAttribute("data-job-key", correlation.jobKey);
      link.setAttribute("data-stream", correlation.stream);
      if (onDrill) link.addEventListener("click", () => onDrill(correlation.stream));
      processCell.appendChild(link);
    }
  }
  row.appendChild(processCell);
  const livenessCell = el(doc, "td", "cockpit-td cockpit-supply-liveness", worker.liveness);
  livenessCell.setAttribute("data-liveness", worker.liveness);
  row.appendChild(livenessCell);
  return row;
}

function leafSection(doc, leaf, onDrill, onOpenWorker) {
  const section = el(doc, "section", "cockpit-leaf");
  section.setAttribute("data-leaf", leaf.token);
  const header = el(doc, "div", "cockpit-leaf-head");
  header.appendChild(el(doc, "span", "cockpit-leaf-name", leaf.token));
  header.appendChild(el(doc, "span", "cockpit-leaf-count", `${leaf.liveCount}/${leaf.total} live`));
  section.appendChild(header);
  const table = el(doc, "table", "cockpit-supply-table");
  const thead = el(doc, "thead", "cockpit-supply-thead");
  const head = el(doc, "tr", "cockpit-supply-head");
  for (const label of ["worker", "family", "host", "jobs", "process / plan", "liveness"]) head.appendChild(el(doc, "th", "cockpit-th", label));
  thead.appendChild(head);
  table.appendChild(thead);
  const tbody = el(doc, "tbody", "cockpit-supply-tbody");
  for (const worker of leaf.workers) tbody.appendChild(workerRow(doc, worker, onDrill, onOpenWorker));
  table.appendChild(tbody);
  section.appendChild(table);
  return section;
}

function renderSupply(host, doc, view, onDrill, onOpenWorker) {
  host.replaceChildren();
  const root = el(doc, "div", "cockpit-supply");
  root.setAttribute("data-worker-count", String(view.count));
  root.setAttribute("data-live-count", String(view.live));
  const header = el(doc, "header", "cockpit-header");
  header.appendChild(el(doc, "h1", "cockpit-title", "Workers — supply"));
  const summary = el(doc, "span", "cockpit-supply-summary", `${view.live}/${view.count} live`);
  summary.setAttribute("data-summary", "supply");
  header.appendChild(summary);
  root.appendChild(header);
  if (view.count === 0) {
    const empty = el(doc, "div", "cockpit-supply-empty", "No workers connected.");
    empty.setAttribute("data-empty", "true");
    root.appendChild(empty);
    host.appendChild(root);
    return;
  }
  const list = el(doc, "div", "cockpit-supply-list");
  for (const leaf of view.leaves) list.appendChild(leafSection(doc, leaf, onDrill, onOpenWorker));
  root.appendChild(list);
  host.appendChild(root);
}

function backButton(doc, onBack) {
  const button = el(doc, "button", "cockpit-worker-detail-back", "\u2190 Workers");
  button.setAttribute("type", "button");
  if (onBack) button.addEventListener("click", onBack);
  return button;
}

function renderWorkerDetail(host, doc, view, onBack, onDrill) {
  host.replaceChildren();
  const root = el(doc, "section", "cockpit-worker-detail");
  root.appendChild(backButton(doc, onBack));
  if (view.kind === "missing") {
    root.setAttribute("data-worker-missing", view.instance);
    root.appendChild(el(doc, "h1", "cockpit-title", `Worker ${view.instance}`));
    root.appendChild(el(doc, "div", "cockpit-worker-detail-empty", `Worker ${view.instance} is not in the current supply report.`));
    host.appendChild(root);
    return;
  }
  const worker = view.worker;
  root.setAttribute("data-worker-detail", worker.instance);
  root.setAttribute("data-liveness", worker.liveness);
  const header = el(doc, "header", "cockpit-worker-detail-header");
  header.appendChild(el(doc, "h1", "cockpit-title", worker.instance));
  const meta = el(doc, "dl", "cockpit-worker-detail-meta");
  for (const [klass, label, value] of [
    ["identity", "identity", worker.identity],
    ["host", "host", worker.host],
    ["family", "family", worker.family],
    ["liveness", "liveness", worker.liveness],
  ]) {
    const item = el(doc, "div", "cockpit-worker-detail-meta-item");
    item.setAttribute("data-field", klass);
    item.appendChild(el(doc, "dt", undefined, label));
    const dd = el(doc, "dd", `cockpit-worker-detail-${klass}`, value);
    if (klass === "liveness") dd.setAttribute("data-liveness", worker.liveness);
    item.appendChild(dd);
    meta.appendChild(item);
  }
  header.appendChild(meta);
  root.appendChild(header);
  const current = el(doc, "section", "cockpit-worker-current");
  current.appendChild(el(doc, "h2", "cockpit-panel-title", "Current job"));
  if (view.currentJob == null) {
    current.appendChild(el(doc, "div", "cockpit-worker-current-empty", "No active job."));
  } else {
    const job = view.currentJob;
    const button = el(doc, "button", "cockpit-worker-current-job", job.label);
    button.setAttribute("type", "button");
    button.setAttribute("data-job-key", job.jobKey);
    button.setAttribute("data-stream", job.stream);
    if (onDrill) button.addEventListener("click", () => onDrill(job.stream));
    current.appendChild(button);
  }
  root.appendChild(current);
  host.appendChild(root);
}

// ── past-sessions projection + render (mirrors app/agentic/cockpit/transcript-view.ts + -render.ts) ──

function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function humanDuration(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return undefined;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function sessionLabel(t) {
  const parts = [];
  if (t.processDefinitionId != null) parts.push(t.processDefinitionId);
  if (t.elementId != null) parts.push(t.elementId);
  if (t.processInstanceKey != null) parts.push(`inst ${t.processInstanceKey}`);
  if (t.planKey != null) parts.push(t.planKey);
  if (parts.length > 0) return parts.join(" \u00b7 ");
  if (t.jobKey != null) return `job ${t.jobKey}`;
  return t.stream;
}

function transcriptsView(report) {
  const sessions = (report.items ?? [])
    .map((t) => ({
      stream: t.stream,
      label: sessionLabel(t),
      jobKey: t.jobKey,
      status: t.status,
      lifecycle: t.lifecycle,
      size: humanBytes(t.byteLength),
      byteLength: t.byteLength,
      capturedAt: t.completedAt ?? t.createdAt,
    }))
    .sort((a, b) => {
      const byTime = String(b.capturedAt).localeCompare(String(a.capturedAt));
      return byTime !== 0 ? byTime : a.stream.localeCompare(b.stream);
    });
  return { sessions, count: sessions.length, retention: humanDuration(report.retentionMs) };
}

function sessionRow(doc, session, onReplay, activeStream) {
  const row = el(doc, "tr", "cockpit-past-session");
  row.setAttribute("data-stream", session.stream);
  row.setAttribute("data-status", session.status);
  if (session.jobKey != null) row.setAttribute("data-job-key", session.jobKey);
  if (activeStream === session.stream) row.setAttribute("data-active", "true");
  const nameCell = el(doc, "td", "cockpit-td cockpit-past-name");
  const button = el(doc, "button", "cockpit-past-replay", session.label);
  button.setAttribute("type", "button");
  button.setAttribute("data-stream", session.stream);
  if (onReplay) button.addEventListener("click", () => onReplay(session.stream));
  nameCell.appendChild(button);
  row.appendChild(nameCell);
  row.appendChild(el(doc, "td", "cockpit-td cockpit-past-status", session.status));
  row.appendChild(el(doc, "td", "cockpit-td cockpit-past-size", session.size));
  row.appendChild(el(doc, "td", "cockpit-td cockpit-past-captured", session.capturedAt));
  return row;
}

function renderTranscripts(host, doc, view, onReplay, activeStream, title = "Past sessions", emptyText = "No captured sessions yet.") {
  host.replaceChildren();
  const root = el(doc, "div", "cockpit-past");
  root.setAttribute("data-session-count", String(view.count));
  const header = el(doc, "header", "cockpit-past-header");
  header.appendChild(el(doc, "h2", "cockpit-past-title", title));
  const summary = el(doc, "span", "cockpit-past-summary", view.retention != null ? `${view.count} \u00b7 kept ${view.retention}` : `${view.count}`);
  summary.setAttribute("data-summary", "past");
  header.appendChild(summary);
  root.appendChild(header);
  if (view.count === 0) {
    const empty = el(doc, "div", "cockpit-past-empty", emptyText);
    empty.setAttribute("data-empty", "true");
    root.appendChild(empty);
    host.appendChild(root);
    return;
  }
  const table = el(doc, "table", "cockpit-past-table");
  const thead = el(doc, "thead", "cockpit-past-thead");
  const head = el(doc, "tr", "cockpit-past-head");
  for (const label of ["session", "status", "size", "captured"]) head.appendChild(el(doc, "th", "cockpit-th", label));
  thead.appendChild(head);
  table.appendChild(thead);
  const tbody = el(doc, "tbody", "cockpit-past-tbody");
  for (const session of view.sessions) tbody.appendChild(sessionRow(doc, session, onReplay, activeStream));
  table.appendChild(tbody);
  root.appendChild(table);
  host.appendChild(root);
}

// ── transcript rendering (#660, #757) ───────────────────────────────────────────────────────────
//
// An INCREMENTAL rendered-transcript sink over `host`: it feeds each relay `{offset, chunk}` into the
// shared {@link createIncrementalTranscript} projection — the SAME ordered-display fold the typed core
// uses (#757) — so the operator sees ONE growing text block per logical message with tool/diff/permission
// activity interleaved in chronological order, never one bordered card per streamed delta and never the
// raw `nwfTranscriptEvent` envelopes. The renderer patches only the ONE touched block's DOM node per
// chunk (append a new block, or grow/settle an existing one) instead of rebuilding the whole tree, so the
// operator's text selection and expansion survive live streaming.
//
// Redraws are BATCHED to an animation frame when the host provides one (bounded scheduling: many deltas
// arriving in one frame apply together, once), falling back to a synchronous flush where no rAF exists
// (Node/tests). Scroll is AUTO-FOLLOWED only when the operator is already at the tail — captured before
// each flush mutates the DOM — so reading back through history is not yanked to the bottom by new output.
// The derive/render logic is NOT re-copied here (that hand-copy was the #660 drift); this only schedules
// and collects chunks and hands them to the imported projection.
function transcriptSink(host, stream, opts = {}) {
  const doc = host.ownerDocument;
  const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const raf = win && typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame.bind(win) : undefined;
  const caf = win && typeof win.cancelAnimationFrame === "function" ? win.cancelAnimationFrame.bind(win) : undefined;

  let renderer = createIncrementalTranscript(host, doc, stream, opts);
  const pending = []; // buffered {offset, chunk} awaiting the next flush
  let gapPending = false; // a retention gap to open before the next flush's chunks
  let frame = 0; // scheduled animation-frame handle (0 = none)
  let disposed = false;

  // Is the operator following the tail (so new output should auto-scroll)? Only meaningful with real
  // layout; a host without numeric scroll metrics (the Node fake DOM) is treated as following.
  function atTail() {
    const sh = host.scrollHeight;
    const st = host.scrollTop;
    const ch = host.clientHeight;
    if (typeof sh !== "number" || typeof st !== "number" || typeof ch !== "number") return true;
    return st + ch >= sh - 4;
  }
  function followTail() {
    if (typeof host.scrollHeight === "number") host.scrollTop = host.scrollHeight;
  }

  function flush() {
    frame = 0;
    if (disposed) return;
    // Capture follow-state BEFORE mutating so only an operator already at the tail is auto-scrolled.
    const follow = atTail();
    if (gapPending) {
      renderer.noteGap();
      gapPending = false;
    }
    const batch = pending.splice(0, pending.length).sort((a, b) => a.offset - b.offset);
    for (const entry of batch) renderer.applyChunk(entry);
    if (follow) followTail();
  }

  function schedule() {
    if (disposed || frame !== 0) return;
    if (raf) frame = raf(flush);
    else flush(); // no animation-frame scheduler (Node/tests) — flush synchronously so the DOM is current
  }

  return {
    /** Fold in the resume ack: a gap flag opens a visible retention break before the following chunks. */
    ack: (message) => {
      if (message != null && message.gap === true) gapPending = true;
      schedule();
    },
    /** Buffer one relay data chunk (deduped by offset inside the idempotent projection) and schedule a flush. */
    add: (offset, chunk) => {
      pending.push({ offset, chunk });
      schedule();
    },
    /** Render a whole fetched transcript page in one pass (static replay) — rebuild from a fresh projection. */
    replace: (data) => {
      if (frame !== 0 && caf) caf(frame);
      frame = 0;
      pending.length = 0;
      gapPending = false;
      renderer = createIncrementalTranscript(host, doc, data.stream ?? stream, opts);
      if (data.gap) renderer.noteGap();
      const entries = [...(data.entries ?? [])].sort((a, b) => a.offset - b.offset);
      for (const entry of entries) renderer.applyChunk(entry);
      followTail();
    },
    /** Tear down the scheduler when the terminal region is claimed by another session (or disposed). */
    dispose: () => {
      disposed = true;
      if (frame !== 0 && caf) caf(frame);
      frame = 0;
      pending.length = 0;
    },
  };
}

// ── engine agent-history projection + render (mirrors app/agentic/cockpit/agent-history-view.ts + -render.ts) ──
//
// The CONSUMER half of the durable-agent-transcript work (issue #745/#747): the SETTLED agent-run list +
// a selected run's ordered conversation turns + metrics, sourced from the engine read model
// (`GET /agentic/agent-instances` + `…/{agentInstanceKey}/history`, served from `@nanobpm/urban`'s
// EngineClient `searchAgentInstances` / `searchAgentInstanceHistory`), keyed by agentInstanceKey — NOT
// a relay stream id (#744 moot for historical reads). The relay past-sessions panel above stays the
// LIVE overlay only. Kept a faithful hand-twin of the server view/render modules (mount.js cannot
// import them); the server modules carry the Node-tested SSOT.

function humanCount(n) {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

function humanMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function instanceLabel(i) {
  const parts = [];
  if (i.processDefinitionId != null && i.processDefinitionId !== "") parts.push(i.processDefinitionId);
  if (i.elementId != null && i.elementId !== "") parts.push(i.elementId);
  if (i.processInstanceKey != null && i.processInstanceKey !== "") parts.push(`inst ${i.processInstanceKey}`);
  if (parts.length > 0) return parts.join(" \u00b7 ");
  return i.agentInstanceKey;
}

function instanceMetrics(m) {
  if (m == null) return undefined;
  return `${humanCount(m.inputTokens)} in \u00b7 ${humanCount(m.outputTokens)} out \u00b7 ${m.modelCalls} calls \u00b7 ${m.toolCalls} tools`;
}

function agentSessionView(i) {
  const capturedAt = i.completionDate ?? i.lastUpdatedDate ?? i.creationDate;
  return {
    agentInstanceKey: i.agentInstanceKey,
    label: instanceLabel(i),
    status: i.status,
    metrics: instanceMetrics(i.metrics),
    capturedAt: capturedAt != null && capturedAt !== "" ? capturedAt : undefined,
  };
}

function agentSessionsView(report) {
  const sessions = (report.items ?? [])
    .map(agentSessionView)
    .sort((a, b) => {
      const byTime = String(b.capturedAt ?? "").localeCompare(String(a.capturedAt ?? ""));
      return byTime !== 0 ? byTime : a.agentInstanceKey.localeCompare(b.agentInstanceKey);
    });
  return { sessions, count: sessions.length };
}

function turnText(r) {
  return (r.content ?? [])
    .filter((b) => b.contentType === "TEXT" && b.text != null && b.text !== "")
    .map((b) => b.text)
    .join("\n");
}

function turnMetrics(m) {
  if (m == null) return undefined;
  const dur = humanMs(m.durationMs);
  const base = `${humanCount(m.inputTokens)} in \u00b7 ${humanCount(m.outputTokens)} out`;
  return dur != null ? `${base} \u00b7 ${dur}` : base;
}

function turnTime(iso) {
  if (iso == null || iso === "") return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function agentHistoryView(report) {
  const turns = (report.items ?? []).map((r) => ({
    historyItemKey: r.historyItemKey,
    loopIteration: r.loopIteration,
    role: r.role,
    text: turnText(r),
    toolCalls: (r.toolCalls ?? []).map((c) => ({ toolCallId: c.toolCallId, toolName: c.toolName, elementId: c.elementId })),
    metrics: turnMetrics(r.metrics),
    producedAt: r.producedAt != null && r.producedAt !== "" ? r.producedAt : undefined,
    time: turnTime(r.producedAt),
  }));
  return {
    agentInstanceKey: report.agentInstanceKey,
    instance: report.instance != null ? agentSessionView(report.instance) : undefined,
    turns,
    count: turns.length,
  };
}

function agentSessionRow(doc, s, onSelect, activeInstanceKey) {
  const row = el(doc, "tr", "cockpit-agent-session");
  row.setAttribute("data-agent-instance-key", s.agentInstanceKey);
  row.setAttribute("data-status", s.status);
  if (activeInstanceKey === s.agentInstanceKey) row.setAttribute("data-active", "true");
  const nameCell = el(doc, "td", "cockpit-td cockpit-agent-name");
  const button = el(doc, "button", "cockpit-agent-select", s.label);
  button.setAttribute("type", "button");
  button.setAttribute("data-agent-instance-key", s.agentInstanceKey);
  if (onSelect) button.addEventListener("click", () => onSelect(s.agentInstanceKey));
  nameCell.appendChild(button);
  row.appendChild(nameCell);
  row.appendChild(el(doc, "td", "cockpit-td cockpit-agent-status", s.status));
  row.appendChild(el(doc, "td", "cockpit-td cockpit-agent-metrics", s.metrics ?? ""));
  row.appendChild(el(doc, "td", "cockpit-td cockpit-agent-captured", s.capturedAt ?? ""));
  return row;
}

function renderAgentSessions(host, doc, view, onSelect, activeInstanceKey) {
  host.replaceChildren();
  const root = el(doc, "div", "cockpit-agent-history");
  root.setAttribute("data-session-count", String(view.count));
  const header = el(doc, "header", "cockpit-agent-header");
  header.appendChild(el(doc, "h2", "cockpit-agent-title", "Agent history"));
  const summary = el(doc, "span", "cockpit-agent-summary", String(view.count));
  summary.setAttribute("data-summary", "agent-history");
  header.appendChild(summary);
  root.appendChild(header);
  if (view.count === 0) {
    const empty = el(doc, "div", "cockpit-agent-empty", "No agent runs recorded yet.");
    empty.setAttribute("data-empty", "true");
    root.appendChild(empty);
    host.appendChild(root);
    return;
  }
  const table = el(doc, "table", "cockpit-agent-table");
  const thead = el(doc, "thead", "cockpit-agent-thead");
  const head = el(doc, "tr", "cockpit-agent-head");
  for (const label of ["run", "status", "metrics", "captured"]) head.appendChild(el(doc, "th", "cockpit-th", label));
  thead.appendChild(head);
  table.appendChild(thead);
  const tbody = el(doc, "tbody", "cockpit-agent-tbody");
  for (const s of view.sessions) tbody.appendChild(agentSessionRow(doc, s, onSelect, activeInstanceKey));
  table.appendChild(tbody);
  root.appendChild(table);
  host.appendChild(root);
}

// One turn as a native collapsible <details> (collapsed by default); its <summary> heading (role,
// iteration, timestamp, metrics) toggles the details body on click (#831).
function agentTurnBlock(doc, t) {
  const block = el(doc, "details", "cockpit-agent-turn");
  block.setAttribute("data-history-item-key", t.historyItemKey);
  block.setAttribute("data-role", t.role);
  block.setAttribute("data-loop-iteration", String(t.loopIteration));
  const meta = el(doc, "summary", "cockpit-agent-turn-meta");
  meta.appendChild(el(doc, "span", "cockpit-agent-turn-role", t.role));
  meta.appendChild(el(doc, "span", "cockpit-agent-turn-iter", `#${t.loopIteration}`));
  if (t.time != null) {
    const time = el(doc, "time", "cockpit-agent-turn-time", t.time);
    if (t.producedAt != null) {
      time.setAttribute("datetime", t.producedAt);
      time.setAttribute("title", t.producedAt);
    }
    meta.appendChild(time);
  }
  if (t.metrics != null) meta.appendChild(el(doc, "span", "cockpit-agent-turn-metrics", t.metrics));
  block.appendChild(meta);
  const body = el(doc, "div", "cockpit-agent-turn-body");
  if (t.text !== "") body.appendChild(el(doc, "pre", "cockpit-agent-turn-text", t.text));
  if (t.toolCalls.length > 0) {
    const tools = el(doc, "ul", "cockpit-agent-turn-tools");
    for (const call of t.toolCalls) {
      const li = el(doc, "li", "cockpit-agent-turn-tool", call.elementId != null && call.elementId !== "" ? `${call.toolName} (${call.elementId})` : call.toolName);
      li.setAttribute("data-tool-call-id", call.toolCallId);
      tools.appendChild(li);
    }
    body.appendChild(tools);
  }
  block.appendChild(body);
  return block;
}

function renderAgentHistory(host, doc, view) {
  host.replaceChildren();
  const root = el(doc, "div", "cockpit-agent-transcript");
  root.setAttribute("data-agent-instance-key", view.agentInstanceKey);
  root.setAttribute("data-turn-count", String(view.count));
  const header = el(doc, "header", "cockpit-agent-transcript-header");
  header.appendChild(el(doc, "h3", "cockpit-agent-transcript-title", view.instance?.label ?? view.agentInstanceKey));
  if (view.instance?.metrics != null) {
    const m = el(doc, "span", "cockpit-agent-transcript-metrics", view.instance.metrics);
    m.setAttribute("data-summary", "agent-instance-metrics");
    header.appendChild(m);
  }
  root.appendChild(header);
  if (view.count === 0) {
    const empty = el(doc, "div", "cockpit-agent-transcript-empty", "No history for this run.");
    empty.setAttribute("data-empty", "true");
    root.appendChild(empty);
    host.appendChild(root);
    return;
  }
  const turns = el(doc, "div", "cockpit-agent-turns");
  for (const t of view.turns) turns.appendChild(agentTurnBlock(doc, t));
  root.appendChild(turns);
  host.appendChild(root);
}

// ── boot orchestration (mirrors app/agentic/cockpit/supply-boot.ts) ────────────────────────────

/** A WebSocket relay socket factory for the agentic channel at `url`. */
function relaySocketFactory(url) {
  return () => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    return {
      send: (bytes) => ws.send(bytes),
      close: () => ws.close(),
      onMessage: (cb) => ws.addEventListener("message", (event) => cb(new Uint8Array(event.data))),
      onOpen: (cb) => ws.addEventListener("open", () => cb()),
      onClose: (cb) => ws.addEventListener("close", () => cb()),
    };
  };
}

/**
 * Mount the SUPPLY cockpit into `host` and start polling.
 *
 * @param {Element} host — where the cockpit renders (standalone: document.body; embedded: the App-View host).
 * @param {object} [opts]
 * @param {string} [opts.reportUrl] — the supply JSON endpoint the app serves (default
 *   `new URL("../app/api/agentic/supply", import.meta.url).href`, module-anchored so it
 *   resolves to the app root `<appMount>/app/api/agentic/supply`, not the `/cockpit/` shell base).
 * @param {string} [opts.relayUrl]  — the agentic channel WebSocket URL (with auth token + capability query).
 * @param {string} [opts.hookSecret] — shared secret sent as `x-hook-secret` on the report fetch when the
 *   app's supply endpoint is guarded by NANO_PR_WEBHOOK_SECRET (omit for open deployments).
 * @param {string} [opts.relayToken] — identity token appended to the default relay URL as `?token=…`.
 * @param {string} [opts.relayCapability] — capability credential appended to the default relay URL as `&capability=…`.
 * @param {number} [opts.refreshMs] — supply poll interval (default 2000).
 * @param {number} [opts.agentHistoryRefreshMs] — base interval of the (heavier) engine agent-history
 *   list refresh (default 20000); stretched adaptively after a slow/failed refresh (#1368).
 * @param {number} [opts.agentHistoryMaxMs] — cap on the stretched agent-history interval (default 120000).
 * @param {number} [opts.staleAfterMs] — a worker is rendered "stale" once its last heartbeat is at
 *   least this many ms old (default 15000).
 * @param {number} [opts.pastFetchTimeoutMs] — upper bound (ms) on a single bounded engine JSON fetch:
 *   both a past-sessions transcripts fetch AND (via `boundedJson`) an engine agent-history fetch are
 *   aborted past this so a hung endpoint can't wedge the past or agent-history panel (default 15000).
 * @param {string} [opts.transcriptsUrl] — the captured-session list endpoint backing the always-on
 *   "past sessions" history + replay (default
 *   `new URL("../app/api/agentic/transcripts", import.meta.url).href`, module-anchored so it
 *   resolves to the app root `<appMount>/app/api/agentic/transcripts`, not the `/cockpit/` shell
 *   base). The per-session replay read uses the proxy-safe `?stream=` query form on this same URL
 *   (#744 — never a `/…/<id>` path segment, which a decoding gateway splits on encoded slashes).
 * @param {string} [opts.agentInstancesUrl] — the engine-native SETTLED agent-history list endpoint
 *   (default `new URL("../app/api/agentic/agent-instances", import.meta.url).href`, module-anchored
 *   like the others). Selecting a run reads `…/agent-instances/{agentInstanceKey}/history` off this
 *   same base (issue #745/#747). Keyed by agentInstanceKey — the engine read seam, not a relay stream.
 * @returns a handle with `.dispose()`.
 */
export function mountCockpit(host, opts = {}) {
  if (host == null || typeof host.replaceChildren !== "function") {
    throw new Error(
      `mountCockpit(host): host must be a mounted DOM element (got ${host === null ? "null" : typeof host}).`,
    );
  }
  const doc = document;
  // Default endpoints are anchored to THIS MODULE's URL (import.meta.url), NOT the document base.
  // The API is served at the app root (`<appMount>/app/api/agentic/…`), but the cockpit shell
  // (embed.html / standalone.html) — and therefore this mount.js — is served one directory deep at
  // `<appMount>/cockpit/`. A document-base-relative default (`"app/api/agentic/supply"`) resolves
  // against that `…/cockpit/` base to `…/cockpit/app/api/agentic/supply` → 404 on EVERY surface
  // (standalone, local urban-SPA App-View embed, and the Studio console App-View, which serves the
  // shell at `<app-view-base>/cockpit/…`), leaving the cockpit empty (#467). An absolute leading-slash
  // path is worse still — through Studio it resolves against the console ORIGIN (:8080), not the
  // app-view base that proxies the API (#279). mount.js is ALWAYS at `<appMount>/cockpit/mount.js`
  // while the API is ALWAYS at `<appMount>/app/api/…`, so `../app/api/…` off import.meta.url lands on
  // the right endpoint on all three surfaces regardless of the document base — the console never
  // injects window.__NANO_APP_VIEW__, so this default is what actually runs there too.
  const reportUrl = opts.reportUrl ?? new URL("../app/api/agentic/supply", import.meta.url).href;
  const transcriptsUrl = opts.transcriptsUrl ?? new URL("../app/api/agentic/transcripts", import.meta.url).href;
  const agentInstancesUrl = opts.agentInstancesUrl ?? new URL("../app/api/agentic/agent-instances", import.meta.url).href;
  const hookSecret = opts.hookSecret;
  const relayUrl = opts.relayUrl ?? defaultRelayUrl(opts.relayToken, opts.relayCapability);
  const refreshMs = opts.refreshMs ?? DEFAULT_REFRESH_MS;
  // refreshMs feeds setTimeout as a poll delay. A negative/NaN/fractional/unsafe value silently
  // collapses to a ~0ms delay, turning the poll into a hot loop that hammers the supply endpoint.
  // Require a positive safe integer up-front (mirroring the TS boot layer) so a bad opt fails loudly.
  if (!isPosInt(refreshMs)) {
    throw new RangeError(`mountCockpit(opts.refreshMs): must be a positive safe integer, got ${refreshMs}.`);
  }
  const agentHistoryBaseMs = opts.agentHistoryRefreshMs ?? DEFAULT_AGENT_HISTORY_REFRESH_MS;
  const agentHistoryMaxMs = opts.agentHistoryMaxMs ?? DEFAULT_AGENT_HISTORY_MAX_MS;
  if (!isPosInt(agentHistoryBaseMs) || !isPosInt(agentHistoryMaxMs) || agentHistoryMaxMs < agentHistoryBaseMs) {
    throw new RangeError(
      `mountCockpit(opts.agentHistoryRefreshMs/agentHistoryMaxMs): must be positive safe integers with max >= base, got ${agentHistoryBaseMs}/${agentHistoryMaxMs}.`,
    );
  }
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  // Upper bound on a single "past sessions" transcripts fetch. refreshPast() is single-flight, so a
  // fetch that HANGS (never settles) would otherwise leave `pastRefreshing` stuck true forever and
  // permanently disable the past panel; a bounded (aborting) fetch clears the flag so the next poll retries.
  const pastFetchTimeoutMs = opts.pastFetchTimeoutMs ?? DEFAULT_PAST_FETCH_TIMEOUT_MS;
  if (!isPosInt(pastFetchTimeoutMs)) {
    throw new RangeError(
      `mountCockpit(opts.pastFetchTimeoutMs): must be a positive safe integer, got ${pastFetchTimeoutMs}.`,
    );
  }
  const connectRelay = relaySocketFactory(relayUrl);
  const onError = (err) => console.error("[cockpit]", err);

  const jsonHeaders = () => {
    const headers = { accept: "application/json" };
    if (hookSecret) headers["x-hook-secret"] = hookSecret;
    return headers;
  };

  // Stable skeleton: a volatile supply-list region the poll re-renders, then the PERSISTENT terminal
  // region a refresh never touches (so a drilled-in/replayed transcript survives a list refresh), then
  // the volatile "past sessions" region. Ordered so the rendered transcript sits DIRECTLY BENEATH the
  // "Workers — supply" table (#660), with past-sessions relocated below it. The terminal panel title
  // distinguishes live vs replayed.
  host.replaceChildren();
  const shell = el(doc, "div", "cockpit-shell");
  const listRegion = el(doc, "div", "cockpit-supply-region");
  const pastRegion = el(doc, "div", "cockpit-past-region");
  // The engine-native SETTLED agent-history panel (issue #745): a list region + a detail region,
  // sourced from the engine read model and keyed by agentInstanceKey (distinct from the relay
  // past-sessions overlay above).
  const agentRegion = el(doc, "div", "cockpit-agent-region");
  const agentDetailRegion = el(doc, "div", "cockpit-agent-detail-region");
  const terminalPanel = el(doc, "section", "cockpit-terminal");
  terminalPanel.setAttribute("data-terminal-mode", "idle");
  const terminalTitle = el(doc, "h2", "cockpit-panel-title", "Worker terminal");
  terminalPanel.appendChild(terminalTitle);
  const terminalHost = el(doc, "div", "cockpit-terminal-host");
  terminalHost.setAttribute("data-terminal", "host");
  terminalPanel.appendChild(terminalHost);
  // Status note under the terminal, shown while a LIVE drill has connected but no output has arrived
  // yet (a quiet job between frames), so a blank panel reads as "waiting" not "broken". Cleared on
  // the first frame and on every mode change (mirrors app/agentic/cockpit/supply-boot.ts).
  const terminalNote = el(doc, "p", "cockpit-terminal-note");
  terminalNote.setAttribute("data-terminal-note", "none");
  terminalPanel.appendChild(terminalNote);
  // Process-focus banner (#833): shown when the cockpit was opened from an "Agent" grid link.
  const focusBanner = el(doc, "div", "cockpit-focus");
  focusBanner.setAttribute("data-focus", "none");
  shell.appendChild(focusBanner);
  shell.appendChild(listRegion);
  shell.appendChild(terminalPanel);
  shell.appendChild(pastRegion);
  shell.appendChild(agentRegion);
  shell.appendChild(agentDetailRegion);
  host.appendChild(shell);

  let running = false;
  let disposed = false;
  let timer;
  let generation = 0;
  let drill; // { stream, client }
  let terminal; // the current rendered-transcript sink
  let mode; // "live" | "replay" | undefined
  let shownStream;
  let route = parseCockpitRoute(location.hash);
  let view;
  // Bumped by every drillInto()/replayInto()/dispose() that claims the terminal region, so a slow
  // replay fetch that resolves after a newer selection drops its result instead of clobbering it.
  let opToken = 0;
  // True while a refreshPast() fetch is outstanding, so the supply poll never stacks past-fetches
  // against a slow/hung transcripts endpoint.
  let pastRefreshing = false;
  let pastRefreshPending = false;
  // Single-flight latch for the engine agent-history list refresh (mirrors pastRefreshing), and the
  // agent instance whose settled history is currently shown in the detail region.
  let agentRefreshing = false;
  // When the periodic (supply-tick-driven) agent-history refresh is next due, and the current delay
  // (#1368). 0 = due now; reset on focus change / tab becoming visible.
  let agentHistoryDueAt = 0;
  let agentHistoryDelayMs = agentHistoryBaseMs;
  // Polling paused because the document is hidden (#1368); resumed on visibilitychange → visible.
  let pausedHidden = false;
  let agentRefreshPending = false;
  let shownAgentInstanceKey;
  // In-flight guard for an auto-triggered agent-history read, distinct from `shownAgentInstanceKey`.
  // The focus auto-opens the newest run's history once; marking it `shown` only AFTER the read renders
  // (in viewAgentHistory) means a failed/timed-out read leaves `shown` unset so a later poll retries —
  // while this in-flight key still prevents a duplicate request stacking on the one outstanding (#834).
  let autoHistoryKey;
  // Process focus (#833). `focusKey` is the linked process instance; `focusKeys` grows to every
  // process instance in its tree that hosts one of its agents (a call-activity CHILD runs the agent
  // job, so its correlation carries the child key). While `focusAuto` holds, the terminal follows the
  // focus (live drill if a job is running, else the newest captured transcript); any operator
  // selection clears it so the cockpit never yanks the panel away from what they chose.
  let lastReport;
  let focusKey;
  let focusKeys = new Set();
  let focusAuto = false;
  // The per-tree transcript-scan lock, scoped to the focus generation that holds it rather than a
  // shared boolean: a stale scan from a superseded focus must NOT block the new focus's scan, and its
  // late settle must NOT release the new focus's lock (review #834). `undefined` = free.
  let focusReplayGen;
  // Bumped by every setFocus(); captured before each focus-scoped async read (agent-instances list,
  // per-tree transcript scan, history detail) so a response that resolves after the focus changed —
  // including an A→B→A flip where the key matches again — is dropped instead of mutating the new
  // focus's `focusKeys`, terminal, or agent detail (review #834).
  let focusGen = 0;
  // The stream of a live drill the FOCUS auto-selected (vs. one the operator picked). When that job
  // finishes (its correlation drops out) the auto drill is torn down so the focus can fall back to the
  // newest capture; a manually chosen stream is never auto-closed.
  let autoDrillStream;
  // Rate-limit the per-tree transcript scan: a fan-out focus with many children and no captures would
  // otherwise re-scan every child on every supply poll. Scan at most once per focusScanMinMs.
  const focusScanMinMs = staleAfterMs;
  let focusScanAt = 0;
  // Monotonic token for the agent-history DETAIL read, so a slow response for a previously selected
  // run can't overwrite a newer selection within the same focus.
  let detailToken = 0;

  function setMode(next, stream) {
    mode = next;
    shownStream = stream;
    terminalPanel.setAttribute("data-terminal-mode", next ?? "idle");
    if (next === "live") terminalTitle.textContent = "Worker terminal — live";
    else if (next === "replay") terminalTitle.textContent = "Worker terminal — replay (past session)";
    else terminalTitle.textContent = "Worker terminal";
    // Any mode change replaces what's behind the panel, so the prior "waiting" note is stale — clear
    // it. A live drill re-arms it once its fresh terminal is mounted.
    setNote(undefined);
  }

  function setNote(text, state = "waiting") {
    if (text == null) {
      terminalNote.textContent = "";
      terminalNote.setAttribute("data-terminal-note", "none");
      return;
    }
    terminalNote.textContent = text;
    terminalNote.setAttribute("data-terminal-note", state);
  }

  function teardownTerminal() {
    drill?.client.close();
    drill = undefined;
    terminal?.dispose?.();
    terminal = undefined;
    terminalHost.replaceChildren();
  }

  function routeInstance() {
    return route.kind === "worker" ? route.instance : undefined;
  }

  function renderRoute() {
    if (view == null) return;
    if (route.kind === "worker") {
      renderWorkerDetail(listRegion, doc, workerDetailView(view, route.instance), backToMain, userDrill);
      return;
    }
    renderSupply(listRegion, doc, view, userDrill, openWorker);
  }

  function openWorker(instance) {
    const hash = `#/cockpit/worker/${encodeURIComponent(instance)}`;
    if (location.hash === hash) {
      route = { kind: "worker", instance };
      renderRoute();
      void refreshPast(instance);
      return;
    }
    location.hash = hash;
  }

  function backToMain() {
    if (location.hash === "#/cockpit") {
      route = { kind: "main" };
      renderRoute();
      void refreshPast();
      return;
    }
    location.hash = "#/cockpit";
  }

  function onHashChange() {
    route = parseCockpitRoute(location.hash);
    if (route.kind === "process") {
      if (route.processInstanceKey !== focusKey) setFocus(route.processInstanceKey);
    } else if (focusKey != null) {
      // Navigated to the main/worker route: the URL no longer selects a process, so drop the focus —
      // otherwise the banner and the background focus polls keep following a process the view left (#834).
      setFocus(undefined);
    }
    try {
      renderRoute();
    } catch (err) {
      onError(err);
    }
    void refreshPast(routeInstance());
  }

  window.addEventListener("hashchange", onHashChange);

  function userDrill(stream) {
    focusAuto = false;
    autoDrillStream = undefined;
    drillInto(stream);
  }

  function userReplay(stream) {
    focusAuto = false;
    autoDrillStream = undefined;
    return replayInto(stream);
  }

  function renderFocus() {
    focusBanner.replaceChildren();
    if (focusKey == null) {
      focusBanner.setAttribute("data-focus", "none");
      return;
    }
    focusBanner.setAttribute("data-focus", focusKey);
    focusBanner.appendChild(el(doc, "span", "cockpit-focus-label", `Focused on process instance ${focusKey}`));
    const clear = el(doc, "button", "cockpit-focus-clear", "Show all");
    clear.setAttribute("type", "button");
    clear.addEventListener("click", () => clearFocus());
    focusBanner.appendChild(clear);
  }

  // "Show all" must clear the URL that selected the focus, not just the banner — otherwise the focus
  // route survives in the address bar and a refresh/share reopens the process the operator just
  // dismissed (review #834). Standalone, the focus lives in our own `#/cockpit/process/<key>` hash, so
  // navigating it to `#/cockpit` fires onHashChange, which clears the focus. Embedded, the focus derives
  // from the host page's `#/cockpit/<param>` hash; rewrite the parent hash to `#/cockpit` so it stops
  // re-seeding the focus (a cross-origin parent throws on access — fall back to a local clear).
  function clearFocus() {
    if (route.kind === "process") {
      location.hash = "#/cockpit";
      return;
    }
    try {
      const parent = window.parent;
      if (parent != null && parent !== window && parseHostCockpitParam(parent.location?.hash ?? "") != null) {
        parent.location.hash = "#/cockpit";
      }
    } catch {
      // cross-origin host — can't touch its hash; fall through to a local focus clear.
    }
    setFocus(undefined);
  }

  function setFocus(key) {
    // A new focus invalidates every in-flight focus-scoped read (list/scan/detail) and the terminal
    // that was following the old focus. Bump the generation first so any awaited result now resolving
    // is rejected, then hard-reset the panels the old focus owned.
    focusGen++;
    focusKey = key;
    focusKeys = new Set(key == null ? [] : [key]);
    focusAuto = key != null;
    autoDrillStream = undefined;
    focusScanAt = 0;
    shownAgentInstanceKey = undefined;
    autoHistoryKey = undefined;
    // Clear the agent-history LIST alongside the detail: leaving the old focus's list up until the new
    // focus's reads land would let a click on a stale row start a detail read under the new focus's
    // generation, surfacing A's history beneath B's banner (review #834).
    agentRegion.replaceChildren();
    agentDetailRegion.replaceChildren();
    teardownTerminal();
    setMode(undefined, undefined);
    renderFocus();
    void focusTick();
  }

  // Follow the focus: drill into a live job of any process in the focused tree; otherwise replay
  // the newest captured transcript of that tree (only while the terminal is idle).
  async function autoFocusTerminal() {
    if (!focusAuto || disposed) return;
    const gen = focusGen;
    // A job matches on its own process instance OR its call-hierarchy root (#948): the grid link names
    // the root run, while the agent often runs in a callActivity child the engine has no AgentInstance
    // for yet — the server-resolved `rootProcessInstanceKey` is then the only link back to the focus.
    const inFocus = (c) =>
      (c.processInstanceKey != null && focusKeys.has(c.processInstanceKey)) ||
      (c.rootProcessInstanceKey != null && focusKeys.has(c.rootProcessInstanceKey));
    const matching = (lastReport?.correlations ?? []).filter(
      (c) => inFocus(c) && typeof c.stream === "string" && c.stream !== "",
    );
    // Fold EVERY matching job's child into the focused tree — not just the one drilled into — so the
    // past-session fallback finds each capture once they complete (captures are listed per process
    // instance); parallel children finishing before the next poll must all stay discoverable.
    for (const c of matching) if (c.processInstanceKey != null) focusKeys.add(c.processInstanceKey);
    const live = matching[0];
    if (live) {
      autoDrillStream = live.stream;
      drillInto(live.stream);
      return;
    }
    // The auto-followed live job finished — its correlation is gone but the terminal is still parked in
    // `live` mode on that stream. Close only THIS auto drill (never an operator's manual selection) so
    // the focus can fall back to the newest capture below.
    if (autoDrillStream != null && mode === "live" && drill?.stream === autoDrillStream) {
      autoDrillStream = undefined;
      teardownTerminal();
      setMode(undefined, undefined);
    }
    if (mode != null) return;
    // A scan already running for THIS focus generation blocks a duplicate; a lock still held by a
    // superseded focus (gen mismatch) must NOT block this focus's scan (review #834).
    if (focusReplayGen === gen) return;
    // Throttle the per-tree transcript scan (a focus with many children and no captures would otherwise
    // re-scan every child every poll). The first scan after a focus change runs immediately (focusScanAt=0).
    if (Date.now() - focusScanAt < focusScanMinMs) return;
    focusScanAt = Date.now();
    focusReplayGen = gen;
    try {
      const transcripts = [];
      for (const key of focusKeys) {
        const url = new URL(transcriptsUrl, location.href);
        url.searchParams.set("processInstanceKey", key);
        const report = await boundedJson(url.href);
        if (gen !== focusGen || disposed) return;
        transcripts.push(...(report.items ?? []));
      }
      const newest = transcriptsView({ items: transcripts, page: { totalItems: transcripts.length } }).sessions[0];
      if (newest && gen === focusGen && focusAuto && mode == null && !disposed) await replayInto(newest.stream);
    } catch (err) {
      onError(err);
    } finally {
      // Only release the lock if THIS scan still owns it: a newer focus may have claimed it while we
      // awaited, and clearing it then would let a duplicate scan stack under the new focus.
      if (focusReplayGen === gen) focusReplayGen = undefined;
    }
  }

  async function focusTick() {
    await refreshAgentHistory();
    await autoFocusTerminal();
  }

  function drillInto(stream) {
    if (disposed || (mode === "live" && drill?.stream === stream)) return;
    // Claim the terminal region: bump the op token so an in-flight replay drops its stale result.
    opToken++;
    teardownTerminal();
    try {
      terminalHost.replaceChildren();
      // Render the LIVE stream through the shared derive+render path (#660): each relay chunk is folded
      // into a rendered transcript (message turns + tool/diff/permission cards), never dumped as raw
      // `nwfTranscriptEvent` JSON. The sink accumulates offsets and redraws via `renderDerivedTranscript`.
      const rendered = transcriptSink(terminalHost, stream);
      terminal = rendered;
      let cleared = false;
      let session;
      const client = new RelayChannelClient({
        connect: connectRelay,
        onRelay: (message) => {
          // Promote the note to "waiting for live output" only once the hub ACKs the subscribe. Until
          // then it honestly reads "connecting", so a socket that never opens/subscribes stops
          // masquerading as a connected-but-quiet stream (#600). Gate on `!cleared` so a reconnect's
          // resubscribe ack does not re-arm the note after real output has already flowed.
          if (message?.op === "subscribed") {
            if (!cleared) setNote("Waiting for live output…", "waiting");
            rendered.ack(message);
          } else if (message != null && typeof message.offset === "number" && typeof message.chunk === "string") {
            // The first data chunk clears the "waiting" note and folds into the rendered transcript.
            // Guard on `typeof chunk === "string"`: the derive/parser assumes string chunks (e.g.
            // `trimStart()`), so a non-string/binary frame is dropped here rather than thrown downstream.
            if (!cleared) {
              cleared = true;
              setNote(undefined);
            }
            rendered.add(message.offset, message.chunk);
          }
          // Still drive the TerminalSession so its subscribe/credit/resume-from-offset protocol runs
          // (it is what makes the relay deliver chunks and survive a reconnect); its sink is a no-op
          // because the rendered transcript above — not a byte terminal — is the operator's view.
          session?.handle(message);
        },
        onOpen: () => session?.attach(),
        onError,
      });
      session = new TerminalSession({ stream, sink: { write: () => {} }, send: (message) => client.sendRelay(message) });
      client.open();
      drill = { stream, client };
      setMode("live", stream);
      // Arm the note as "connecting" (after setMode, which clears it) BEFORE the socket opens. It only
      // becomes "waiting for live output" when the subscribe is ACKed (onRelay above) and clears on the
      // first byte, so a dead socket reads as "connecting", never a falsely-"connected" quiet stream (#600).
      setNote("Connecting…", "connecting");
    } catch (err) {
      // The new terminal failed to build after the prior one was torn down: reset the region to idle
      // (and drop any partially-built terminal) so the UI never shows a stale "live"/"replay"
      // indicator with nothing behind it — symmetric with replayInto(), which clears mode up-front.
      teardownTerminal();
      setMode(undefined, undefined);
      onError(err);
    }
  }

  async function replayInto(stream) {
    if (disposed) return;
    // Claim the terminal region under a fresh op token, captured for the post-fetch re-check below.
    const token = ++opToken;
    // Drop any live drill + prior terminal before fetching so replay never overlaps a live stream.
    teardownTerminal();
    setMode(undefined, undefined);
    let data;
    try {
      // Bound the fetch: a transcript endpoint that never responds would otherwise leave replay() pending
      // forever with an in-flight request and the terminal wedged out of live mode. Abort after
      // pastFetchTimeoutMs so the fetch always settles (here, rejects) and this catch leaves mode idle.
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), pastFetchTimeoutMs);
      abortTimer.unref?.();
      let res;
      try {
        // Proxy-safe read URL (#744): the stream id rides the QUERY (?stream=), never a path segment.
        res = await fetch(transcriptReadUrl(stream), { headers: jsonHeaders(), signal: controller.signal });
      } finally {
        clearTimeout(abortTimer);
      }
      if (!res.ok) throw new Error(`transcript fetch failed: ${res.status}`);
      data = await res.json();
    } catch (err) {
      onError(err);
      return;
    }
    // A newer drill/replay (or dispose) claimed the terminal while this fetch was outstanding — drop
    // the stale result rather than overwrite the newer selection with an out-of-date replay.
    if (disposed || token !== opToken) return;
    try {
      terminalHost.replaceChildren();
      // Render the fetched past-session transcript through the SAME derive+render path as the live
      // drill (#660): the stored `nwfTranscriptEvent` chunks become message turns + tool/diff/permission
      // cards, never a raw JSON dump.
      const rendered = transcriptSink(terminalHost, stream);
      terminal = rendered;
      rendered.replace(data);
      setMode("replay", stream);
      void refreshPast(routeInstance());
    } catch (err) {
      onError(err);
    }
  }

  function transcriptsListUrl(instance) {
    if (instance == null) return transcriptsUrl;
    const url = new URL(transcriptsUrl, location.href);
    url.searchParams.set("instance", instance);
    return url.href;
  }

  // The proxy-safe single-stream READ URL (#744) — the browser twin of `transcriptReadUrlFor` in
  // app/agentic/transcript-url.ts (mount.js cannot import the server module; keep the two in
  // lockstep). The stream id rides a QUERY value, never a path segment: the console gateway peels
  // one percent-encoding layer before the app routes, so an encoded slash (%2F) in a PATH segment
  // arrives as a real / and splits a slash-bearing worker-instance id (`34:<instance>/<jobKey>`)
  // into an extra segment — the app matches no route and answers 404, which left the past-session
  // replay silently empty behind the proxy. A / inside a query value is never a separator.
  //
  // Mirrors the server SSOT's optional `from` offset (`transcriptReadUrlFor(endpoint, stream, from?)`):
  // omitted -> no `from` param (read from the start); a numeric offset appends `&from=<n>` so a
  // resume-from-offset replay can fetch from a non-zero position and the two twins stay structurally
  // in lockstep.
  function transcriptReadUrl(stream, from) {
    const url = new URL(transcriptsUrl, location.href);
    url.searchParams.set("stream", stream);
    if (from !== undefined) url.searchParams.set("from", String(from));
    return url.href;
  }

  async function refreshPast(instance = routeInstance()) {
    // Single-flight: while one past-fetch is outstanding (including a hung one), skip starting another
    // so the supply poll can't stack pending fetches against a slow/unresponsive transcripts endpoint.
    if (pastRefreshing) {
      pastRefreshPending = true;
      return;
    }
    pastRefreshing = true;
    // This idle start fetches the current route's transcripts, so it consumes any request queued
    // behind an earlier run that settled while hidden (#1368) — otherwise it would fetch twice.
    pastRefreshPending = false;
    try {
      let report;
      try {
        // Bound the fetch: refreshPast() is single-flight, so a transcripts endpoint that never responds
        // would otherwise wedge `pastRefreshing` true forever. Abort after pastFetchTimeoutMs so the fetch
        // always settles (here, rejects), the finally clears the flag, and the next poll can retry.
        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), pastFetchTimeoutMs);
        abortTimer.unref?.();
        let res;
        try {
          res = await fetch(transcriptsListUrl(instance), { headers: jsonHeaders(), signal: controller.signal });
        } finally {
          clearTimeout(abortTimer);
        }
        if (!res.ok) throw new Error(`transcripts fetch failed: ${res.status}`);
        report = await res.json();
      } catch (err) {
        onError(err);
        return;
      }
      if (disposed) return;
      if (routeInstance() !== instance) {
        pastRefreshPending = true;
        return;
      }
      try {
        renderTranscripts(
          pastRegion,
          doc,
          transcriptsView(report),
          userReplay,
          mode === "replay" ? shownStream : undefined,
          instance == null ? "Past sessions" : "Job history",
          instance == null ? "No captured sessions yet." : "No captured sessions for this worker yet.",
        );
      } catch (err) {
        onError(err);
      }
    } finally {
      pastRefreshing = false;
      if (pastRefreshPending && !disposed && !isHidden()) {
        pastRefreshPending = false;
        void refreshPast(routeInstance());
      }
    }
  }

  function isHidden() {
    return doc.visibilityState === "hidden";
  }

  // Monotonic supply-fetch sequence (#1368): a visibility resume can start a refresh while an older
  // one is still in flight, so overlapping fetches may resolve out of order. Only the LATEST-started
  // fetch may apply its response; an older one resolving late is dropped so it can't overwrite the
  // newer view / terminal-follow state.
  let supplySeq = 0;

  async function refresh() {
    if (disposed) return;
    const seq = ++supplySeq;
    let report;
    try {
      const res = await fetch(reportUrl, { headers: jsonHeaders() });
      if (!res.ok) throw new Error(`supply fetch failed: ${res.status}`);
      report = await res.json();
    } catch (err) {
      if (seq === supplySeq) onError(err);
      return;
    }
    if (disposed || seq !== supplySeq) return;
    // The tab was hidden while the supply fetch was in flight (#1368): render nothing further and
    // launch no follow-up requests — the visibility resume refreshes everything once on return.
    if (isHidden()) return;
    try {
      lastReport = report;
      view = supplyView(report, staleAfterMs);
      renderRoute();
    } catch (err) {
      onError(err);
    }
    // Fire-and-forget: a hung transcripts endpoint must never stall the supply poll's next tick.
    void refreshPast(routeInstance());
    // Same discipline for the engine agent-history list (issue #745): single-flight + bounded. Under a
    // process focus (#833) the list is focus-filtered and the terminal follows the focus. The list
    // itself runs on its own slower, adaptive clock (#1368); the terminal follow runs every tick.
    if (Date.now() >= agentHistoryDueAt) void focusTick();
    else void autoFocusTerminal();
  }

  // The engine-native SETTLED agent-history endpoints (issue #745/#747), anchored module-relatively
  // like the other API URLs. The per-instance history rides a PATH segment — an engine agent-instance
  // key is a plain (slash-free) key, so unlike the slash-bearing relay stream id (#744) it is
  // proxy-safe as a path segment; encode it defensively all the same.
  function agentHistoryReadUrl(agentInstanceKey) {
    const base = new URL(agentInstancesUrl, location.href);
    base.pathname = `${base.pathname.replace(/\/$/, "")}/${encodeURIComponent(agentInstanceKey)}/history`;
    return base.href;
  }

  // Shared bounded-fetch helper for the engine JSON read endpoints (agent-instances list +
  // per-instance agent-history). Reuses `pastFetchTimeoutMs` as the abort bound — the same discipline
  // as the past-sessions fetches — so a hung engine read endpoint can't wedge the agent-history panel.
  async function boundedJson(url) {
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), pastFetchTimeoutMs);
    abortTimer.unref?.();
    try {
      const res = await fetch(url, { headers: jsonHeaders(), signal: controller.signal });
      if (!res.ok) throw new Error(`fetch failed: ${res.status} (${url})`);
      return await res.json();
    } finally {
      clearTimeout(abortTimer);
    }
  }

  // The engine AgentInstances of one focused process TREE (#833): those owned by the instance itself
  // and those whose ROOT it is (an agent in a call-activity child). Their process keys join
  // `focusKeys` so live-job correlations on a child instance match the focus.
  async function focusedAgentInstances(key, gen) {
    const byKey = new Map();
    for (const param of ["processInstanceKey", "rootProcessInstanceKey"]) {
      const url = new URL(agentInstancesUrl, location.href);
      url.searchParams.set(param, key);
      const report = await boundedJson(url.href);
      // The focus changed while this list was in flight — drop it rather than fold a stale tree's keys
      // into the new focus's `focusKeys`.
      if (gen !== focusGen || disposed) return { items: [], page: { totalItems: 0 } };
      for (const i of report.items ?? []) byKey.set(i.agentInstanceKey, i);
    }
    const instances = [...byKey.values()];
    for (const i of instances) if (i.processInstanceKey) focusKeys.add(i.processInstanceKey);
    return { items: instances, page: { totalItems: instances.length } };
  }

  async function refreshAgentHistory() {
    // Single-flight (mirrors refreshPast): a slow/hung engine read endpoint never stacks fetches nor
    // gates the supply poll. The list is engine-global (settled AgentInstances), so it is not route-filtered.
    if (agentRefreshing) {
      agentRefreshPending = true;
      return;
    }
    agentRefreshing = true;
    // An idle start consumes any refresh queued behind an earlier run that settled while hidden
    // (#1368), so returning to the tab performs one list refresh, not two.
    agentRefreshPending = false;
    // Mark the next periodic refresh not-due while this one is in flight; rescheduled on settle.
    agentHistoryDueAt = Number.POSITIVE_INFINITY;
    const startedAt = Date.now();
    let failed = false;
    try {
      let report;
      const key = focusKey;
      const gen = focusGen;
      try {
        report = key == null ? await boundedJson(agentInstancesUrl) : await focusedAgentInstances(key, gen);
      } catch (err) {
        failed = true;
        onError(err);
        return;
      }
      if (disposed || gen !== focusGen) return;
      let sessions;
      try {
        sessions = agentSessionsView(report);
        renderAgentSessions(agentRegion, doc, sessions, viewAgentHistory, shownAgentInstanceKey);
      } catch (err) {
        onError(err);
        return;
      }
      // Under a focus, open the newest run's history once so the linked agent is on screen. Fire it
      // WITHOUT awaiting: `focusTick` follows autoFocusTerminal right after this resolves, so a slow
      // (bounded) history-detail read must not stall the terminal from following the focused live job.
      // Gate on the in-flight `autoHistoryKey`, NOT `shownAgentInstanceKey`: the run is marked shown
      // only after its detail actually renders (viewAgentHistory), so a read that failed or timed out
      // leaves `shown` unset and a later poll retries it — while `autoHistoryKey` still stops a second
      // request stacking on the one already outstanding (#834).
      const newest = sessions.sessions[0];
      if (!isHidden() && key != null && shownAgentInstanceKey == null && newest != null && autoHistoryKey !== newest.agentInstanceKey) {
        autoHistoryKey = newest.agentInstanceKey;
        void viewAgentHistory(newest.agentInstanceKey);
      }
    } finally {
      agentRefreshing = false;
      const now = Date.now();
      agentHistoryDelayMs = nextAgentHistoryDelay({
        baseMs: agentHistoryBaseMs,
        maxMs: agentHistoryMaxMs,
        prevDelayMs: agentHistoryDelayMs,
        durationMs: now - startedAt,
        failed,
      });
      agentHistoryDueAt = now + agentHistoryDelayMs;
      // A refresh queued while this one was in flight. Deferred while hidden (#1368): the pending flag
      // survives, and the visibility resume forces the refresh due immediately.
      if (agentRefreshPending) agentHistoryDueAt = 0;
      if (agentRefreshPending && !disposed && !isHidden()) {
        agentRefreshPending = false;
        void refreshAgentHistory();
      }
    }
  }

  async function viewAgentHistory(agentInstanceKey) {
    if (disposed) return;
    // Capture the focus generation and a fresh selection token; a response that resolves after the
    // focus changed or after a newer run was selected is dropped instead of overwriting the current view.
    const gen = focusGen;
    const token = ++detailToken;
    let report;
    try {
      report = await boundedJson(agentHistoryReadUrl(agentInstanceKey));
    } catch (err) {
      onError(err);
      // The auto-open read failed: release the in-flight key so a later poll retries it (the run was
      // never marked shown). A stale superseded read is left latched — a newer selection already
      // replaced it.
      if (gen === focusGen && autoHistoryKey === agentInstanceKey) autoHistoryKey = undefined;
      return;
    }
    if (disposed || gen !== focusGen || token !== detailToken) return;
    try {
      shownAgentInstanceKey = agentInstanceKey;
      renderAgentHistory(agentDetailRegion, doc, agentHistoryView(report));
      // Re-render the list so the just-selected run shows as active (best-effort).
      void refreshAgentHistory();
    } catch (err) {
      onError(err);
    } finally {
      // The auto-open read settled: release the in-flight key (no-op for a manual or superseded read).
      if (gen === focusGen && autoHistoryKey === agentInstanceKey) autoHistoryKey = undefined;
    }
  }

  function tick(gen) {
    void refresh().finally(() => {
      if (gen !== generation || !running || disposed) return;
      timer = setTimeout(() => tick(gen), refreshMs);
    });
  }

  function start() {
    if (disposed || running) return;
    // Never poll a hidden tab (#1368): resume on visibilitychange instead.
    if (doc.visibilityState === "hidden") {
      pausedHidden = true;
      return;
    }
    running = true;
    tick(++generation);
  }
  function stop() {
    running = false;
    generation++;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    opToken++;
    stop();
    teardownTerminal();
    setMode(undefined, undefined);
    window.removeEventListener("hashchange", onHashChange);
    doc.removeEventListener("visibilitychange", onVisibilityChange);
  }

  // Pause ALL Cockpit polling while the tab is hidden; on return, refresh once immediately (supply AND
  // agent history) and resume the normal cadence (#1368).
  function onVisibilityChange() {
    if (disposed) return;
    if (doc.visibilityState === "hidden") {
      if (running) {
        stop();
        pausedHidden = true;
      }
      return;
    }
    if (!pausedHidden) return;
    pausedHidden = false;
    agentHistoryDueAt = 0;
    // A history refresh still in flight would otherwise overwrite the reset deadline on settle and
    // delay the visibility-triggered refresh by a full backoff period: queue it instead (#1368).
    if (agentRefreshing) agentRefreshPending = true;
    start();
  }
  doc.addEventListener("visibilitychange", onVisibilityChange);

  const initialFocus = route.kind === "process" ? route.processInstanceKey : hostCockpitParam();
  if (initialFocus != null) {
    focusKey = initialFocus;
    focusKeys = new Set([initialFocus]);
    focusAuto = true;
  }
  renderFocus();

  start();
  return { start, stop, dispose, refresh, drill: userDrill, replay: userReplay, viewAgentHistory, focus: setFocus };
}

/**
 * Derive the channel WebSocket URL module-relatively (path `/agentic`, anchored to import.meta.url).
 *
 * The agentic hub authenticates upgrades with an identity token only
 * (`sharedSecretAuthenticator({ requireCredential: false })`) — no capability credential is required.
 * In SECURE mode a bare `ws(s)://host/agentic` is rejected (4401) until a valid `token` is supplied;
 * in LOCAL mode the hub still requires a `token` query param, but it is a well-known, non-secret
 * value the hub accepts from any origin. Auth is token-only — a `capability` is legacy and ignored
 * by the current hub (`requireCredential: false`); it is still appended to the query when supplied
 * (`?token=…&capability=…`) for backward compatibility but plays no part in authenticating the
 * upgrade. Without a token neither mode can authenticate and drill-in will be refused — pass a
 * token (or an explicit `relayUrl`) for secured deployments.
 */
function defaultRelayUrl(token, capability) {
  // Anchor the relay endpoint to THIS MODULE's url (import.meta.url), NOT location.host — exactly as
  // the HTTP endpoints (reportUrl/transcriptsUrl) are (#279/#467). mount.js is ALWAYS served at
  // `<appMount>/cockpit/mount.js`, so `../agentic` resolves to `<appMount>/agentic` on every surface,
  // then swap the scheme http→ws / https→wss:
  //   • standalone / local App-View: `ws://<app-origin>/agentic` — byte-identical to the old behaviour.
  //   • Studio console App-View:      `ws://<console>/console/app-view/<app>/agentic` — the app-view
  //     -prefixed path the console proxies, NOT the console origin root.
  // Deriving from `location.host` instead dialed the CONSOLE origin behind the App-View — which has no
  // `/agentic` route (404) and whose app-view proxy refuses WS upgrades (501, ADR 0057 §3) — leaving
  // the live terminal permanently dead behind the console (#600). This is the WS hop of the same
  // failure class the HTTP endpoints already fixed by anchoring to import.meta.url.
  const url = new URL("../agentic", import.meta.url);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (!token) return url.href;
  url.searchParams.set("token", token);
  if (capability) url.searchParams.set("capability", capability);
  return url.href;
}
