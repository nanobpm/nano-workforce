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
import type { ComputeBreakdown, ComputeCollection, ComputeGroup, ComputeMetrics, ComputePoint, ComputeSummary } from "../nano-generated/api-io.d.ts";
import { canonicalProducedAt } from "./computeCollect.ts";
import { normalizeRepo, repoEvidence, resolveRepo } from "./computeRepo.ts";
import { readEnv } from "./contracts.ts";
import { MIB_MS_PER_GIB_S } from "./toolResources.ts";

export type { ComputeBreakdown, ComputeCollection, ComputeMetrics, ComputeSummary };

const HOUR_MS = 3_600_000;

export const COMPUTE_RANGES = ["24h", "7d", "30d", "90d"] as const;
export type ComputeRange = (typeof COMPUTE_RANGES)[number];
const RANGE_MS: Record<ComputeRange, number> = { "24h": 24 * HOUR_MS, "7d": 7 * 24 * HOUR_MS, "30d": 30 * 24 * HOUR_MS, "90d": 90 * 24 * HOUR_MS };

export function parseComputeRange(raw: string | null | undefined): ComputeRange | null {
  const v = (raw ?? "24h").trim();
  return COMPUTE_RANGES.find((r) => r === v) ?? null;
}

/** Breakdown dimensions. `command` is the command family; `model` has no source yet, so it is `unknown`. */
export const COMPUTE_DIMENSIONS = ["command", "kind", "scope", "repo", "model", "agent", "worker", "stage", "status", "repoSource"] as const;
export type ComputeDimension = (typeof COMPUTE_DIMENSIONS)[number];

export function parseComputeDimension(raw: string | null | undefined): ComputeDimension | null {
  const v = (raw ?? "command").trim();
  return COMPUTE_DIMENSIONS.find((d) => d === v) ?? null;
}

export const UNKNOWN = "unknown";
export const MEASUREMENT_STATES = ["measured", "absent", "unknown_version", "malformed"] as const;
/** Memory-sample states of a row (app/toolResources.ts) plus `unmeasured` when the command itself
 *  carried no measurement. Only `sampled`/`partial` contribute GiB·s; none of the others is zero. */
export const MEMORY_STATES = ["sampled", "partial", "none", "unknown_version", "malformed", "unmeasured"] as const;
export const COMMIT_STATUSES = ["PENDING", "COMMITTED", "DISCARDED"] as const;

export type ComputeFilters = Partial<Record<ComputeDimension, string>>;

/** One attributed projection row (enums and counters only). */
export interface ComputeRow {
  producedAt: string;
  command: string;
  kind: string;
  scope: string;
  repo: string;
  /** How `repo` was resolved (app/computeRepo.ts): process | root | ambiguous | unlinked. */
  repoSource: string;
  model: string;
  agent: string;
  worker: string;
  stage: string;
  status: string;
  measurementState: string;
  cpuUs: number | null;
  wallUs: number | null;
  maxRssBytes: number | null;
  /** Memory-sample state (MEMORY_STATES) and its measured integral; NULL counters unless sampled/partial. */
  memoryState: string;
  rssMiBMs: number | null;
  memoryCoveredMs: number | null;
  /** Linkage keys (never displayed): the command's own and root process instance, and its job/activation.
   *  Used by derived reads (app/computeTestEconomics.ts) for per-run repeats and delivery linkage. */
  processKey: string | null;
  rootKey: string | null;
  runKey: string | null;
  /** Agent History identity of the command's TOOL_RESULT item (issue #1560 drill-down): the primary key
   *  of the projection, plus the job/element/definition it ran under. Identifiers only, never content. */
  agentInstanceKey: string;
  historyItemKey: string;
  jobKey: string | null;
  elementInstanceKey: string | null;
  processDefinitionId: string | null;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Nearest-rank percentile (p in (0, 100]) of a list; null when empty. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}

/** Midpoint median: the mean of the two middle values for an even-sized sample. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] ?? null) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

/** Sampled memory-seconds over a row set (issue #1825). Sums MEASURED MiB·ms only and converts once
 *  (÷ MIB_MS_PER_GIB_S). Never peak × duration and never extrapolated over gaps or unsampled commands;
 *  partial samples are kept but reported apart. It is additive per-process RSS (shared pages counted
 *  per process), not physical host memory. `gibSeconds` is null when commands exist but none was sampled. */
