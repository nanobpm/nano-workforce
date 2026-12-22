// Compute-usage read (issue #1557, part of #1551): the ONE canonical read over the compute-usage
// projection (app/computeCollect.ts, migration 230) that the Velocity view and `d8ctl … compute
// summary|breakdown|status` share (operations getComputeSummary / getComputeBreakdown /
// getComputeStatus).
//
// - Reads ONLY the derived SQLite projection (plus the app's own attribution tables). It never scans
//   the engine or transcripts per request, and never returns raw commands, output or environment.
// - Missing measurements are NOT zero: CPU/wall/RSS figures aggregate measured rows only, and every
//   figure ships with its measurement-state counters and coverage.
// - Coverage (how many commands carried a measurement) is kept DISTINCT from collection health
//   (lag, truncation, errors, completeness of the reads that fill the projection).
// - CPU and wall time are additive. RSS is an OS per-command maximum: it is reported as max and P95,
//   never summed (it is not concurrent fleet memory).
// - Unknown dimensions are retained as the literal key `unknown`, never dropped.
// - One row per (agent instance, history item) — the projection's primary key — so a re-read or a
//   status change is never double counted here either.

import type { SqliteDb } from "@nanobpm/urban";
import type { ComputeBreakdown, ComputeCollection, ComputeExecution, ComputeExecutions, ComputeGroup, ComputeMetrics, ComputePoint, ComputeSummary } from "../nano-generated/api-io.d.ts";
import { canonicalProducedAt, latestToolCallSql } from "./computeCollect.ts";
import { readEnv } from "./contracts.ts";

export type { ComputeBreakdown, ComputeCollection, ComputeExecution, ComputeExecutions, ComputeMetrics, ComputeSummary };

const HOUR_MS = 3_600_000;

export const COMPUTE_RANGES = ["24h", "7d", "30d", "90d"] as const;
export type ComputeRange = (typeof COMPUTE_RANGES)[number];
const RANGE_MS: Record<ComputeRange, number> = { "24h": 24 * HOUR_MS, "7d": 7 * 24 * HOUR_MS, "30d": 30 * 24 * HOUR_MS, "90d": 90 * 24 * HOUR_MS };

export function parseComputeRange(raw: string | null | undefined): ComputeRange | null {
  const v = (raw ?? "24h").trim();
  return COMPUTE_RANGES.find((r) => r === v) ?? null;
}

/** Breakdown dimensions. `command` is the command family; `model` has no source yet, so it is `unknown`. */
export const COMPUTE_DIMENSIONS = ["command", "kind", "scope", "repo", "model", "agent", "worker", "stage", "status"] as const;
export type ComputeDimension = (typeof COMPUTE_DIMENSIONS)[number];

export function parseComputeDimension(raw: string | null | undefined): ComputeDimension | null {
  const v = (raw ?? "command").trim();
  return COMPUTE_DIMENSIONS.find((d) => d === v) ?? null;
}

export const UNKNOWN = "unknown";
export const MEASUREMENT_STATES = ["measured", "absent", "unknown_version", "malformed"] as const;
export const COMMIT_STATUSES = ["PENDING", "COMMITTED", "DISCARDED"] as const;

export type ComputeFilters = Partial<Record<ComputeDimension, string>>;

