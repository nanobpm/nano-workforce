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

import { createHash } from "node:crypto";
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
  /** Discovery pages for the late-visible overlap behind the watermark, budgeted APART from the
   *  forward region so re-listed overlap rows can never starve forward progress. */
  overlapPages: number;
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
  overlapPages: 2,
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
  /** A discovery failure (the watermark did not move). An allowlisted code, never a raw message. */
  discoveryError?: string;
  /** The first failure of any stage (discovery, history read, write) — an allowlisted code. */
  lastError?: string;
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
  resume_key: string | null;
  final_phase: number;
  pending_after: string | null;
  pending_first: number;
}

interface StateRow {
  watermark: string | null;
  discovery_start: string | null;
  discovery_end: string | null;
  discovery_after: string | null;
  overlap_start: string | null;
  overlap_end: string | null;
  overlap_after: string | null;
}

/** Error classes whose NAME may be stored. Anything else collapses to `Error`. */
const ERROR_NAMES = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError", "FetchError", "SqliteError"]);
export type ComputeStage = "discovery" | "history_read" | "write";

/** A sanitised, allowlisted failure code: `<stage>:<ErrorClass>[:<http status>]`. The error MESSAGE
 *  (which may carry a response body, a path or a token) and non-Error thrown values are never kept. */
