// Compute usage reads (issue #1557, part of epic #1551) — the ONE canonical read of the compute
// projection (`compute_command_usage` + collector state, written by app/computeCollect.ts, issue #1555)
// that the Velocity "Compute Usage" panel and `d8ctl nwf compute summary|breakdown|status` share.
//
// Rules (epic decisions):
//   - Reads the SQLite projection only — never the engine, never transcript text. Raw commands, tool
//     output and environment are never stored, so they cannot leak here.
//   - Only foreground Bash results are in the projection. Missing measurements are NOT zero: counters
//     sum only `measured` rows and are `null` when nothing in scope was measured.
//   - CPU (user + system) is additive; OS max RSS is a per-command peak, never summed (max / P95 only).
//   - Measurement COVERAGE (measured / eligible calls) is reported apart from collection health (lag,
//     truncation, errors, completeness — {@link computeCollectionStatus}).
//   - Every history item is one row (PRIMARY KEY agent instance × history item), so a re-read or a
//     status change is reconciled in place and never double counted. Superseded (DISCARDED) attempts
//     still count — they consumed the CPU.
//   - Unknown dimension values are kept as their own `unknown` group, never dropped.
//
// Shared by the reserved /compute operations of the epic (agent/delivery #1558, executions #1560,
// guidance #1561, cohorts #1563): reuse {@link parseComputeRange}, {@link parseComputeFilters},
// {@link computeWindow}, {@link computeAuthorized} and {@link percentileNearestRank} — do not re-declare
// parallel ones.
//
// Advisory only (ADR 0056): nothing here gates a flow or touches the engine.
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type {
  ComputeBreakdown,
  ComputeBreakdownRow,
  ComputeCollectionStatus,
  ComputeCoverage,
  ComputeFilters,
  ComputeMeasurementCounts,
  ComputePoint,
  ComputeStatusSplit,
  ComputeSummary,
  ComputeTotals,
} from "../nano-generated/api-io.d.ts";
import { computeCollectEnabled } from "./computeCollect.ts";
import { envVar } from "./version.ts";

export type ComputeRange = "24h" | "7d" | "30d" | "90d";
const HOUR_MS = 3_600_000;
const RANGE_MS: Record<ComputeRange, number> = {
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
  "90d": 90 * 24 * HOUR_MS,
};

/** Parse a `since` query value (default 24h); null for an unknown range. */
export function parseComputeRange(v: string | null | undefined): ComputeRange | null {
  if (v === undefined || v === null || v === "") return "24h";
  return v === "24h" || v === "7d" || v === "30d" || v === "90d" ? v : null;
}

/** The `[from, to)` window of a range ending at `nowMs` (ISO strings, compared lexically). */
export function computeWindow(since: ComputeRange, nowMs: number): { from: string; to: string } {
  return { from: new Date(nowMs - RANGE_MS[since]).toISOString(), to: new Date(nowMs).toISOString() };
}

/** The optional shared-secret guard every /compute operation applies (the runtime does not enforce
 *  OpenAPI `security`): when NANO_PR_WEBHOOK_SECRET is set, `x-hook-secret` must match. */
export function computeAuthorized(headers: Headers, secret: string | null = envVar("NANO_PR_WEBHOOK_SECRET")): boolean {
  return !secret || headers.get("x-hook-secret") === secret;
}

// ── Dimensions ─────────────────────────────────────────────────────────────────────────────────

/** The breakdown / filter dimensions. `repo`, `model` and `worker` are not recorded by the projection
 *  yet: every call is `unknown` there (reported `available=false`, never dropped). */
export const COMPUTE_DIMENSIONS = ["command", "family", "kind", "scope", "agent", "stage", "status", "repo", "model", "worker"] as const;
export type ComputeDimension = (typeof COMPUTE_DIMENSIONS)[number];
const UNKNOWN = "unknown";

/** The SQL expression of each dimension, or null when the projection does not record it. `agent` is
 *  the agent task element (e.g. `implement-task`); `stage` is the workflow (process definition id). */