/** One attributed projection row (enums and counters only). */
export interface ComputeRow {
  agentInstanceKey: string;
  historyItemKey: string;
  /** The ASSISTANT item carrying the Bash call this result answers (same activation + toolCallId),
   *  so the history drill-down can return the command alongside its result; null until correlated. */
  callHistoryItemKey: string | null;
  jobKey: string | null;
  elementInstanceKey: string | null;
  processInstanceKey: string | null;
  rootProcessInstanceKey: string | null;
  producedAt: string;
  command: string;
  kind: string;
  scope: string;
  repo: string;
  model: string;
  agent: string;
  worker: string;
  stage: string;
  status: string;
  measurementState: string;
  cpuUs: number | null;
  wallUs: number | null;
  maxRssBytes: number | null;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Nearest-rank percentile (p in (0, 100]) of a list; null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

export function metricsOf(rows: readonly ComputeRow[]): ComputeMetrics {
  let measured = 0;
  let cpuUs = 0;
  let wallUs = 0;
  const rss: number[] = [];
  let maxRss: number | null = null;
  const byStatus: Record<string, number> = Object.fromEntries(COMMIT_STATUSES.map((s) => [s, 0]));
  const byMeasurementState: Record<string, number> = Object.fromEntries(MEASUREMENT_STATES.map((s) => [s, 0]));
  for (const r of rows) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    byMeasurementState[r.measurementState] = (byMeasurementState[r.measurementState] ?? 0) + 1;
    if (r.measurementState !== "measured") continue;
    measured++;
    cpuUs += r.cpuUs ?? 0;
    wallUs += r.wallUs ?? 0;
    if (r.maxRssBytes !== null) {
      rss.push(r.maxRssBytes);
      // An incremental max, never `Math.max(...rss)`: spreading a large window exceeds the argument limit.
      if (maxRss === null || r.maxRssBytes > maxRss) maxRss = r.maxRssBytes;
    }
  }
  return {
    commands: rows.length,
    measured,
    coverage: rows.length === 0 ? null : r6(measured / rows.length),
    // Nonempty but nothing measured → unknown (null), never a measured zero; empty → genuinely 0.
    cpuSeconds: rows.length > 0 && measured === 0 ? null : r6(cpuUs / 1e6),
    wallSeconds: rows.length > 0 && measured === 0 ? null : r6(wallUs / 1e6),
    cpuSecondsPerCommand: measured === 0 ? null : r6(cpuUs / 1e6 / measured),
    wallSecondsPerCommand: measured === 0 ? null : r6(wallUs / 1e6 / measured),
    maxRssBytes: maxRss,
    p95RssBytes: percentile(rss, 95),
    byStatus,
    byMeasurementState,
  };
}

function nz(v: string | null | undefined): string {
  return v === null || v === undefined || v.trim() === "" ? UNKNOWN : v;
}

/** The attributed rows produced in [fromIso, toIso). Repo comes from the feature run owning the
 *  (root) process instance, else the plan (epic) run owning it (epic-child fan-out instances root at
 *  the plan). Agent comes from the job attempt. The attempt row records only the FIRST leasing worker
 *  (recordAgentJobAttempt never overwrites it), so it is lease-specific only for a job that was
 *  leased once: when the job's commands span more than one activation (lease) the worker is
 *  `unknown` for all of them, and a command produced before the recorded activation is `unknown`
 *  too — never charged to a worker that cannot be shown to own it. A missing join
 *  stays `unknown`. */