export function errCode(stage: ComputeStage, err: unknown): string {
  const name = err instanceof Error && ERROR_NAMES.has(err.name) ? err.name : "Error";
  const fields: unknown[] = [];
  if (typeof err === "object" && err !== null) {
    if ("status" in err) fields.push(err.status);
    if ("statusCode" in err) fields.push(err.statusCode);
  }
  const http = fields.find((v) => typeof v === "number" && Number.isInteger(v) && v >= 100 && v <= 599);
  return http === undefined ? `${stage}:${name}` : `${stage}:${name}:${http}`;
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

/** The activation that produced a history item: correlation scope for its tool calls. Empty when the
 *  item carries no activation identifier — such an item is NEVER correlated (an unscoped toolCallId
 *  could belong to any attempt). */
export function activationKey(r: Partial<Pick<AgentHistoryRecord, "jobLeaseToken" | "jobKey" | "elementInstanceKey">>): string {
  // The lease token is a fence CREDENTIAL: it is only ever stored/compared as a deterministic,
  // source-namespaced SHA-256 digest, never raw. The other identifiers are hashed the same way so
  // the column has one uniform, non-reversible shape.
  const [kind, raw] = r.jobLeaseToken ? ["lease", r.jobLeaseToken] : r.jobKey ? ["job", r.jobKey] : r.elementInstanceKey ? ["eik", r.elementInstanceKey] : ["", ""];
  return raw ? createHash("sha256").update(`${kind}:${raw}`).digest("hex") : "";
}

function readState(db: SqliteDb): StateRow | null {
  return db.all<StateRow>("SELECT watermark, discovery_start, discovery_end, discovery_after, overlap_start, overlap_end, overlap_after FROM compute_collect_state WHERE id = 1")[0] ?? null;
}

function upsertDiscovered(db: SqliteDb, runs: readonly AgentInstanceSummary[], nowIso: string): void {
  for (const r of runs) {
    const last = r.lastUpdatedDate ?? r.completionDate ?? null;
    // New history after a finalisation (or any change) re-opens the run.
    db.run(
      `INSERT INTO compute_collect_runs (agent_instance_key, process_instance_key, root_process_instance_key, process_definition_id,
         element_id, instance_status, last_updated_date, first_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_instance_key) DO UPDATE SET
         process_instance_key = excluded.process_instance_key,
         root_process_instance_key = excluded.root_process_instance_key,
         process_definition_id = excluded.process_definition_id,
         element_id = excluded.element_id,
         finalized = CASE WHEN compute_collect_runs.last_updated_date IS NOT excluded.last_updated_date
                            OR compute_collect_runs.instance_status IS NOT excluded.instance_status
                          THEN 0 ELSE compute_collect_runs.finalized END,
         final_phase = CASE WHEN compute_collect_runs.last_updated_date IS NOT excluded.last_updated_date
                            OR compute_collect_runs.instance_status IS NOT excluded.instance_status
                          THEN 0 ELSE compute_collect_runs.final_phase END,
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
        nowIso, // first_seen_at: set on insert only (never in the UPDATE arm), so it is immutable
        nowIso,
      ],
    );
  }
}

/** Runs needing a read this pass: unfinalised, and either never/partly read, changed since the
 *  last full read, nonterminal with PENDING items, or terminal awaiting final reconciliation.
 *  Least-recently-ATTEMPTED first, so runs that stay eligible (e.g. long-PENDING items) rotate and
 *  can never starve newer ones. `limit` is the caller's cap + 1 to detect deferred work. */
function workList(db: SqliteDb, limit: number): RunRow[] {
  return db.all<RunRow>(
    `SELECT r.* FROM compute_collect_runs r
     WHERE r.finalized = 0 AND (
       r.read_through IS NULL OR r.partial = 1 OR r.read_through IS NOT r.last_updated_date
       OR r.instance_status = 'COMPLETED'
       OR EXISTS (SELECT 1 FROM compute_command_usage u WHERE u.agent_instance_key = r.agent_instance_key AND u.commit_status = 'PENDING')
     )
     ORDER BY r.last_attempt_at IS NOT NULL, r.last_attempt_at ASC, r.last_updated_date ASC, r.agent_instance_key ASC
     LIMIT ?`,
    [limit],
  );
}

interface RunRead {
  records: AgentHistoryRecord[];
  complete: boolean;
  resumeAfter: string | null;
  /** Key of the last item of the `resumeAfter` page already consumed (items at or before it are
   *  skipped on resume — key-based, so an expired prefix can never shift unread items out). */
  resumeKey: string | null;
  /** Next rotating PENDING-key position (readPendingKeys only). */
  pendingAfter?: string | null;
  error?: unknown;
}

/** Numeric order of engine history item keys (decimal strings): shorter is smaller, then lexical. */
export function compareHistoryKeys(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Incremental history read from `startAfter` (skipping items of that page keyed at or before `skipThrough`, already
 *  consumed by an earlier budget-stopped pass). A budget stop records how far into the stopped page it
 *  got, so a page larger than the per-pass budget still advances every pass instead of recharging the
 *  same prefix forever. On completion returns the cursor of the last page's START so the next pass
 *  re-reads only that page plus anything newer (upserts absorb the overlap). */
async function readIncremental(
  engine: ComputeEngine,
  run: RunRow,
  budget: ReadBudget,
  limits: ComputeLimits,
  startAfter: string | undefined,
  skipThrough: string | null,
): Promise<RunRead> {
  let lastPageStart: string | undefined = startAfter;
  let lastPageKeys: string[] = [];
  let lastPageSkippedThrough: string | null = null;
  let first = true;
  let fetched = false;
  const statuses = [...AGENT_HISTORY_COMMIT_STATUSES];
  const read = await readPaged<AgentHistoryRecord>({
    fetchPage: async (after) => {
      const page = await engine.searchAgentInstanceHistoryPage(run.agent_instance_key, {
        filter: { commitStatus: { $in: statuses } },
        page: after === undefined ? { limit: limits.pageSize } : { limit: limits.pageSize, after },
      });
      const cut = first ? skipThrough : null;
      first = false;
      fetched = true;
      if (page.items.length > 0) lastPageStart = after;
      const items = cut === null ? page.items : page.items.filter((r) => compareHistoryKeys(r.historyItemKey, cut) > 0);
      lastPageKeys = items.map((r) => r.historyItemKey);
      lastPageSkippedThrough = cut;
      return items.length !== page.items.length ? { ...page, items } : page;
    },
    key: (r) => r.historyItemKey,
    budget,
    ...(startAfter === undefined ? {} : { startAfter }),
    onDuplicate: "replace",
    captureErrors: true,
  });
  if (read.stop === "complete") return { records: read.items, complete: true, resumeAfter: lastPageStart ?? null, resumeKey: null };
  // Progress within the page the read stopped on: the leading run of its items that were kept.
  const resumeAfter = read.resumeAfter ?? null;
  let through: string | null = null;
  if (!fetched) {
    through = skipThrough; // no page was fetched (e.g. a sibling run drained the shared budget): keep progress
  } else if (read.stop === "budget" && (resumeAfter ?? undefined) === lastPageStart) {
    const kept = new Set(read.items.map((r) => r.historyItemKey));
    let consumed = 0;
    while (consumed < lastPageKeys.length && kept.has(lastPageKeys[consumed] ?? "")) consumed += 1;
    through = consumed > 0 ? (lastPageKeys[consumed - 1] ?? null) : lastPageSkippedThrough;
  } else if (read.stop === "error" && (resumeAfter ?? undefined) === startAfter) {
    through = skipThrough; // nothing new consumed on the resume page
  }
  return { records: read.items, complete: false, resumeAfter, resumeKey: through, error: read.error };
}

/** Re-read items still PENDING by key so a PENDING → COMMITTED/DISCARDED transition is reconciled. */
/** The scan ROTATES: each pass re-reads the next `pageSize` pending keys after `pending_after`,
 *  wrapping to the first key once the tail is reached, so every pending item is eventually re-read. */
async function readPendingKeys(engine: ComputeEngine, db: SqliteDb, run: RunRow, budget: ReadBudget, limits: ComputeLimits): Promise<RunRead> {
  const select = (after: string | null) =>
    db
      .all<{ k: string }>(
        `SELECT history_item_key AS k FROM compute_command_usage WHERE agent_instance_key = ? AND commit_status = 'PENDING'
           AND (? IS NULL OR history_item_key > ?) ORDER BY history_item_key LIMIT ?`,
        [run.agent_instance_key, after, after, limits.pageSize],
      )
      .map((r) => r.k);
  let keys = select(run.pending_after);
  if (keys.length === 0 && run.pending_after !== null) keys = select(null);
  // A full batch continues from its last key next pass; a short one wraps to the start.
  const pendingAfter = keys.length >= limits.pageSize ? (keys[keys.length - 1] ?? null) : null;
  if (keys.length === 0) return { records: [], complete: true, resumeAfter: null, resumeKey: null, pendingAfter: null };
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
  const complete = read.stop === "complete";
  // An incomplete re-read advances through the leading run of batch keys it DID read (never past an
  // unread one), so a budget-stopped batch still makes progress instead of re-reading one prefix.
  let partialAfter = run.pending_after;
  if (!complete) {
    const got = new Set(read.items.map((r) => r.historyItemKey));
    let n = 0;
    while (n < keys.length && got.has(keys[n] ?? "")) n += 1;
    if (n > 0) partialAfter = keys[n - 1] ?? partialAfter;
  }
  return { records: read.items, complete, resumeAfter: null, resumeKey: null, pendingAfter: complete ? pendingAfter : partialAfter, error: read.error };
}

/** Canonical millisecond ISO-8601 UTC form of a record timestamp, so text range comparisons on
 *  `produced_at` order correctly (`…:09Z` would sort after `…:09.374Z`). Unparseable stays verbatim. */
export function canonicalProducedAt(v: string | null | undefined): string | null {
  if (v === null || v === undefined || v.trim() === "") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? v : new Date(t).toISOString();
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
    const callAct = activationKey(r);
    // An unscoped call can't be attributed to one attempt: never store it for correlation.
    if (callAct === "") continue;
    for (const c of r.toolCalls) {
      if (c.toolName.toLowerCase() !== "bash") continue;
      const cls = classifyCommand(c.arguments.command);
      db.run(
        `INSERT INTO compute_tool_calls (agent_instance_key, history_item_key, activation_key, tool_call_id, command_family, command_kind, command_scope)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (agent_instance_key, history_item_key, tool_call_id) DO NOTHING`,
        [r.agentInstanceKey, r.historyItemKey, callAct, c.toolCallId, cls.family, cls.kind, cls.scope],
      );
    }
  }
  // A result read before its call (earlier pass) picks up the classification now — AFTER every call
  // is stored, and from the SAME latest-call-at-or-before-the-result lookup as below, so a later call
  // reusing the id can never reclassify an earlier result.
  const latestCall = (col: string) => `(SELECT c.${col} FROM compute_tool_calls c
       WHERE c.agent_instance_key = u.agent_instance_key AND c.activation_key = u.activation_key AND c.tool_call_id = u.tool_call_id
         AND (length(c.history_item_key) < length(u.history_item_key)
              OR (length(c.history_item_key) = length(u.history_item_key) AND c.history_item_key <= u.history_item_key))
       ORDER BY length(c.history_item_key) DESC, c.history_item_key DESC LIMIT 1)`;
  for (const agent of new Set(records.filter((r) => r.role !== "TOOL_RESULT").map((r) => r.agentInstanceKey))) {
    db.run(
      `UPDATE compute_command_usage AS u SET command_family = ${latestCall("command_family")}, command_kind = ${latestCall("command_kind")},
         command_scope = ${latestCall("command_scope")}, updated_at = ?
       WHERE u.agent_instance_key = ? AND u.command_family = 'unknown' AND u.command_kind = 'unknown'
         AND u.activation_key IS NOT NULL AND u.tool_call_id IS NOT NULL AND ${latestCall("command_family")} IS NOT NULL`,
      [nowIso, agent],
    );
  }
  for (const r of records) {
    const parse = parseBashToolResources(r);
    if (parse.status === "not_applicable") continue;
    const act = activationKey(r);
    const callId = r.toolCalls.find((c) => c.toolName.toLowerCase() === "bash")?.toolCallId ?? null;
    // Correlate within the activation: the latest call with this id at or before the result. With no
    // activation scope the classification stays unknown (a reused id could belong to another attempt).
    const call =
      callId === null || act === ""
        ? undefined
        : db.all<{ f: string; k: string; s: string }>(
            `SELECT command_family AS f, command_kind AS k, command_scope AS s FROM compute_tool_calls
             WHERE agent_instance_key = ? AND activation_key = ? AND tool_call_id = ?
               AND (length(history_item_key) < length(?) OR (length(history_item_key) = length(?) AND history_item_key <= ?))
             ORDER BY length(history_item_key) DESC, history_item_key DESC LIMIT 1`,
            [r.agentInstanceKey, act, callId, r.historyItemKey, r.historyItemKey, r.historyItemKey],
          )[0];
    const m = parse.status === "measured" ? parse.measurement : null;
    const sample = m !== null && (m.memory.state === "sampled" || m.memory.state === "partial") ? m.memory.sample : null;
    db.run(
      `INSERT INTO compute_command_usage (agent_instance_key, history_item_key, activation_key, tool_call_id, job_key, element_instance_key,
         process_instance_key, root_process_instance_key, process_definition_id, element_id, produced_at, commit_status,
         command_family, command_kind, command_scope, measurement_state, wall_us, user_us, system_us, cpu_us, max_rss_bytes,
         memory_state, rss_mib_ms, memory_covered_ms, memory_sample_count, memory_interval_ms, collected_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (agent_instance_key, history_item_key) DO UPDATE SET
         commit_status = excluded.commit_status,
         measurement_state = excluded.measurement_state,
         wall_us = excluded.wall_us, user_us = excluded.user_us, system_us = excluded.system_us,
         cpu_us = excluded.cpu_us, max_rss_bytes = excluded.max_rss_bytes,
         memory_state = excluded.memory_state, rss_mib_ms = excluded.rss_mib_ms, memory_covered_ms = excluded.memory_covered_ms,
         memory_sample_count = excluded.memory_sample_count, memory_interval_ms = excluded.memory_interval_ms,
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
        canonicalProducedAt(r.producedAt),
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
        m?.memory.state ?? null,
        sample?.rssMiBMs ?? null,
        sample?.coveredMs ?? null,
        sample?.sampleCount ?? null,
        sample?.intervalMs ?? null,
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

  // ── Run retention (issue #1605), BEFORE this pass attempts any run: an attempt rewrites updated_at,
  // so pruning afterwards would keep a run with no last_updated_date alive forever. Runs age out by
  // engine activity (else their immutable first-seen time — updated_at is rewritten by every attempt,
  // so it would never age out) whether or not they ever finalized — engine history is
  // long expired by then, so a never-finalized run can make no further progress.
  const runCutoff = new Date(now.getTime() - COMPUTE_DETAIL_RETENTION_DAYS * 86_400_000).toISOString();
  const staleRuns = "SELECT agent_instance_key FROM compute_collect_runs WHERE COALESCE(last_updated_date, first_seen_at, updated_at) < ?";
  inTransaction(db, () => {
    db.run(`DELETE FROM compute_tool_calls WHERE agent_instance_key IN (${staleRuns})`, [runCutoff]);
    db.run(`DELETE FROM compute_collect_runs WHERE agent_instance_key IN (${staleRuns})`, [runCutoff]);
  });

  const fail = (stage: ComputeStage, err: unknown): string => {
    const code = errCode(stage, err);
    result.errors += 1;
    result.partial = true;
    result.lastError ??= code;
    return code;
  };

  // ── Discover ──
  // The FORWARD window (watermark, now] and the late-visible OVERLAP (watermark − overlap, watermark]
  // are listed with SEPARATE budgets: re-listed overlap rows can never consume the forward budget.
  // A forward window the budget truncated is PERSISTED with its listing cursor and resumed next pass
  // with the same bounds; the watermark advances to the window end only once the window is fully
  // listed, so an equal-timestamp tie larger than the budget is finished, never skipped.
  const state = readState(db);
  const prior = state?.watermark ?? null;
  let watermark = prior;
  let disc: { start: string; end: string; after: string | null } | null =
    state?.discovery_start != null && state.discovery_end != null && state.discovery_after != null
      ? { start: state.discovery_start, end: state.discovery_end, after: state.discovery_after }
      : null;
  let ovl: { start: string; end: string; after: string | null } | null =
    state?.overlap_start != null && state.overlap_end != null && state.overlap_after != null
      ? { start: state.overlap_start, end: state.overlap_end, after: state.overlap_after === "" ? null : state.overlap_after }
      : null;
  try {
    const window = disc ?? { start: prior ?? new Date(now.getTime() - COMPUTE_FIRST_LOOKBACK_MS).toISOString(), end: nowIso, after: null };
    const listed = await listWindowAgentInstances(
      engine,
      { readStart: window.start, windowEnd: window.end },
      { maxPages: limits.discoveryPages, maxBytes: limits.discoveryBytes, ...(window.after === null ? {} : { startAfter: window.after }) },
    );
    // A truncated overlap window is PERSISTED with its cursor and finished on later passes (independent
    // of forward discovery), so a late instance beyond the overlap budget is reached before it ages out.
    const ovWindow = ovl ?? (prior === null ? null : { start: new Date(Date.parse(prior) - COMPUTE_DISCOVERY_OVERLAP_MS).toISOString(), end: prior, after: null });
    const overlap =
      ovWindow === null
        ? null
        : await listWindowAgentInstances(
            engine,
            { readStart: ovWindow.start, windowEnd: ovWindow.end },
            { maxPages: limits.overlapPages, maxBytes: limits.discoveryBytes, ...(ovWindow.after === null ? {} : { startAfter: ovWindow.after }) },
          );
    const runs = [...(overlap?.runs ?? []), ...listed.runs];
    result.discovered = new Set(runs.map((r) => r.agentInstanceKey)).size;
    inTransaction(db, () => upsertDiscovered(db, runs, nowIso));
    // The overlap cursor moves ONLY after its rows committed (a rolled-back upsert re-lists them).
    // A finished overlap that ended BEFORE the pre-pass watermark chains a gap window (its end, prior]
    // so coverage is contiguous: the next overlap never jumps past an instance that became visible
    // while the old overlap was still being listed.
    if (ovWindow !== null && overlap !== null) {
      if (overlap.truncated) {
        if (overlap.resumeAfter !== null) ovl = { start: ovWindow.start, end: ovWindow.end, after: overlap.resumeAfter };
      } else if (prior !== null && Date.parse(ovWindow.end) < Date.parse(prior)) {
        ovl = { start: ovWindow.end, end: prior, after: null };
      } else {
        ovl = null;
      }
    }
    if (listed.truncated) {
      // No cursor means nothing was consumed: retry the same window (never advance past it).
      if (listed.resumeAfter !== null) disc = { start: window.start, end: window.end, after: listed.resumeAfter };
    } else {
      disc = null;
      if (watermark === null || Date.parse(window.end) > Date.parse(watermark)) watermark = window.end;
    }
    if (listed.truncated || overlap?.truncated) {
      result.partial = true;
      result.budgetExhausted = true;
      if (listed.tieStall) deps.log?.warn("compute collect: discovery paused inside an equal-timestamp tie; resuming next pass", { pages: listed.pages });
    }
  } catch (err) {
    result.discoveryError = fail("discovery", err);
  }

  // ── Read ──
  const budget = readBudget({ bytes: limits.historyBytes, pages: limits.historyPages });
  const eligible = workList(db, limits.runsPerPass + 1);
  const runs = eligible.slice(0, limits.runsPerPass);
  if (eligible.length > runs.length) {
    // The run cap deferred eligible work: this is NOT a complete pass.
    result.partial = true;
    result.budgetExhausted = true;
  }
  await mapBounded(runs, limits.concurrency, async (run) => {
    const terminal = run.instance_status !== null && TERMINAL_STATUSES.has(run.instance_status);
    // Final reconciliation: a terminal run is read whole once (from the start) — either because it was
    // never read, or because its incremental reads already caught up with its final state. Once begun,
    // the final phase is PERSISTED, so a scan spanning several passes resumes and still finalises.
    const resuming = run.final_phase === 1;
    const finalRead = terminal && (resuming || run.resume_after === null || (run.partial === 0 && run.read_through === run.last_updated_date));
    const fromStart = finalRead && !resuming;
    // The tail and the PENDING re-read share one budget. A tail that fills it every pass would starve
    // PENDING reconciliation forever (and vice versa), so a pass that starved the PENDING phase makes
    // the next pass read it FIRST: the phases alternate, and each gets the full budget at least every
    // other pass. The tail resumes by key, so reading it second never loses progress.
    const pendingFirst = run.pending_first === 1;
    const incRead = () =>
      readIncremental(engine, run, budget, limits, fromStart ? undefined : (run.resume_after ?? undefined), fromStart ? null : run.resume_key);
    let inc: RunRead;
    let pend: RunRead;
    if (pendingFirst) {
      pend = await readPendingKeys(engine, db, run, budget, limits);
      inc = await incRead();
    } else {
      inc = await incRead();
      pend = inc.complete
        ? await readPendingKeys(engine, db, run, budget, limits)
        : { records: [], complete: false, resumeAfter: null, resumeKey: null, pendingAfter: run.pending_after };
    }
    const nextPendingFirst = !pendingFirst && !pend.complete ? 1 : 0;
    const records = [...inc.records, ...pend.records];
    const complete = inc.complete && pend.complete;
    const readError = inc.error ?? pend.error;
    const readCode = readError === undefined ? null : fail("history_read", readError);
    if (!complete) result.partial = true;
    try {
      inTransaction(db, () => {
        result.itemsWritten += writeRunRecords(db, run, records, nowIso);
        const pendingLeft = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM compute_command_usage WHERE agent_instance_key = ? AND commit_status = 'PENDING'", [
          run.agent_instance_key,
        ])[0]?.n;
        const finalize = complete && finalRead && (pendingLeft ?? 0) === 0;
        db.run(
          `UPDATE compute_collect_runs SET resume_after = ?, resume_key = ?, pending_after = ?, pending_first = ?, read_through = CASE WHEN ? THEN ? ELSE read_through END,
             partial = ?, finalized = ?, final_phase = ?, last_error = ?, last_attempt_at = ?, updated_at = ? WHERE agent_instance_key = ?`,
          [
            inc.resumeAfter,
            inc.resumeKey,
            pend.pendingAfter ?? null,
            nextPendingFirst,
            complete ? 1 : 0,
            run.last_updated_date,
            complete ? 0 : 1,
            finalize ? 1 : 0,
            finalRead && !complete ? 1 : 0,
            readCode,
            nowIso,
            nowIso,
            run.agent_instance_key,
          ],
        );
        if (finalize) result.finalized += 1;
      });
      result.runsRead += 1;
    } catch (err) {
      // Rolled back: cursor untouched, so the next pass re-reads the same items (upserts, no double
      // charge). The pass is PARTIAL and the failure is recorded (sanitised) on the run and the state.
      const code = fail("write", err);
      deps.log?.warn("compute collect: write failed; run will be re-read", { error: code });
      try {
        db.run("UPDATE compute_collect_runs SET partial = 1, last_error = ?, last_attempt_at = ?, updated_at = ? WHERE agent_instance_key = ?", [
          code,
          nowIso,
          nowIso,
          run.agent_instance_key,
        ]);
      } catch {
        // Best effort: the singleton state still records the failure below.
      }
    }
  });
  if (budget.exhausted) {
    result.budgetExhausted = true;
    result.partial = true;
  }

  // ── Retention + state ──
  const cutoff = new Date(now.getTime() - COMPUTE_DETAIL_RETENTION_DAYS * 86_400_000).toISOString();
  const pending = db.all<{ n: number }>("SELECT COUNT(*) AS n FROM compute_collect_runs WHERE finalized = 0")[0]?.n ?? 0;
  inTransaction(db, () => {
    // Age every row by its best timestamp: produced_at, else the row's own write time (issue #1605 —
    // a NULL produced_at must not exempt a row from retention). Two deletes, not one COALESCE, so the
    // dated delete keeps using the ix_compute_command_usage_produced range index.
    db.run("DELETE FROM compute_command_usage WHERE produced_at < ?", [cutoff]);
    db.run("DELETE FROM compute_command_usage WHERE produced_at IS NULL AND updated_at < ?", [cutoff]);
    const lag = watermark === null ? null : Math.max(0, now.getTime() - Date.parse(watermark));
    db.run(
      `INSERT INTO compute_collect_state (id, watermark, last_pass_at, last_complete_at, lag_ms, partial, budget_exhausted, last_error, runs_pending,
         discovery_start, discovery_end, discovery_after, overlap_start, overlap_end, overlap_after)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET watermark = excluded.watermark, last_pass_at = excluded.last_pass_at,
         last_complete_at = COALESCE(excluded.last_complete_at, compute_collect_state.last_complete_at),
         lag_ms = excluded.lag_ms, partial = excluded.partial, budget_exhausted = excluded.budget_exhausted,
         last_error = excluded.last_error, runs_pending = excluded.runs_pending,
         discovery_start = excluded.discovery_start, discovery_end = excluded.discovery_end, discovery_after = excluded.discovery_after,
         overlap_start = excluded.overlap_start, overlap_end = excluded.overlap_end, overlap_after = excluded.overlap_after`,
      [
        watermark,
        nowIso,
        result.partial ? null : nowIso,
        lag,
        result.partial ? 1 : 0,
        result.budgetExhausted ? 1 : 0,
        result.lastError ?? null,
        pending,
        disc?.start ?? null,
        disc?.end ?? null,
        disc?.after ?? null,
        ovl?.start ?? null,
        ovl?.end ?? null,
        ovl === null ? null : (ovl.after ?? ""),
      ],
    );
  });
  return result;
}