export function memoryOf(rows: readonly ComputeRow[]): Pick<ComputeMetrics, "gibSeconds" | "partialGibSeconds" | "memorySampled" | "memoryPartial" | "memoryCoverage" | "memoryCoveredSeconds" | "byMemoryState"> {
  let mibMs = 0;
  let partialMibMs = 0;
  let coveredMs = 0;
  let sampled = 0;
  let partial = 0;
  const byMemoryState: Record<string, number> = Object.fromEntries(MEMORY_STATES.map((s) => [s, 0]));
  for (const r of rows) {
    byMemoryState[r.memoryState] = (byMemoryState[r.memoryState] ?? 0) + 1;
    if ((r.memoryState !== "sampled" && r.memoryState !== "partial") || r.rssMiBMs === null) continue;
    mibMs += r.rssMiBMs;
    coveredMs += r.memoryCoveredMs ?? 0;
    if (r.memoryState === "partial") {
      partial++;
      partialMibMs += r.rssMiBMs;
    } else sampled++;
  }
  const any = sampled + partial;
  const unknown = rows.length > 0 && any === 0;
  return {
    gibSeconds: unknown ? null : r6(mibMs / MIB_MS_PER_GIB_S),
    partialGibSeconds: unknown ? null : r6(partialMibMs / MIB_MS_PER_GIB_S),
    memorySampled: sampled,
    memoryPartial: partial,
    memoryCoverage: rows.length === 0 ? null : r6(any / rows.length),
    memoryCoveredSeconds: unknown ? null : r6(coveredMs / 1000),
    byMemoryState,
  };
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
    ...memoryOf(rows),
  };
}

function nz(v: string | null | undefined): string {
  return v === null || v === undefined || v.trim() === "" ? UNKNOWN : v;
}

/** The attributed rows produced in [fromIso, toIso). Repo is the WORKFLOW owner resolved by the
 *  canonical app/computeRepo.ts (exact process evidence first, root fallback, ambiguous/unlinked stay
 *  `unknown` with their reason in `repoSource`). Agent comes from the job attempt. The attempt row records only the FIRST leasing worker
 *  (recordAgentJobAttempt never overwrites it), so it is lease-specific only for a job that was
 *  leased once: when the job's commands span more than one activation (lease) the worker is
 *  `unknown` for all of them, and a command produced before the recorded activation is `unknown`
 *  too — never charged to a worker that cannot be shown to own it. A missing join
 *  stays `unknown`. */