export function computeRows(db: SqliteDb, fromIso: string, toIso: string, insertedAtOrBeforeSeq: number | null = null): ComputeRow[] {
  const rows = db.all<{
    agent_instance_key: string;
    history_item_key: string;
    call_history_item_key: string | null;
    job_key: string | null;
    element_instance_key: string | null;
    process_instance_key: string | null;
    root_process_instance_key: string | null;
    produced_at: string;
    command_family: string;
    command_kind: string;
    command_scope: string;
    repo: string | null;
    agent: string | null;
    worker: string | null;
    element_id: string | null;
    commit_status: string;
    measurement_state: string;
    cpu_us: number | null;
    wall_us: number | null;
    max_rss_bytes: number | null;
  }>(
    `SELECT u.agent_instance_key, u.history_item_key,
            ${latestToolCallSql("history_item_key", "u")} AS call_history_item_key,
            u.job_key, u.element_instance_key,
            u.process_instance_key, u.root_process_instance_key, u.produced_at, u.command_family, u.command_kind, u.command_scope,
            COALESCE(
              (SELECT fr.repo FROM feature_runs fr WHERE fr.process_key IN (u.root_process_instance_key, u.process_instance_key) LIMIT 1),
              (SELECT p.repo FROM plans p WHERE p.process_key IN (u.root_process_instance_key, u.process_instance_key) LIMIT 1)
            ) AS repo,
            a.job_type AS agent,
            CASE WHEN COALESCE(ac.n, 0) <= 1 AND a.worker_changed_at IS NULL
                  AND (a.activated_at IS NULL OR julianday(u.produced_at) >= julianday(a.activated_at))
                 THEN a.worker END AS worker,
            u.element_id, u.commit_status, u.measurement_state, u.cpu_us, u.wall_us, u.max_rss_bytes
       FROM compute_command_usage u
       LEFT JOIN agent_job_attempts a ON a.job_key = u.job_key
       LEFT JOIN (SELECT job_key, COUNT(DISTINCT activation_key) AS n FROM compute_command_usage
                   WHERE activation_key IS NOT NULL GROUP BY job_key) ac ON ac.job_key = u.job_key
      WHERE u.produced_at >= ? AND u.produced_at < ? AND (? IS NULL OR u.insert_seq <= ?)`,
    [canonicalProducedAt(fromIso) ?? fromIso, canonicalProducedAt(toIso) ?? toIso, insertedAtOrBeforeSeq, insertedAtOrBeforeSeq],
  );
  return rows.map((r) => ({
    agentInstanceKey: r.agent_instance_key,
    historyItemKey: r.history_item_key,
    callHistoryItemKey: r.call_history_item_key,
    jobKey: r.job_key,
    elementInstanceKey: r.element_instance_key,
    processInstanceKey: r.process_instance_key,
    rootProcessInstanceKey: r.root_process_instance_key,
    producedAt: r.produced_at,
    command: nz(r.command_family),
    kind: nz(r.command_kind),
    scope: nz(r.command_scope),
    repo: nz(r.repo),
    model: UNKNOWN,
    agent: nz(r.agent),
    worker: nz(r.worker),
    stage: nz(r.element_id),
    status: nz(r.commit_status),
    measurementState: nz(r.measurement_state),
    cpuUs: r.cpu_us,
    wallUs: r.wall_us,
    maxRssBytes: r.max_rss_bytes,
  }));
}

export function parseComputeFilters(query: Record<string, string | undefined | null>): ComputeFilters {
  const f: ComputeFilters = {};
  for (const d of COMPUTE_DIMENSIONS) {
    const v = query[d]?.trim();
    if (v) f[d] = v;
  }
  return f;
}

function applyFilters(rows: readonly ComputeRow[], f: ComputeFilters): ComputeRow[] {
  const keys = COMPUTE_DIMENSIONS.filter((d) => f[d] !== undefined);
  return rows.filter((r) => keys.every((d) => r[d] === f[d]));
}

/** Collection health, read from the collector's own state. Distinct from coverage. Lag is computed
 *  at READ time from the stored watermark (never the pass-time snapshot), so a stalled or disabled
 *  collector shows a growing lag instead of a frozen one. */
export function computeCollection(db: SqliteDb, nowMs: number = Date.now()): ComputeCollection {
  const s = db.all<{
    watermark: string | null;
    last_pass_at: string | null;
    last_complete_at: string | null;
    lag_ms: number | null;
    partial: number;
    budget_exhausted: number;
    last_error: string | null;
    runs_pending: number;
  }>("SELECT watermark, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, last_error, runs_pending FROM compute_collect_state WHERE id = 1")[0];
  const runs = db.all<{ total: number; finalized: number | null; partial: number | null; errored: number | null }>(
    `SELECT COUNT(*) AS total, SUM(finalized) AS finalized, SUM(CASE WHEN partial = 1 THEN 1 ELSE 0 END) AS partial,
            SUM(CASE WHEN last_error IS NOT NULL THEN 1 ELSE 0 END) AS errored FROM compute_collect_runs`,
  )[0];
  const runCounts = { total: runs?.total ?? 0, finalized: runs?.finalized ?? 0, partial: runs?.partial ?? 0, errored: runs?.errored ?? 0 };
  const partial = (s?.partial ?? 0) === 1;
  const budgetExhausted = (s?.budget_exhausted ?? 0) === 1;
  const truncated = partial || budgetExhausted || runCounts.partial > 0;
  const runsPending = s?.runs_pending ?? 0;
  const lastError = s?.last_error ?? null;
  return {
    neverRan: s === undefined || s.last_pass_at === null,
    lastPassAt: s?.last_pass_at ?? null,
    lastCompleteAt: s?.last_complete_at ?? null,
    lagMs: readLagMs(s?.watermark ?? null, nowMs),
    partial,
    budgetExhausted,
    truncated,
    lastError,
    runsPending,
    runs: runCounts,
    complete: s !== undefined && s.last_pass_at !== null && !truncated && runsPending === 0 && lastError === null && runCounts.errored === 0,
  };
}