const DIMENSION_SQL: Record<ComputeDimension, string | null> = {
  command: "(command_family || ' ' || command_kind)",
  family: "command_family",
  kind: "command_kind",
  scope: "command_scope",
  agent: `COALESCE(NULLIF(element_id, ''), '${UNKNOWN}')`,
  stage: `COALESCE(NULLIF(process_definition_id, ''), '${UNKNOWN}')`,
  status: "commit_status",
  repo: null,
  model: null,
  worker: null,
};

const DIMENSION_SET: ReadonlySet<string> = new Set(COMPUTE_DIMENSIONS);

export function isComputeDimension(v: unknown): v is ComputeDimension {
  return typeof v === "string" && DIMENSION_SET.has(v);
}

const FILTER_KEYS = ["family", "kind", "scope", "agent", "stage", "status", "repo", "model", "worker"] as const;
const FILTER_RE = /^[A-Za-z0-9._:/@-]{1,200}$/;
const STATUSES = ["COMMITTED", "PENDING", "DISCARDED"] as const;
const STATUS_SET: ReadonlySet<string> = new Set(STATUSES);

/** Validate the filter query values. Returns the filters, or an error message. */
export function parseComputeFilters(query: Readonly<Record<string, unknown>>): { filters: ComputeFilters } | { error: string } {
  const filters: ComputeFilters = {};
  for (const k of FILTER_KEYS) {
    const v = query[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" || !FILTER_RE.test(v)) return { error: `invalid ${k} filter` };
    if (k === "status" && !STATUS_SET.has(v)) return { error: "status must be one of COMMITTED, PENDING, DISCARDED" };
    filters[k] = v;
  }
  return { filters };
}

/** The produced time a row is attributed to (the collect time when the engine reported none),
 *  normalised to UTC `YYYY-MM-DDTHH:MM:SS.SSSZ` so lexical window comparisons and hourly grouping
 *  are correct whatever precision/offset the engine reported (`…:00Z` vs `…:00.500Z`). */
export const COMPUTE_AT_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(produced_at, collected_at))";

function whereClause(from: string, to: string, filters: ComputeFilters): { sql: string; params: string[] } {
  const parts = [`${COMPUTE_AT_SQL} >= ?`, `${COMPUTE_AT_SQL} < ?`];
  const params = [from, to];
  for (const k of FILTER_KEYS) {
    const v = filters[k];
    if (typeof v !== "string") continue;
    const expr = DIMENSION_SQL[k];
    if (expr === null) {
      // An unrecorded dimension: every call is `unknown`.
      if (v !== UNKNOWN) parts.push("0");
      continue;
    }
    parts.push(`${expr} = ?`);
    params.push(v);
  }
  return { sql: parts.join(" AND "), params };
}

// ── Math ───────────────────────────────────────────────────────────────────────────────────────

/** Nearest-rank percentile (`p` in (0,100]) of the values; null when empty. The SQL reads use the same
 *  rank, `ceil(p/100 · n)`. */
export function percentileNearestRank(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? null;
}

/** P95 rank in SQL: ceil(0.95·n) with integer arithmetic. */
const P95_RANK_SQL = "((n * 95 + 99) / 100)";

const secs = (us: number | null): number | null => (us === null ? null : us / 1_000_000);

interface AggRow {
  calls: number;
  measured: number;
  absent: number;
  unknown_version: number;
  malformed: number;
  cpu_us: number | null;
  wall_us: number | null;
  max_rss: number | null;
}

const AGG_SELECT = `COUNT(*) AS calls,
  SUM(CASE WHEN measurement_state = 'measured' THEN 1 ELSE 0 END) AS measured,
  SUM(CASE WHEN measurement_state = 'absent' THEN 1 ELSE 0 END) AS absent,
  SUM(CASE WHEN measurement_state = 'unknown_version' THEN 1 ELSE 0 END) AS unknown_version,
  SUM(CASE WHEN measurement_state = 'malformed' THEN 1 ELSE 0 END) AS malformed,
  SUM(CASE WHEN measurement_state = 'measured' THEN cpu_us END) AS cpu_us,
  SUM(CASE WHEN measurement_state = 'measured' THEN wall_us END) AS wall_us,
  MAX(CASE WHEN measurement_state = 'measured' THEN max_rss_bytes END) AS max_rss`;