export function computeRows(db: SqliteDb, fromIso: string, toIso: string): ComputeRow[] {
  const rows = db.all<{
    produced_at: string;
    command_family: string;
    command_kind: string;
    command_scope: string;
    process_instance_key: string | null;
    root_process_instance_key: string | null;
    agent: string | null;
    worker: string | null;
    element_id: string | null;
    commit_status: string;
    measurement_state: string;
    cpu_us: number | null;
    wall_us: number | null;
    max_rss_bytes: number | null;
    memory_state: string | null;
    rss_mib_ms: number | null;
    memory_covered_ms: number | null;
    job_key: string | null;
    activation_key: string | null;
    agent_instance_key: string;
    history_item_key: string;
    element_instance_key: string | null;
    process_definition_id: string | null;
  }>(
    `SELECT u.agent_instance_key, u.history_item_key, u.element_instance_key, u.process_definition_id, u.produced_at, u.command_family, u.command_kind, u.command_scope,
            u.process_instance_key, u.root_process_instance_key,
            a.job_type AS agent,
            CASE WHEN COALESCE(ac.n, 0) <= 1 AND a.worker_changed_at IS NULL
                  AND (a.activated_at IS NULL OR julianday(u.produced_at) >= julianday(a.activated_at))
                 THEN a.worker END AS worker,
            u.element_id, u.commit_status, u.measurement_state, u.cpu_us, u.wall_us, u.max_rss_bytes,
            u.memory_state, u.rss_mib_ms, u.memory_covered_ms,
            u.job_key, u.activation_key
       FROM compute_command_usage u
       LEFT JOIN agent_job_attempts a ON a.job_key = u.job_key
       LEFT JOIN (SELECT job_key, COUNT(DISTINCT activation_key) AS n FROM compute_command_usage
                   WHERE activation_key IS NOT NULL GROUP BY job_key) ac ON ac.job_key = u.job_key
      WHERE u.produced_at >= ? AND u.produced_at < ?`,
    [canonicalProducedAt(fromIso) ?? fromIso, canonicalProducedAt(toIso) ?? toIso],
  );
  const evidence = repoEvidence(db, rows.flatMap((r) => [r.process_instance_key, r.root_process_instance_key]));
  return rows.map((r) => {
    const owner = resolveRepo(evidence, r.process_instance_key, r.root_process_instance_key);
    return {
    producedAt: r.produced_at,
    command: nz(r.command_family),
    kind: nz(r.command_kind),
    scope: nz(r.command_scope),
    repo: nz(owner.repo),
    repoSource: owner.source,
    model: UNKNOWN,
    agent: nz(r.agent),
    worker: nz(r.worker),
    stage: nz(r.element_id),
    status: nz(r.commit_status),
    measurementState: nz(r.measurement_state),
    cpuUs: r.cpu_us,
    wallUs: r.wall_us,
    maxRssBytes: r.max_rss_bytes,
    // A measured legacy row (pre-#1825) has no memory_state: it carried no sample (`none`).
    memoryState: r.measurement_state !== "measured" ? "unmeasured" : (r.memory_state ?? "none"),
    rssMiBMs: r.rss_mib_ms,
    memoryCoveredMs: r.memory_covered_ms,
    processKey: r.process_instance_key,
    rootKey: r.root_process_instance_key,
    runKey: r.job_key ?? r.activation_key,
    agentInstanceKey: r.agent_instance_key,
    historyItemKey: r.history_item_key,
    jobKey: r.job_key,
    elementInstanceKey: r.element_instance_key,
    processDefinitionId: r.process_definition_id,
    };
  });
}

export function parseComputeFilters(query: Record<string, string | undefined | null>): ComputeFilters {
  const f: ComputeFilters = {};
  for (const d of COMPUTE_DIMENSIONS) {
    const v = query[d]?.trim();
    if (v) f[d] = v;
  }
  return f;
}

export function applyFilters(rows: readonly ComputeRow[], f: ComputeFilters): ComputeRow[] {
  const keys = COMPUTE_DIMENSIONS.filter((d) => f[d] !== undefined);
  // Repo compares on the canonical (lower-cased) spelling, the same as the grouping key.
  return rows.filter((r) => keys.every((d) => (d === "repo" ? r.repo === (normalizeRepo(f.repo) ?? UNKNOWN) : r[d] === f[d])));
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

export function windowOf(since: ComputeRange, nowMs: number): { fromMs: number; toMs: number } {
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
    series.push({ t: new Date(h).toISOString(), commands: m.commands, measured: m.measured, cpuSeconds: m.cpuSeconds, wallSeconds: m.wallSeconds, maxRssBytes: m.maxRssBytes, gibSeconds: m.gibSeconds, memorySampled: m.memorySampled, memoryPartial: m.memoryPartial });
  }
  return { since: opts.since, from, to, filters, totals: metricsOf(rows), series, collection: computeCollection(db, opts.nowMs) };
}

/** Metrics grouped by one dimension, highest CPU first; `unknown` is a group like any other. */
export function computeBreakdown(db: SqliteDb, opts: { since: ComputeRange; nowMs: number; by: ComputeDimension; filters?: ComputeFilters }): ComputeBreakdown {
  const { fromMs, toMs } = windowOf(opts.since, opts.nowMs);
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const filters = opts.filters ?? {};
  const rows = applyFilters(computeRows(db, from, to), filters);
  const groups = new Map<string, ComputeRow[]>();
  for (const r of rows) {
    const list = groups.get(r[opts.by]) ?? [];
    list.push(r);
    groups.set(r[opts.by], list);
  }
  const out = [...groups.entries()]
    .map(([key, g]): ComputeGroup => ({ key, ...metricsOf(g) }))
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