function readLagMs(watermark: string | null, nowMs: number): number | null {
  if (watermark === null) return null;
  const w = Date.parse(watermark);
  return Number.isFinite(w) ? Math.max(0, Math.round(nowMs - w)) : null;
}

function windowOf(since: ComputeRange, nowMs: number): { fromMs: number; toMs: number } {
  return { fromMs: nowMs - RANGE_MS[since], toMs: nowMs };
}

/** Totals plus an hourly series (an hour with no commands stays as a zero point, keeping the time scale). */
export function computeSummary(db: SqliteDb, opts: { since: ComputeRange; nowMs: number; filters?: ComputeFilters }): ComputeSummary {
  const { fromMs, toMs } = windowOf(opts.since, opts.nowMs);
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const filters = opts.filters ?? {};
  const rows = applyFilters(computeRows(db, from, to), filters);
  const byHour = new Map<number, ComputeRow[]>();
  for (const r of rows) {
    const h = Math.floor(Date.parse(r.producedAt) / HOUR_MS) * HOUR_MS;
    const list = byHour.get(h) ?? [];
    list.push(r);
    byHour.set(h, list);
  }
  const series: ComputePoint[] = [];
  for (let h = Math.floor(fromMs / HOUR_MS) * HOUR_MS; h < toMs; h += HOUR_MS) {
    const m = metricsOf(byHour.get(h) ?? []);
    series.push({ t: new Date(h).toISOString(), commands: m.commands, measured: m.measured, cpuSeconds: m.cpuSeconds, wallSeconds: m.wallSeconds, maxRssBytes: m.maxRssBytes });
  }
  return { since: opts.since, from, to, filters, totals: metricsOf(rows), series, collection: computeCollection(db, opts.nowMs) };
}

/** Metrics grouped by one dimension, highest CPU first; `unknown` is a group like any other. */
export function computeBreakdown(db: SqliteDb, opts: { since: ComputeRange; nowMs: number; by: ComputeDimension; filters?: ComputeFilters }): ComputeBreakdown {
  const { fromMs, toMs } = windowOf(opts.since, opts.nowMs);
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const filters = opts.filters ?? {};
  // The insertion watermark is read with the rows and carried by every drill-down link, so a command
  // collected inside the window after this read cannot join the linked executions (issue #1560).
  const asOf = insertionWatermark(db);
  const rows = applyFilters(computeRows(db, from, to, asOf), filters);
  const groups = new Map<string, ComputeRow[]>();
  for (const r of rows) {
    const list = groups.get(r[opts.by]) ?? [];
    list.push(r);
    groups.set(r[opts.by], list);
  }
  const out = [...groups.entries()]
    .map(([key, g]): ComputeGroup => ({ key, ...metricsOf(g), executionsUrl: computeExecutionsUrl({ since: opts.since, from, to, asOf, filters: { ...filters, [opts.by]: key } }) }))
    .sort((a, b) => (b.cpuSeconds ?? -1) - (a.cpuSeconds ?? -1) || b.commands - a.commands || a.key.localeCompare(b.key));
  return { since: opts.since, from, to, filters, by: opts.by, groups: out, collection: computeCollection(db, opts.nowMs) };
}

