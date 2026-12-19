// Compute-usage collection (issue #1555, part of #1551): a resumable, idempotent SQLite projection of
// foreground Bash resource usage read from Nano Engine Agent Instance History.
//
// - Runs by default, independent of the optional friction sweep and OFF the workflow critical path
//   (its own self-scheduling loop in main.ts; never a BPMN task).
// - Each pass discovers recently updated agent instances (watermark + overlap, via the shared bounded
//   `listWindowAgentInstances`), then reads each instance's history INCREMENTALLY from a persisted
//   cursor (the shared `readPaged`, app/agentHistoryRead.ts), reconciles items still PENDING, and runs
//   one final full reconciliation when the instance completes. Reads are bounded in concurrency, pages
//   and bytes; a budget stop or a read error leaves a safe resume point and a `partial` indicator.
// - Every write is an upsert keyed by (agent instance key, history item key), so a duplicate read, a
//   restart, a failed transaction or a PENDING → COMMITTED/DISCARDED transition never double-charges
//   and never skips work. Each run's rows and its cursor commit in ONE transaction.
// - Calls are correlated with their results WITHIN an activation (jobLeaseToken/jobKey), never by
//   toolCallId alone — a toolCallId reused by another attempt cannot steal a classification.
// - Only allowlisted enums and counters are stored (app/toolResources.ts, app/commandClassifier.ts):
//   never raw commands, arguments, output, paths, environment or credentials.
// - Dashboards read the projection; they never scan transcripts.

import type { AgentHistoryRecord, AgentInstanceSummary, EngineClient, SqliteDb } from "@nanobpm/urban";
import { AGENT_HISTORY_COMMIT_STATUSES, AGENT_HISTORY_PAGE_SIZE, mapBounded, type ReadBudget, readBudget, readPaged } from "./agentHistoryRead.ts";
import { classifyCommand } from "./commandClassifier.ts";
import { readEnv } from "./contracts.ts";
import { listWindowAgentInstances } from "./friction.ts";
import { parseBashToolResources } from "./toolResources.ts";

/** Pass cadence: discover recently updated instances every minute. */
export const COMPUTE_COLLECT_INTERVAL_MS = 60_000;
/** First-pass lookback (engine transcript retention is ~24h). */
export const COMPUTE_FIRST_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Every discovery re-lists this far behind the watermark: late-visible rows and equal timestamps at
 *  a truncated page boundary are re-seen (the per-run upsert absorbs the overlap). */
export const COMPUTE_DISCOVERY_OVERLAP_MS = 5 * 60 * 1000;
/** Initial detail retention (documented in docs/compute-usage.md). */
export const COMPUTE_DETAIL_RETENTION_DAYS = 90;
/** The engine's terminal agent-instance status. */
const TERMINAL_STATUSES = new Set(["COMPLETED"]);

export interface ComputeLimits {
  /** Agent-instance discovery pages per pass. */
  discoveryPages: number;
  /** Agent-instance discovery bytes per pass. */
  discoveryBytes: number;
  /** History bytes per pass, shared by every run read. */
  historyBytes: number;
  /** History pages per pass, shared by every run read. */
  historyPages: number;
  /** Runs read per pass. */
  runsPerPass: number;
  /** Concurrent run reads. */
  concurrency: number;
  pageSize: number;
}

export const DEFAULT_COMPUTE_LIMITS: ComputeLimits = {
  discoveryPages: 5,
  discoveryBytes: 8 * 1024 * 1024,
  historyBytes: 16 * 1024 * 1024,
  historyPages: 200,
  runsPerPass: 50,
  concurrency: 4,
  pageSize: AGENT_HISTORY_PAGE_SIZE,
};

/** Collection is ON by default; `NANO_COMPUTE_COLLECT=off` (or `false`/`0`) disables it. */
export function computeCollectEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = readEnv("NANO_COMPUTE_COLLECT", env)?.trim().toLowerCase();
  return !(v === "off" || v === "false" || v === "0");
}

export type ComputeEngine = Pick<EngineClient, "searchAgentInstancesPage" | "searchAgentInstanceHistoryPage">;

