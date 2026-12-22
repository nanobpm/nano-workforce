// Compute executions drill-down (issue #1560, part of #1551): the expensive foreground Bash commands
// behind a compute aggregate, one row per projection row, so an operator can trace a large figure in
// Velocity (or `d8ctl … compute summary|breakdown`) to the command and on to its Agent History item.
//
// - Reads the SAME canonical rows as the summary/breakdown (`computeRows` + `applyFilters`,
//   app/computeUsage.ts): a filtered execution list always adds up to the filtered aggregate.
// - Identifiers, classification and counters only — never the raw command, its output or environment.
//   The transcript itself is not duplicated: each row carries the Agent History identity
//   (agentInstanceKey + historyItemKey) and a link to the Cockpit focused on its process, which reads
//   the history through its own shared-secret-guarded door.
// - Ordering is by CPU, wall time or max RSS, descending, with missing measurements LAST (unknown is
//   not zero) and a total tie-break on the projection primary key, so pages are stable.
// - Pagination is keyset-based (an opaque cursor over the last row's sort key + primary key) and
//   bounded (`limit` ≤ {@link MAX_EXECUTIONS_LIMIT}): a row produced between two page reads never
//   shifts or duplicates rows across pages.
// - History the engine no longer retains is flagged `history: "expired"` with no link, from the stored
//   timestamp alone — no engine call per request.

import type { SqliteDb } from "@nanobpm/urban";
import type { ComputeExecution, ComputeExecutionsPage } from "../nano-generated/api-io.d.ts";
import { COMPUTE_FIRST_LOOKBACK_MS } from "./computeCollect.ts";
import { applyFilters, COMMIT_STATUSES, COMPUTE_DIMENSIONS, type ComputeFilters, type ComputeRange, type ComputeRow, computeCollection, computeRows, UNKNOWN, windowOf } from "./computeUsage.ts";

export type { ComputeExecution, ComputeExecutionsPage };

import { REPO_SOURCES } from "./computeRepo.ts";

export const EXECUTION_SORTS = ["cpu", "wall", "rss"] as const;
export type ExecutionSort = (typeof EXECUTION_SORTS)[number];
export const DEFAULT_EXECUTIONS_LIMIT = 50;
export const MAX_EXECUTIONS_LIMIT = 200;
/** Engine Agent History retention: an item older than this is assumed gone (docs/compute-usage.md). */
export const HISTORY_RETENTION_MS = COMPUTE_FIRST_LOOKBACK_MS;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseExecutionSort(raw: string | null | undefined): ExecutionSort | null {
  const v = (raw ?? "cpu").trim();
  return EXECUTION_SORTS.find((s) => s === v) ?? null;
}

export function parseExecutionsLimit(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return DEFAULT_EXECUTIONS_LIMIT;
  if (!/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n >= 1 && n <= MAX_EXECUTIONS_LIMIT ? n : null;
}

/** Validates the filter values whose domain is closed (status, repoSource, measurementState); open
 *  dimensions (repo, agent, …) accept any non-blank value. Unknown query keys are ignored. */
export function parseExecutionFilters(query: Record<string, string | undefined | null>): ParseResult<ComputeFilters> {
  const f: ComputeFilters = {};
  for (const d of COMPUTE_DIMENSIONS) {
    const raw = query[d];
    if (raw === undefined || raw === null) continue;
    const v = raw.trim();
    if (!v) return { ok: false, error: `${d} must not be blank` };
    if (v.length > 200) return { ok: false, error: `${d} is too long` };
    if (d === "status" && v !== UNKNOWN && !COMMIT_STATUSES.some((s) => s === v)) return { ok: false, error: `status must be one of ${[...COMMIT_STATUSES, UNKNOWN].join(", ")}` };
    if (d === "repoSource" && !REPO_SOURCES.some((s) => s === v)) return { ok: false, error: `repoSource must be one of ${REPO_SOURCES.join(", ")}` };
    f[d] = v;
  }
  return { ok: true, value: f };
}

function sortValue(r: ComputeRow, sort: ExecutionSort): number | null {
  if (r.measurementState !== "measured") return null;
  if (sort === "cpu") return r.cpuUs;
  if (sort === "wall") return r.wallUs;
  return r.maxRssBytes;
}

interface CursorKey {
  v: number | null;
  a: string;
  h: string;
}

/** A page cursor: the last row's sort key plus the time window page 1 was read over, so every later
 *  page reads the SAME window (a clock-relative window would drop rows aging out between pages). */
export interface ExecutionsCursor extends CursorKey {
  /** The sort the cursor's `v` was ranked by; a cursor is only valid for that sort. */
  sort: ExecutionSort;
  fromMs: number;
  toMs: number;
}

/** Total order: value desc with nulls last, then (agentInstanceKey, historyItemKey) asc. */
function compareKeys(x: CursorKey, y: CursorKey): number {
  if (x.v !== y.v) {
    if (x.v === null) return 1;
    if (y.v === null) return -1;
    return y.v - x.v;
  }
  return x.a < y.a ? -1 : x.a > y.a ? 1 : x.h < y.h ? -1 : x.h > y.h ? 1 : 0;
}

export function encodeCursor(k: ExecutionsCursor): string {
  return Buffer.from(JSON.stringify([k.v, k.a, k.h, k.sort, k.fromMs, k.toMs]), "utf8").toString("base64url");
}

/** ±8.64e15 ms is the JavaScript Date range; a timestamp outside it throws at toISOString(). */
const MAX_DATE_MS = 8.64e15;
const isDateMs = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && Math.abs(n) <= MAX_DATE_MS;

/** Absent (null/undefined) is page 1; anything else — including a blank string — must decode. */
export function decodeCursor(raw: string | null | undefined): ParseResult<ExecutionsCursor | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw.trim(), "base64url").toString("utf8"));
    if (Array.isArray(parsed) && parsed.length === 6) {
      const [v, a, h, sort, fromMs, toMs] = parsed;
      const s = EXECUTION_SORTS.find((x) => x === sort);
      if ((v === null || (typeof v === "number" && Number.isFinite(v))) && typeof a === "string" && typeof h === "string" && s !== undefined && isDateMs(fromMs) && isDateMs(toMs) && fromMs < toMs) return { ok: true, value: { v, a, h, sort: s, fromMs, toMs } };
    }
  } catch {
    // fall through
  }
  return { ok: false, error: "cursor is invalid" };
}