/** The shared-secret guard of the compute reads — the same access control as the other velocity
 *  reads (getGithubUsage, getCapacitySummary): when NANO_PR_WEBHOOK_SECRET is set, callers must
 *  present it via the x-hook-secret header. Unset → open. Read at call time. */
export function computeAuthorized(req: { headers: Headers }, env: Record<string, string | undefined> = process.env): boolean {
  const secret = readEnv("NANO_PR_WEBHOOK_SECRET", env) ?? "";
  return !secret || req.headers.get("x-hook-secret") === secret;
}

// ── Execution drill-down (issue #1560) ──────────────────────────────────────────────────────────
// `listComputeExecutions` (`d8ctl … compute executions`) lists the individual commands behind an
// aggregate, so a large Velocity figure traces to its contributing command and on to the agent
// history item that produced it. It is the SAME canonical row read (`computeRows`) and filter set
// as the summary/breakdown — never a second projection — and it returns identifiers,
// classification enums and counters only: never commands, arguments or output. The transcript
// itself is not copied: each execution links to the authorized history read
// (`getAgentInstanceHistory`), which owns access control and read-as-absence for expired history.

export const COMPUTE_EXECUTION_ORDERS = ["cpu", "wall", "rss"] as const;
export type ComputeExecutionOrder = (typeof COMPUTE_EXECUTION_ORDERS)[number];
export const COMPUTE_EXECUTIONS_DEFAULT_LIMIT = 50;
export const COMPUTE_EXECUTIONS_MAX_LIMIT = 200;
// Drill-down links are APP-MOUNT-RELATIVE (no leading slash): resolve them against the app's mount
// base (`new URL(link, appMountBase)`), so they reach the app standalone (`/`) and under the console
// App-View proxy (`/console/app-view/<App>/`) alike — a leading `/` would drop the mount prefix.
const COMPUTE_PATH = "app/api/compute";
const HISTORY_PATH = "app/api/agentic/agent-instances/";

/** The never-reused insertion sequence of the compute projection (migration 236). */
function insertionWatermark(db: SqliteDb): number {
  return db.all<{ m: number | null }>("SELECT n AS m FROM compute_command_usage_seq WHERE id = 1")[0]?.m ?? 0;
}

/** Cursor = the pinned window, the membership snapshot (`s`: only rows collected at or before the
 *  first page), plus the last row's sort key — so later pages neither shift with `now`, nor skip a
 *  late-collected row, nor skip or repeat rows on ties. Opaque base64url JSON. */
interface ExecutionCursor {
  o: ComputeExecutionOrder;
  f: string;
  t: string;
  s: number;
  v: number | null;
  a: string;
  h: string;
  /** The canonical filters the listing was issued for, so cursor-only continuation keeps them. */
  q: ComputeFilters;
}

export type ExecutionsQueryResult =
  | {
      ok: true;
      value: {
        since: ComputeRange;
        order: ComputeExecutionOrder;
        limit: number;
        filters: ComputeFilters;
        window: { from: string; to: string } | null;
        asOf: number | null;
        cursor: ExecutionCursor | null;
      };
    }
  | { ok: false; error: string };

/** A pinned window is valid only when both ends parse and its span is exactly the `since` range —
 *  so neither a `from`/`to` pair nor a crafted cursor can widen a read past the supported ranges.
 *  Returns the canonical ISO pair, or null. */
function validWindow(since: ComputeRange, from: string, to: string): { from: string; to: string } | null {
  const f = Date.parse(from);
  const t = Date.parse(to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || t - f !== RANGE_MS[since]) return null;
  return { from: new Date(f).toISOString(), to: new Date(t).toISOString() };
}