export interface ComputeCollectDeps {
  db: SqliteDb;
  engine: ComputeEngine;
  now?: Date;
  limits?: Partial<ComputeLimits>;
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

export interface ComputePassResult {
  discovered: number;
  runsRead: number;
  itemsWritten: number;
  finalized: number;
  partial: boolean;
  budgetExhausted: boolean;
  errors: number;
  /** A discovery failure (the watermark did not move). */
  discoveryError?: string;
}

interface RunRow {
  agent_instance_key: string;
  process_instance_key: string | null;
  root_process_instance_key: string | null;
  process_definition_id: string | null;
  element_id: string | null;
  instance_status: string | null;
  last_updated_date: string | null;
  resume_after: string | null;
  read_through: string | null;
  finalized: number;
  partial: number;
}

interface StateRow {
  watermark: string | null;
}

function errText(err: unknown): string {
  // Only the error class and a bounded message — never a payload.
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return msg.slice(0, 300);
}

/** Run `fn` in one IMMEDIATE transaction; roll back (and rethrow) on any failure. */
export function inTransaction<T>(db: SqliteDb, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** The activation that produced a history item: correlation scope for its tool calls. */
export function activationKey(r: Pick<AgentHistoryRecord, "jobLeaseToken" | "jobKey" | "elementInstanceKey">): string {
  return r.jobLeaseToken ?? r.jobKey ?? r.elementInstanceKey ?? "";
}

function readState(db: SqliteDb): StateRow | null {
  return db.all<StateRow>("SELECT watermark FROM compute_collect_state WHERE id = 1")[0] ?? null;
}

function upsertDiscovered(db: SqliteDb, runs: readonly AgentInstanceSummary[], nowIso: string): void {
  for (const r of runs) {
    const last = r.lastUpdatedDate ?? r.completionDate ?? null;
    // New history after a finalisation (or any change) re-opens the run.
    db.run(
      `INSERT INTO compute_collect_runs (agent_instance_key, process_instance_key, root_process_instance_key, process_definition_id,
         element_id, instance_status, last_updated_date, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_instance_key) DO UPDATE SET
         process_instance_key = excluded.process_instance_key,
         root_process_instance_key = excluded.root_process_instance_key,
         process_definition_id = excluded.process_definition_id,
         element_id = excluded.element_id,
         finalized = CASE WHEN compute_collect_runs.last_updated_date IS NOT excluded.last_updated_date
                            OR compute_collect_runs.instance_status IS NOT excluded.instance_status
                          THEN 0 ELSE compute_collect_runs.finalized END,
         instance_status = excluded.instance_status,
         last_updated_date = excluded.last_updated_date,
         updated_at = excluded.updated_at`,
      [
        r.agentInstanceKey,
        r.processInstanceKey,
        r.rootProcessInstanceKey ?? null,
        r.processDefinitionId ?? null,
        r.elementId ?? null,
        r.status,
        last,
        nowIso,
      ],
    );
  }
}

/** Runs needing a read this pass: unfinalised, and either never/partly read, changed since the
 *  last full read, nonterminal with PENDING items, or terminal awaiting final reconciliation. */
function workList(db: SqliteDb, limit: number): RunRow[] {
  return db.all<RunRow>(
    `SELECT r.* FROM compute_collect_runs r
     WHERE r.finalized = 0 AND (
       r.read_through IS NULL OR r.partial = 1 OR r.read_through IS NOT r.last_updated_date
       OR r.instance_status = 'COMPLETED'
       OR EXISTS (SELECT 1 FROM compute_command_usage u WHERE u.agent_instance_key = r.agent_instance_key AND u.commit_status = 'PENDING')
     )
     ORDER BY r.last_updated_date ASC, r.agent_instance_key ASC
     LIMIT ?`,
    [limit],
  );
}

interface RunRead {
  records: AgentHistoryRecord[];
  complete: boolean;
  resumeAfter: string | null;
  error?: unknown;
}

/** Incremental history read from `startAfter`; returns the cursor of the last page's START so the
 *  next pass re-reads only that page plus anything newer (upserts absorb the overlap). */
async function readIncremental(engine: ComputeEngine, run: RunRow, budget: ReadBudget, limits: ComputeLimits, startAfter: string | undefined): Promise<RunRead> {
  let lastPageStart: string | undefined = startAfter;
  const statuses = [...AGENT_HISTORY_COMMIT_STATUSES];
  const read = await readPaged<AgentHistoryRecord>({
    fetchPage: async (after) => {
      const page = await engine.searchAgentInstanceHistoryPage(run.agent_instance_key, {
        filter: { commitStatus: { $in: statuses } },
        page: after === undefined ? { limit: limits.pageSize } : { limit: limits.pageSize, after },
      });
      if (page.items.length > 0) lastPageStart = after;
      return page;
    },
    key: (r) => r.historyItemKey,
    budget,
    ...(startAfter === undefined ? {} : { startAfter }),
    onDuplicate: "replace",
    captureErrors: true,
  });
  if (read.stop === "complete") return { records: read.items, complete: true, resumeAfter: lastPageStart ?? null };
  return { records: read.items, complete: false, resumeAfter: read.resumeAfter ?? null, error: read.error };
}

/** Re-read items still PENDING by key so a PENDING → COMMITTED/DISCARDED transition is reconciled. */
async function readPendingKeys(engine: ComputeEngine, db: SqliteDb, run: RunRow, budget: ReadBudget, limits: ComputeLimits): Promise<RunRead> {
  const keys = db
    .all<{ k: string }>("SELECT history_item_key AS k FROM compute_command_usage WHERE agent_instance_key = ? AND commit_status = 'PENDING' ORDER BY history_item_key LIMIT ?", [
      run.agent_instance_key,
      limits.pageSize,
    ])
    .map((r) => r.k);
  if (keys.length === 0) return { records: [], complete: true, resumeAfter: null };
  const statuses = [...AGENT_HISTORY_COMMIT_STATUSES];
  const read = await readPaged<AgentHistoryRecord>({
    fetchPage: (after) =>
      engine.searchAgentInstanceHistoryPage(run.agent_instance_key, {
        filter: { commitStatus: { $in: statuses }, historyItemKey: { $in: keys } },
        page: after === undefined ? { limit: limits.pageSize } : { limit: limits.pageSize, after },
      }),
    key: (r) => r.historyItemKey,
    budget,
    onDuplicate: "replace",
    captureErrors: true,
  });
  return { records: read.items, complete: read.stop === "complete", resumeAfter: null, error: read.error };
}

/** Write one run's records (+ cursor) atomically. Returns the number of result rows written. */
export function writeRunRecords(
  db: SqliteDb,
  run: Pick<RunRow, "agent_instance_key" | "process_instance_key" | "root_process_instance_key" | "process_definition_id" | "element_id">,
  records: readonly AgentHistoryRecord[],
  nowIso: string,
): number {
  let written = 0;
  // Calls first, so a result on the same page correlates.
  for (const r of records) {
    if (r.role === "TOOL_RESULT") continue;
    for (const c of r.toolCalls) {
      if (c.toolName.toLowerCase() !== "bash") continue;
      const cls = classifyCommand(c.arguments.command);
      db.run(
        `INSERT INTO compute_tool_calls (agent_instance_key, history_item_key, activation_key, tool_call_id, command_family, command_kind, command_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent_instance_key, history_item_key, tool_call_id) DO NOTHING`,
        [r.agentInstanceKey, r.historyItemKey, activationKey(r), c.toolCallId, cls.family, cls.kind, cls.scope],
      );
      // A result read before its call (earlier pass) picks up the classification now.
      db.run(
        `UPDATE compute_command_usage SET command_family = ?, command_kind = ?, command_scope = ?, updated_at = ?
         WHERE agent_instance_key = ? AND activation_key = ? AND tool_call_id = ? AND command_family = 'unknown' AND command_kind = 'unknown'`,
        [cls.family, cls.kind, cls.scope, nowIso, r.agentInstanceKey, activationKey(r), c.toolCallId],
      );
    }
  }
  for (const r of records) {
    const parse = parseBashToolResources(r);
    if (parse.status === "not_applicable") continue;
    const act = activationKey(r);
    const callId = r.toolCalls.find((c) => c.toolName.toLowerCase() === "bash")?.toolCallId ?? null;
    // Correlate within the activation: the latest call with this id at or before the result.
    const call =
      callId === null
        ? undefined
        : db.all<{ f: string; k: string; s: string }>(
            `SELECT command_family AS f, command_kind AS k, command_scope AS s FROM compute_tool_calls
             WHERE agent_instance_key = ? AND activation_key = ? AND tool_call_id = ?
               AND (length(history_item_key) < length(?) OR (length(history_item_key) = length(?) AND history_item_key <= ?))
             ORDER BY length(history_item_key) DESC, history_item_key DESC LIMIT 1`,
            [r.agentInstanceKey, act, callId, r.historyItemKey, r.historyItemKey, r.historyItemKey],
          )[0];
    const m = parse.status === "measured" ? parse.measurement : null;
    db.run(
      `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, tool_call_id, job_key, element_instance_key,
         process_instance_key, root_process_instance_key, process_definition_id, element_id, produced_at, commit_status,
         command_family, command_kind, command_scope, measurement_state, wall_us, user_us, system_us, cpu_us, max_rss_bytes, collected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_instance_key, history_item_key) DO UPDATE SET
         commit_status = excluded.commit_status,
         measurement_state = excluded.measurement_state,
         wall_us = excluded.wall_us, user_us = excluded.user_us, system_us = excluded.system_us,
         cpu_us = excluded.cpu_us, max_rss_bytes = excluded.max_rss_bytes,
         command_family = CASE WHEN excluded.command_family <> 'unknown' THEN excluded.command_family ELSE compute_command_usage.command_family END,
         command_kind = CASE WHEN excluded.command_family <> 'unknown' THEN excluded.command_kind ELSE compute_command_usage.command_kind END,
         command_scope = CASE WHEN excluded.command_family <> 'unknown' THEN excluded.command_scope ELSE compute_command_usage.command_scope END,
         updated_at = excluded.updated_at`,
      [
        r.agentInstanceKey,
        r.historyItemKey,
        act || null,
        callId,
        r.jobKey ?? null,
        r.elementInstanceKey ?? null,
        run.process_instance_key,
        run.root_process_instance_key,
        run.process_definition_id,
        run.element_id,
        r.producedAt ?? null,
        r.commitStatus,
        call?.f ?? "unknown",
        call?.k ?? "unknown",
        call?.s ?? "unknown",
        parse.status === "measured" ? "measured" : parse.reason,
        m?.wallUs ?? null,
        m?.userUs ?? null,
        m?.systemUs ?? null,
        m?.cpuUs ?? null,
        m?.maxRssBytes ?? null,
        nowIso,
        nowIso,
      ],
    );
    written += 1;
  }
  return written;
}

/** One collection pass. Never throws for an engine read failure: it records it as an indicator. */
export async function collectComputeUsage(deps: ComputeCollectDeps): Promise<ComputePassResult> {
  const { db, engine } = deps;
  const limits: ComputeLimits = { ...DEFAULT_COMPUTE_LIMITS, ...deps.limits };
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const result: ComputePassResult = { discovered: 0, runsRead: 0, itemsWritten: 0, finalized: 0, partial: false, budgetExhausted: false, errors: 0 };

  // ── Discover ──
  const prior = readState(db)?.watermark ?? null;
  const readStart = new Date(prior === null ? now.getTime() - COMPUTE_FIRST_LOOKBACK_MS : Date.parse(prior) - COMPUTE_DISCOVERY_OVERLAP_MS).toISOString();
  let watermark = prior;
  try {
    const listed = await listWindowAgentInstances(engine, { readStart, windowEnd: nowIso }, { maxPages: limits.discoveryPages, maxBytes: limits.discoveryBytes });
    result.discovered = listed.runs.length;
    const next = listed.truncated ? listed.lastInstant : nowIso;
    inTransaction(db, () => upsertDiscovered(db, listed.runs, nowIso));
    if (next !== null && (watermark === null || Date.parse(next) > Date.parse(watermark))) watermark = next;
    if (listed.truncated) {
      result.partial = true;
      result.budgetExhausted = true;
      if (listed.tieStall) deps.log?.warn("compute collect: discovery stalled on equal timestamps beyond the page ceiling", { pages: listed.pages });
    }
  } catch (err) {
    result.discoveryError = errText(err);
    result.errors += 1;
    result.partial = true;
  }

  // ── Read ──
  const budget = readBudget({ bytes: limits.historyBytes, pages: limits.historyPages });
  const runs = workList(db, limits.runsPerPass);
  await mapBounded(runs, limits.concurrency, async (run) => {
    const terminal = run.instance_status !== null && TERMINAL_STATUSES.has(run.instance_status);
    // Final reconciliation: a terminal run is read whole once (from the start) — either because it was
    // never read, or because its incremental reads already caught up with its final state.
    const finalRead = terminal && (run.resume_after === null || (run.partial === 0 && run.read_through === run.last_updated_date));
    const inc = await readIncremental(engine, run, budget, limits, finalRead ? undefined : (run.resume_after ?? undefined));
    const pend = inc.complete ? await readPendingKeys(engine, db, run, budget, limits) : { records: [], complete: false, resumeAfter: null };
    const records = [...inc.records, ...pend.records];
    const complete = inc.complete && pend.complete;
    const error = inc.error ?? pend.error;
    try {
      inTransaction(db, () => {
        result.itemsWritten += writeRunRecords(db, run, records, nowIso);
        const pendingLeft = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM compute_command_usage WHERE agent_instance_key = ? AND commit_status = 'PENDING'", [
          run.agent_instance_key,
        ])[0]?.n;
        const finalize = complete && finalRead && (pendingLeft ?? 0) === 0;
        db.run(
          `UPDATE compute_collect_runs SET resume_after = ?, read_through = CASE WHEN ? THEN ? ELSE read_through END,
             partial = ?, finalized = ?, last_error = ?, updated_at = ? WHERE agent_instance_key = ?`,
          [
            inc.resumeAfter,
            complete ? 1 : 0,
            run.last_updated_date,
            complete ? 0 : 1,
            finalize ? 1 : 0,
            error === undefined ? null : errText(error),
            nowIso,
            run.agent_instance_key,
          ],
        );
        if (finalize) result.finalized += 1;
      });
      result.runsRead += 1;
    } catch (err) {
      // Rolled back: cursor untouched, so the next pass re-reads the same items (upserts, no double charge).
      result.errors += 1;
      deps.log?.warn("compute collect: write failed; run will be re-read", { error: errText(err) });
    }
    if (!complete) result.partial = true;
    if (error !== undefined) result.errors += 1;
  });
  if (budget.exhausted) {
    result.budgetExhausted = true;
    result.partial = true;
  }