/** The Cockpit focus route for a row (the route app/friction.ts `cockpitUrlFor` links to), naming the
 *  row's agent run (`…/agent/<agentInstanceKey>`, parseHostCockpitTarget) so the Cockpit opens THAT
 *  run's history, not the newest one under the process. */
export function transcriptPathFor(processInstanceKey: string | null, agentInstanceKey?: string | null): string | null {
  if (!processInstanceKey) return null;
  const base = `/app/pages/cockpit#/cockpit/${encodeURIComponent(processInstanceKey)}`;
  return agentInstanceKey ? `${base}/agent/${encodeURIComponent(agentInstanceKey)}` : base;
}

function toExecution(r: ComputeRow, nowMs: number): ComputeExecution {
  const measured = r.measurementState === "measured";
  const producedMs = Date.parse(r.producedAt);
  const expired = !Number.isFinite(producedMs) || nowMs - producedMs > HISTORY_RETENTION_MS;
  const focus = r.rootKey ?? r.processKey;
  return {
    producedAt: r.producedAt,
    command: r.command,
    kind: r.kind,
    scope: r.scope,
    repo: r.repo,
    repoSource: r.repoSource,
    model: r.model,
    agent: r.agent,
    worker: r.worker,
    stage: r.stage,
    status: r.status,
    measurementState: r.measurementState,
    cpuSeconds: measured && r.cpuUs !== null ? r.cpuUs / 1e6 : null,
    wallSeconds: measured && r.wallUs !== null ? r.wallUs / 1e6 : null,
    maxRssBytes: measured ? r.maxRssBytes : null,
    agentInstanceKey: r.agentInstanceKey,
    historyItemKey: r.historyItemKey,
    processInstanceKey: r.processKey,
    rootProcessInstanceKey: r.rootKey,
    processDefinitionId: r.processDefinitionId,
    jobKey: r.jobKey,
    elementInstanceKey: r.elementInstanceKey,
    history: expired ? "expired" : "available",
    transcriptPath: expired ? null : transcriptPathFor(focus, r.agentInstanceKey),
  };
}

export function listComputeExecutions(
  db: SqliteDb,
  opts: { since: ComputeRange; nowMs: number; filters?: ComputeFilters; sort?: ExecutionSort; limit?: number; cursor?: ExecutionsCursor | null },
): ComputeExecutionsPage {
  const sort = opts.sort ?? "cpu";
  const limit = Math.min(Math.max(1, opts.limit ?? DEFAULT_EXECUTIONS_LIMIT), MAX_EXECUTIONS_LIMIT);
  const cursor = opts.cursor ?? null;
  // A cursor's `v` is a value of ITS sort's metric; comparing it against another metric skips/repeats rows.
  if (cursor && cursor.sort !== sort) throw new Error(`cursor was minted for sort=${cursor.sort}, not sort=${sort}`);
  // Later pages reuse page 1's window (carried in the cursor), never a window re-derived from the clock.
  const { fromMs, toMs } = cursor ? { fromMs: cursor.fromMs, toMs: cursor.toMs } : windowOf(opts.since, opts.nowMs);
  const from = new Date(fromMs).toISOString();
  const to = new Date(toMs).toISOString();
  const filters = opts.filters ?? {};
  const keyed = applyFilters(computeRows(db, from, to), filters)
    .map((r) => ({ r, k: { v: sortValue(r, sort), a: r.agentInstanceKey, h: r.historyItemKey } }))
    .sort((x, y) => compareKeys(x.k, y.k));
  const start = cursor === null ? 0 : keyed.findIndex((e) => compareKeys(e.k, cursor) > 0);
  const page = start < 0 ? [] : keyed.slice(start, start + limit);
  const last = page[page.length - 1];
  const more = start >= 0 && start + limit < keyed.length;
  return {
    since: opts.since,
    from,
    to,
    filters,
    sort,
    items: page.map((e) => toExecution(e.r, opts.nowMs)),
    page: { totalItems: keyed.length, limit, nextCursor: more && last ? encodeCursor({ ...last.k, sort, fromMs, toMs }) : null },
    collection: computeCollection(db, opts.nowMs),
  };
}