const STATUS_FILTER_VALUES: readonly string[] = [...COMMIT_STATUSES, UNKNOWN];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function decodeCursor(raw: string): ExecutionCursor | null {
  try {
    const v: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!isRecord(v)) return null;
    const { o, f, t, a, h } = v;
    const val = v.v;
    const snap = v.s;
    const order = COMPUTE_EXECUTION_ORDERS.find((x) => x === o);
    if (!order || typeof f !== "string" || typeof t !== "string" || typeof snap !== "number" || typeof a !== "string" || typeof h !== "string") return null;
    if (!(val === null || (typeof val === "number" && Number.isFinite(val)))) return null;
    if (!Number.isSafeInteger(snap) || snap < 0) return null;
    // Fail closed: a cursor without a filter record, or with an unknown/non-string entry, is malformed.
    const rawQ = v.q;
    if (!isRecord(rawQ)) return null;
    const q: ComputeFilters = {};
    for (const [k, fv] of Object.entries(rawQ)) {
      const dim = COMPUTE_DIMENSIONS.find((d) => d === k);
      if (!dim || typeof fv !== "string" || fv.trim() === "" || fv !== fv.trim()) return null;
      if (dim === "status" && !STATUS_FILTER_VALUES.includes(fv)) return null;
      q[dim] = fv;
    }
    return { o: order, f, t, s: snap, v: val, a, h, q };
  } catch {
    return null;
  }
}

function sameFilters(a: ComputeFilters, b: ComputeFilters): boolean {
  return COMPUTE_DIMENSIONS.every((d) => a[d] === b[d]);
}

function encodeCursor(c: ExecutionCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

/** Validates every drill-down input; an invalid value is a 400, never silently ignored. */
export function parseComputeExecutionsQuery(query: Record<string, string | number | undefined | null>): ExecutionsQueryResult {
  const str = (k: string): string | undefined => {
    const v = query[k];
    return v === undefined || v === null ? undefined : String(v);
  };
  // A parameter that is present but blank is invalid, never silently treated as omitted.
  for (const k of ["since", "order", "limit", "from", "to", "asOf", "cursor", ...COMPUTE_DIMENSIONS]) {
    const v = str(k);
    if (v !== undefined && v.trim() === "") return { ok: false, error: `${k} must not be blank` };
  }
  // A cursor pins its window, so when `since` is absent it is inferred from the cursor's span
  // (following `page.endCursor` alone must work for any range, not only the 24h default).
  const rawSince = str("since")?.trim() || undefined;
  const rawCursorEarly = str("cursor")?.trim();
  const early = rawSince === undefined && rawCursorEarly ? decodeCursor(rawCursorEarly) : null;
  const inferred = early ? COMPUTE_RANGES.find((r) => validWindow(r, early.f, early.t) !== null) : undefined;
  const since = inferred ?? parseComputeRange(rawSince);
  if (!since) return { ok: false, error: `since must be one of ${COMPUTE_RANGES.join(", ")}` };
  // Likewise an omitted `order` is inferred from the cursor, so cursor-only continuation keeps the
  // listing's ordering; an explicitly given order must still match the cursor (checked below).
  const rawOrder = str("order")?.trim();
  const cursorOrder = rawOrder === undefined && rawCursorEarly ? decodeCursor(rawCursorEarly)?.o : undefined;
  const order = COMPUTE_EXECUTION_ORDERS.find((o) => o === (rawOrder ?? cursorOrder ?? "cpu"));
  if (!order) return { ok: false, error: `order must be one of ${COMPUTE_EXECUTION_ORDERS.join(", ")}` };
  const rawLimit = (str("limit") ?? "").trim();
  const limit = rawLimit === "" ? COMPUTE_EXECUTIONS_DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > COMPUTE_EXECUTIONS_MAX_LIMIT) return { ok: false, error: `limit must be an integer from 1 to ${COMPUTE_EXECUTIONS_MAX_LIMIT}` };
  const filters = parseComputeFilters(Object.fromEntries(COMPUTE_DIMENSIONS.map((d) => [d, str(d)])));
  if (filters.status !== undefined && !STATUS_FILTER_VALUES.includes(filters.status)) return { ok: false, error: `status must be one of ${STATUS_FILTER_VALUES.join(", ")}` };
  const rawFrom = str("from")?.trim() || undefined;
  const rawTo = str("to")?.trim() || undefined;
  let window: { from: string; to: string } | null = null;
  if (rawFrom !== undefined || rawTo !== undefined) {
    window = rawFrom !== undefined && rawTo !== undefined ? validWindow(since, rawFrom, rawTo) : null;
    if (!window) return { ok: false, error: `from and to must be given together as dates spanning exactly ${since}` };
  }
  const rawAsOf = str("asOf")?.trim() || undefined;
  const asOf = rawAsOf === undefined ? null : /^\d+$/.test(rawAsOf) ? Number(rawAsOf) : Number.NaN;
  if (asOf !== null && !Number.isSafeInteger(asOf)) return { ok: false, error: "asOf must be a non-negative integer insertion watermark" };
  const rawCursor = str("cursor")?.trim();
  let cursor: ExecutionCursor | null = null;
  if (rawCursor) {
    cursor = decodeCursor(rawCursor);
    if (!cursor) return { ok: false, error: "cursor is malformed" };
    if (cursor.o !== order) return { ok: false, error: "cursor was issued for a different order" };
    const cw = validWindow(since, cursor.f, cursor.t);
    if (!cw) return { ok: false, error: `cursor window does not span ${since}` };
    if (window && (window.from !== cw.from || window.to !== cw.to)) return { ok: false, error: "cursor was issued for a different window" };
    if (asOf !== null && asOf !== cursor.s) return { ok: false, error: "cursor was issued for a different asOf watermark" };
    cursor = { ...cursor, f: cw.from, t: cw.to };
    // Filters omitted on continuation are restored from the cursor; any explicitly given filter
    // set must equal the one the cursor was issued for (a different set would change membership).
    const given = COMPUTE_DIMENSIONS.some((d) => filters[d] !== undefined);
    if (given && !sameFilters(filters, cursor.q)) return { ok: false, error: "cursor was issued for different filters" };
    return { ok: true, value: { since, order, limit, filters: { ...cursor.q }, window, asOf, cursor } };
  }
  return { ok: true, value: { since, order, limit, filters, window, asOf, cursor } };
}