function totalsOf(r: AggRow | undefined, p95: number | null): { totals: ComputeTotals; measurement: ComputeMeasurementCounts; coverage: ComputeCoverage } {
  const calls = Number(r?.calls ?? 0);
  const measured = Number(r?.measured ?? 0);
  const cpu = measured > 0 ? secs(r?.cpu_us ?? null) : null;
  const wall = measured > 0 ? secs(r?.wall_us ?? null) : null;
  return {
    totals: {
      calls,
      measuredCalls: measured,
      cpuSeconds: cpu,
      wallSeconds: wall,
      cpuSecondsPerCall: cpu === null ? null : cpu / measured,
      wallSecondsPerCall: wall === null ? null : wall / measured,
      maxRssBytes: measured > 0 && r?.max_rss !== null && r?.max_rss !== undefined ? Number(r.max_rss) : null,
      p95RssBytes: p95,
    },
    measurement: {
      measured,
      absent: Number(r?.absent ?? 0),
      unknownVersion: Number(r?.unknown_version ?? 0),
      malformed: Number(r?.malformed ?? 0),
    },
    coverage: { eligible: calls, measured, ratio: calls > 0 ? measured / calls : null },
  };
}

/** P95 OS max RSS per group key (`keyExpr`), computed in SQL over measured rows. */
function p95ByKey(db: SqliteDb, keyExpr: string, where: { sql: string; params: string[] }): Map<string, number> {
  const rows = db.all<{ k: string; r: number }>(
    `WITH m AS (
       SELECT ${keyExpr} AS k, max_rss_bytes AS r,
              ROW_NUMBER() OVER (PARTITION BY ${keyExpr} ORDER BY max_rss_bytes) AS rn,
              COUNT(*) OVER (PARTITION BY ${keyExpr}) AS n
       FROM compute_command_usage
       WHERE ${where.sql} AND measurement_state = 'measured' AND max_rss_bytes IS NOT NULL)
     SELECT k, r FROM m WHERE rn = ${P95_RANK_SQL}`,
    where.params,
  );
  return new Map(rows.map((x) => [String(x.k), Number(x.r)]));
}

// ── Collection status ──────────────────────────────────────────────────────────────────────────

/** Collection health: lag, truncation, errors, completeness. Distinct from measurement coverage. */
export function computeCollectionStatus(db: SqliteDb, env: Record<string, string | undefined> = process.env): ComputeCollectionStatus {
  const s = db.all<{
    last_pass_at: string | null;
    last_complete_at: string | null;
    lag_ms: number | null;
    partial: number;
    budget_exhausted: number;
    last_error: string | null;
    runs_pending: number;
  }>("SELECT last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, last_error, runs_pending FROM compute_collect_state WHERE id = 1")[0];
  const runs = db.all<{ tracked: number; partial: number; errors: number }>(
    "SELECT COUNT(*) AS tracked, COALESCE(SUM(CASE WHEN partial = 1 THEN 1 ELSE 0 END), 0) AS partial, COALESCE(SUM(CASE WHEN last_error IS NOT NULL THEN 1 ELSE 0 END), 0) AS errors FROM compute_collect_runs",
  )[0];
  const partial = (s?.partial ?? 0) === 1;
  const budgetExhausted = (s?.budget_exhausted ?? 0) === 1;
  const lastError = s?.last_error ?? null;
  // Informational only: an active agent whose history is fully read is not an incomplete collection.
  const runsPending = Number(s?.runs_pending ?? 0);
  const runsPartial = Number(runs?.partial ?? 0);
  const runsWithErrors = Number(runs?.errors ?? 0);
  return {
    enabled: computeCollectEnabled(env),
    lastPassAt: s?.last_pass_at ?? null,
    lastCompleteAt: s?.last_complete_at ?? null,
    lagMs: s?.lag_ms === null || s?.lag_ms === undefined ? null : Number(s.lag_ms),
    partial,
    budgetExhausted,
    lastError,
    runsTracked: Number(runs?.tracked ?? 0),
    runsPending,
    runsPartial,
    runsWithErrors,
    complete: s !== undefined && !partial && !budgetExhausted && lastError === null && runsPartial === 0 && runsWithErrors === 0,
  };
}

// ── Summary ────────────────────────────────────────────────────────────────────────────────────