  // ── Retention + state ──
  const cutoff = new Date(now.getTime() - COMPUTE_DETAIL_RETENTION_DAYS * 86_400_000).toISOString();
  const pending = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM compute_collect_runs WHERE finalized = 0")[0]?.n ?? 0;
  inTransaction(db, () => {
    db.run("DELETE FROM compute_command_usage WHERE produced_at IS NOT NULL AND produced_at < ?", [cutoff]);
    db.run("DELETE FROM compute_tool_calls WHERE agent_instance_key IN (SELECT agent_instance_key FROM compute_collect_runs WHERE finalized = 1 AND last_updated_date < ?)", [cutoff]);
    db.run("DELETE FROM compute_collect_runs WHERE finalized = 1 AND last_updated_date < ?", [cutoff]);
    const lag = watermark === null ? null : Math.max(0, now.getTime() - Date.parse(watermark));
    db.run(
      `INSERT INTO compute_collect_state (id, watermark, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, last_error, runs_pending)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET watermark = excluded.watermark, last_pass_at = excluded.last_pass_at,
         last_complete_at = COALESCE(excluded.last_complete_at, compute_collect_state.last_complete_at),
         lag_ms = excluded.lag_ms, partial = excluded.partial, budget_exhausted = excluded.budget_exhausted,
         last_error = excluded.last_error, runs_pending = excluded.runs_pending`,
      [watermark, nowIso, result.partial ? null : nowIso, lag, result.partial ? 1 : 0, result.budgetExhausted ? 1 : 0, result.discoveryError ?? null, pending],
    );
  });
  return result;
}