function metricOf(r: ComputeRow, order: ComputeExecutionOrder): number | null {
  if (r.measurementState !== "measured") return null;
  return order === "cpu" ? r.cpuUs : order === "wall" ? r.wallUs : r.maxRssBytes;
}

/** Highest metric first, unmeasured (null) last, ties broken by the projection's primary key. */
function compareExecutions(av: number | null, aa: string, ah: string, bv: number | null, ba: string, bh: string): number {
  if (av !== bv) {
    if (av === null) return 1;
    if (bv === null) return -1;
    return bv - av;
  }
  return aa < ba ? -1 : aa > ba ? 1 : ah < bh ? -1 : ah > bh ? 1 : 0;
}

/** The authorized history read selecting exactly this execution's history item, so it is reachable
 *  however long the agent's history is (not only within the engine's first page). */
export function computeHistoryUrl(r: { agentInstanceKey: string; historyItemKey: string; callHistoryItemKey?: string | null }): string {
  const q = new URLSearchParams({ historyItemKey: r.historyItemKey });
  // The result item carries output + metrics; the command is on its correlated ASSISTANT call item.
  if (r.callHistoryItemKey) q.set("callHistoryItemKey", r.callHistoryItemKey);
  return `${HISTORY_PATH}${encodeURIComponent(r.agentInstanceKey)}/history?${q}`;
}

/** The drill-down link a Velocity row (a breakdown group) carries: the executions behind it. */
export function computeExecutionsUrl(opts: {
  since: ComputeRange;
  from?: string;
  to?: string;
  asOf?: number;
  filters: ComputeFilters;
  order?: ComputeExecutionOrder;
}): string {
  const q = new URLSearchParams({ since: opts.since });
  if (opts.from !== undefined && opts.to !== undefined) {
    q.set("from", opts.from);
    q.set("to", opts.to);
  }
  for (const d of COMPUTE_DIMENSIONS) {
    const v = opts.filters[d];
    if (v !== undefined) q.set(d, v);
  }
  if (opts.asOf !== undefined) q.set("asOf", String(opts.asOf));
  if (opts.order) q.set("order", opts.order);
  return `${COMPUTE_PATH}/executions?${q}`;
}