export interface ComputeReadOpts {
  since: ComputeRange;
  nowMs: number;
  filters?: ComputeFilters;
  env?: Record<string, string | undefined>;
}

/** The ONE compute summary: totals, measurement counters, coverage, status splits, an hourly series
 *  (every hour of the range, zero-call hours included) and collection health. */
export function computeSummary(db: SqliteDb, opts: ComputeReadOpts): ComputeSummary {
  const { from, to } = computeWindow(opts.since, opts.nowMs);
  const filters = opts.filters ?? {};
  const where = whereClause(from, to, filters);
  const agg = db.all<AggRow>(`SELECT ${AGG_SELECT} FROM compute_command_usage WHERE ${where.sql}`, where.params)[0];
  const p95 = p95ByKey(db, "'all'", where).get("all") ?? null;
  const { totals, measurement, coverage } = totalsOf(agg, p95);

  const statuses: ComputeStatusSplit[] = STATUSES.map((status) => {
    const w = whereClause(from, to, { ...filters, status });
    const r = filters.status && filters.status !== status ? undefined : db.all<AggRow>(`SELECT ${AGG_SELECT} FROM compute_command_usage WHERE ${w.sql}`, w.params)[0];
    const t = totalsOf(r, null).totals;
    return { status, calls: t.calls, measuredCalls: t.measuredCalls, cpuSeconds: t.cpuSeconds };
  });

  const hourly = db.all<AggRow & { h: string }>(
    `SELECT substr(${COMPUTE_AT_SQL}, 1, 13) AS h, ${AGG_SELECT} FROM compute_command_usage WHERE ${where.sql} GROUP BY h`,
    where.params,
  );
  const byHour = new Map(hourly.map((r) => [r.h, r]));
  const series: ComputePoint[] = [];
  const startMs = Math.floor(Date.parse(from) / HOUR_MS) * HOUR_MS;
  for (let h = startMs; h < opts.nowMs; h += HOUR_MS) {
    const iso = new Date(h).toISOString();
    const t = totalsOf(byHour.get(iso.slice(0, 13)), null).totals;
    series.push({ t: iso, calls: t.calls, measuredCalls: t.measuredCalls, cpuSeconds: t.cpuSeconds, wallSeconds: t.wallSeconds, maxRssBytes: t.maxRssBytes });
  }

  return {
    since: opts.since,
    from,
    to,
    filters,
    totals,
    measurement,
    coverage,
    statuses,
    series,
    collection: computeCollectionStatus(db, opts.env),
  };
}

// ── Breakdown ──────────────────────────────────────────────────────────────────────────────────

export const COMPUTE_BREAKDOWN_DEFAULT_LIMIT = 50;

/** Compute usage grouped by one dimension, CPU seconds descending (then calls, then key). */
export function computeBreakdown(db: SqliteDb, opts: ComputeReadOpts & { by: ComputeDimension; limit?: number }): ComputeBreakdown {
  const { from, to } = computeWindow(opts.since, opts.nowMs);
  const filters = opts.filters ?? {};
  const where = whereClause(from, to, filters);
  const expr = DIMENSION_SQL[opts.by];
  const keyExpr = expr ?? `'${UNKNOWN}'`;
  const limit = Math.max(1, Math.min(500, opts.limit ?? COMPUTE_BREAKDOWN_DEFAULT_LIMIT));
  const groups = db.all<AggRow & { k: string }>(
    `SELECT ${keyExpr} AS k, ${AGG_SELECT} FROM compute_command_usage WHERE ${where.sql}
     GROUP BY k ORDER BY COALESCE(SUM(CASE WHEN measurement_state = 'measured' THEN cpu_us END), -1) DESC, calls DESC, k ASC LIMIT ${limit + 1}`,
    where.params,
  );
  const truncated = groups.length > limit;
  const p95 = p95ByKey(db, keyExpr, where);
  const rows: ComputeBreakdownRow[] = groups.slice(0, limit).map((g) => {
    const key = String(g.k);
    return { key, ...totalsOf(g, p95.get(key) ?? null) };
  });
  return { since: opts.since, from, to, by: opts.by, available: expr !== null, filters, rows, truncated };
}