export function computeExecutions(
  db: SqliteDb,
  opts: {
    since: ComputeRange;
    nowMs: number;
    order: ComputeExecutionOrder;
    limit: number;
    filters?: ComputeFilters;
    window?: { from: string; to: string } | null;
    /** A caller-pinned insertion watermark (a breakdown link's `asOf`); default: read now. */
    asOf?: number | null;
    cursor?: ExecutionCursor | null;
  },
): ComputeExecutions {
  const cursor = opts.cursor ?? null;
  const window = windowOf(opts.since, opts.nowMs);
  const from = cursor ? cursor.f : (opts.window?.from ?? new Date(window.fromMs).toISOString());
  const to = cursor ? cursor.t : (opts.window?.to ?? new Date(window.toMs).toISOString());
  // Membership snapshot: a row inserted after the first page would otherwise slot in before the
  // cursor's sort key and be skipped (or shift totals) — later pages see the first page's set. The
  // watermark is the table's never-reused insertion sequence (migration 236), read with the first
  // page — NOT a timestamp (a collection pass stamps `collected_at` before it awaits history, so its
  // later inserts can carry an earlier time) and NOT rowid (retention deletes rows and SQLite can
  // reissue the highest deleted rowid). Upserts keep their sequence, so membership stays stable.
  const snapshot = cursor ? cursor.s : (opts.asOf ?? insertionWatermark(db));
  // A cursor carries its listing's filters; they are authoritative for every later page.
  const filters = cursor ? cursor.q : (opts.filters ?? {});
  const order = opts.order;
  const rows = applyFilters(computeRows(db, from, to, snapshot), filters)
    .map((r) => ({ r, v: metricOf(r, order) }))
    .sort((x, y) => compareExecutions(x.v, x.r.agentInstanceKey, x.r.historyItemKey, y.v, y.r.agentInstanceKey, y.r.historyItemKey));
  const start = cursor ? rows.findIndex((x) => compareExecutions(x.v, x.r.agentInstanceKey, x.r.historyItemKey, cursor.v, cursor.a, cursor.h) > 0) : 0;
  const page = start < 0 ? [] : rows.slice(start, start + opts.limit);
  const last = page.at(-1);
  const hasMore = start >= 0 && start + opts.limit < rows.length;
  const executions = page.map(({ r }): ComputeExecution => {
    const measured = r.measurementState === "measured";
    return {
      agentInstanceKey: r.agentInstanceKey,
      historyItemKey: r.historyItemKey,
      jobKey: r.jobKey,
      elementInstanceKey: r.elementInstanceKey,
      processInstanceKey: r.processInstanceKey,
      rootProcessInstanceKey: r.rootProcessInstanceKey,
      producedAt: r.producedAt,
      command: r.command,
      kind: r.kind,
      scope: r.scope,
      repo: r.repo,
      model: r.model,
      agent: r.agent,
      worker: r.worker,
      stage: r.stage,
      status: r.status,
      measurementState: r.measurementState,
      cpuSeconds: measured && r.cpuUs !== null ? r6(r.cpuUs / 1e6) : null,
      wallSeconds: measured && r.wallUs !== null ? r6(r.wallUs / 1e6) : null,
      maxRssBytes: measured ? r.maxRssBytes : null,
      historyUrl: computeHistoryUrl(r),
    };
  });
  return {
    since: opts.since,
    from,
    to,
    filters,
    order,
    items: executions,
    page: {
      totalItems: rows.length,
      limit: opts.limit,
      endCursor: hasMore && last ? encodeCursor({ o: order, f: from, t: to, s: snapshot, v: last.v, a: last.r.agentInstanceKey, h: last.r.historyItemKey, q: filters }) : null,
    },
    collection: computeCollection(db, opts.nowMs),
  };
}
