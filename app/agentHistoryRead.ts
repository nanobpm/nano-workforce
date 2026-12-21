// Bounded Agent History reads (issue #1553) — the ONE canonical paged-read primitive shared by the
// friction sweep (app/friction.ts) and future compute consumers. It owns cursor pagination, stable-key
// de-duplication, page/byte budgets, bounded concurrency and partial reads with safe resume points.
// Consumer-specific filtering, opt-in configuration and watermarks stay with the consumer.

import type { AgentHistoryRecord, EngineClient } from "@nanobpm/urban";

/** Every engine commit status an explicit history read covers (issue #1095). The engine defaults a
 *  history search without a `commitStatus` to COMMITTED only, hiding PENDING and DISCARDED records. */
export const AGENT_HISTORY_COMMIT_STATUSES = ["PENDING", "DISCARDED", "COMMITTED"] as const;
export type AgentHistoryCommitStatus = (typeof AGENT_HISTORY_COMMIT_STATUSES)[number];
/** Default page size for a paged read. */
export const AGENT_HISTORY_PAGE_SIZE = 100;
/** Safety ceiling on pages for one read when the budget sets none. */
export const AGENT_HISTORY_MAX_PAGES = 5000;

/** A mutable read budget; share one across several reads to bound them together. */
export interface ReadBudget {
  remainingBytes: number;
  /** Pages still allowed (Infinity when unbounded). */
  remainingPages: number;
  /** Set once the budget stopped a read early. */
  exhausted: boolean;
}

export function readBudget(limits: { bytes: number; pages?: number }): ReadBudget {
  return { remainingBytes: limits.bytes, remainingPages: limits.pages ?? Number.POSITIVE_INFINITY, exhausted: false };
}

/** One page as returned by a paged search. */
export interface ReadPage<T> {
  items: readonly T[];
  page: { endCursor?: string | null };
  /** Transport-measured size of every HTTP response behind this page (wire bytes, SDK retries
   *  included — urban `SearchPage.responseBytes`, nano-ide#749). Absent when unmeasured. */
  responseBytes?: number;
}

/** Why a paged read stopped. */
export type ReadStop = "complete" | "budget" | "error";

export interface PagedRead<T> {
  /** Items read, de-duplicated by key, in first-seen order. */
  items: T[];
  /** `complete` = cursor exhausted; `budget` / `error` = a PARTIAL read. */
  stop: ReadStop;
  /** Cursor to resume from (`undefined` = from the start). Always safe: it points at the start of the
   *  first page not fully consumed, so a resumed read may re-see items but never skips one (stable-key
   *  de-duplication absorbs the overlap). Null once the read is complete. */
  resumeAfter: string | undefined | null;
  pages: number;
  bytes: number;
  /** The failure behind `stop: "error"`. */
  error?: unknown;
}

export interface PagedReadOptions<T> {
  fetchPage: (after: string | undefined) => Promise<ReadPage<T>>;
  key: (item: T) => string;
  budget: ReadBudget;
  /** Resume from a prior partial read's `resumeAfter`. */
  startAfter?: string;
  /** Keys already held by the caller. With `keep-first` they are skipped and not charged. With
   *  `replace` a newer copy of a held key IS returned (so a resumed read never loses a
   *  PENDING → COMMITTED update): pass a Map of the held values to charge only the size delta,
   *  or a Set to charge the newer copy in full. */
  seen?: ReadonlySet<string> | ReadonlyMap<string, T>;
  /** On a repeated key: keep the first copy (default) or replace it with the newer one (e.g. a record
   *  that moved PENDING → COMMITTED between pages). `keep-first` duplicates are never charged; a `replace` in `item` charge mode
   *  charges the size delta (new − old), stopping with `budget` when the growth no longer fits. */
  onDuplicate?: "keep-first" | "replace";
  /** Capture a page-fetch failure as a partial read instead of throwing (default: throw). */
  captureErrors?: boolean;
  sizeOf?: (item: T) => number;
  /** `item` (default): charge each kept item's size, stopping mid-page when one no longer fits.
   *  `page`: charge every fetched page's full size (kept or not) — the engine read is the cost. */
  charge?: "item" | "page";
  /** Per-item filter: `skip` drops it; `stop` drops it and ends the read after this page
   *  (`complete`) — e.g. an item past a window when the server ignored the filter. */
  classify?: (item: T) => "keep" | "skip" | "stop";
}

function jsonBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), "utf8");
}

/** Follow a cursor until it is exhausted or repeats, or the budget runs out. Stops on cursor
 *  exhaustion/repetition ONLY — a short page is not proof the data ended (#1098 review). */
export async function readPaged<T>(opts: PagedReadOptions<T>): Promise<PagedRead<T>> {
  const { budget, key } = opts;
  const sizeOf = opts.sizeOf ?? jsonBytes;
  const byKey = new Map<string, T>();
  const seen: ReadonlySet<string> | ReadonlyMap<string, T> = opts.seen ?? new Set<string>();
  // Prior copies of held keys a `replace` may supersede (only known when the caller passed a Map).
  const priorOf = (k: string): T | undefined => (seen instanceof Map ? seen.get(k) : undefined);
  let after = opts.startAfter;
  // Every cursor visited so far: a repeat anywhere (A → B → A), not just a self-loop, ends the read.
  const visited = new Set<string>(after === undefined ? [] : [after]);
  let pages = 0;
  let bytes = 0;
  const done = (stop: ReadStop, resumeAfter: string | undefined | null, error?: unknown): PagedRead<T> => ({
    items: [...byKey.values()],
    stop,
    resumeAfter,
    pages,
    bytes,
    ...(error === undefined ? {} : { error }),
  });
  for (let i = 0; i < AGENT_HISTORY_MAX_PAGES; i++) {
    if (budget.remainingBytes <= 0 || budget.remainingPages <= 0) {
      budget.exhausted = true;
      return done("budget", after);
    }
    // Reserve the page BEFORE yielding so concurrent reads sharing this budget cannot all pass the
    // allowance check; a failed fetch releases its reservation.
    budget.remainingPages -= 1;
    let res: ReadPage<T>;
    try {
      res = await opts.fetchPage(after);
    } catch (err) {
      budget.remainingPages += 1;
      if (!opts.captureErrors) throw err;
      return done("error", after, err);
    }
    pages += 1;
    const pageMode = opts.charge === "page";
    if (pageMode) {
      // Charge the transport-measured bytes when the engine reports them (headers aside, this is the
      // real gateway traffic incl. retries/compression — #1536); else the whole JSON envelope.
      const measured = res.responseBytes;
      const size = typeof measured === "number" && Number.isFinite(measured) && measured >= 0 ? measured : jsonBytes(res);
      budget.remainingBytes -= size;
      bytes += size;
    }
    let stopAfterPage = false;
    for (const item of res.items) {
      const verdict = opts.classify?.(item) ?? "keep";
      if (verdict === "stop") stopAfterPage = true;
      if (verdict !== "keep") continue;
      const k = key(item);
      const held = seen.has(k);
      if (held || byKey.has(k)) {
        if (opts.onDuplicate !== "replace") continue;
        if (!pageMode) {
          const prev = byKey.has(k) ? byKey.get(k) : priorOf(k);
          const delta = sizeOf(item) - (prev === undefined ? 0 : sizeOf(prev));
          if (delta > budget.remainingBytes) {
            budget.remainingBytes = 0;
            budget.exhausted = true;
            return done("budget", after);
          }
          budget.remainingBytes -= delta;
          bytes += delta;
        }
        byKey.set(k, item);
        continue;
      }
      if (pageMode) {
        byKey.set(k, item);
        continue;
      }
      const size = sizeOf(item);
      if (size > budget.remainingBytes) {
        budget.remainingBytes = 0;
        budget.exhausted = true;
        // Resume at THIS page's start: the rest of it is unread.
        return done("budget", after);
      }
      budget.remainingBytes -= size;
      bytes += size;
      byKey.set(k, item);
    }
    const cursor = res.page.endCursor ?? undefined;
    if (stopAfterPage || !cursor || visited.has(cursor)) return done("complete", null);
    visited.add(cursor);
    after = cursor;
  }
  // The safety page ceiling is a budget stop: flag it so callers never treat a capped read as full.
  budget.exhausted = true;
  return done("budget", after);
}

/** Read one agent run's history across explicit commit statuses through the paged read-model query
 *  (`EngineClient.searchAgentInstanceHistoryPage`), de-duplicated by `historyItemKey`. */
export function readAgentHistory(
  engine: Pick<EngineClient, "searchAgentInstanceHistoryPage">,
  agentInstanceKey: string,
  opts: {
    budget: ReadBudget;
    statuses?: readonly AgentHistoryCommitStatus[];
    pageSize?: number;
    startAfter?: string;
    seen?: ReadonlySet<string> | ReadonlyMap<string, AgentHistoryRecord>;
    onDuplicate?: "keep-first" | "replace";
    captureErrors?: boolean;
  },
): Promise<PagedRead<AgentHistoryRecord>> {
  const statuses = [...(opts.statuses ?? AGENT_HISTORY_COMMIT_STATUSES)];
  const limit = opts.pageSize ?? AGENT_HISTORY_PAGE_SIZE;
  return readPaged({
    fetchPage: (after) =>
      engine.searchAgentInstanceHistoryPage(agentInstanceKey, {
        filter: { commitStatus: { $in: statuses } },
        page: after === undefined ? { limit } : { limit, after },
      }),
    key: (r) => r.historyItemKey,
    budget: opts.budget,
    ...(opts.startAfter === undefined ? {} : { startAfter: opts.startAfter }),
    ...(opts.seen === undefined ? {} : { seen: opts.seen }),
    ...(opts.onDuplicate === undefined ? {} : { onDuplicate: opts.onDuplicate }),
    ...(opts.captureErrors === undefined ? {} : { captureErrors: opts.captureErrors }),
  });
}

/** Map `items` through `fn` with at most `limit` in flight; results keep input order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  // One shared iterator across lanes: each value (including `undefined`) is claimed exactly once.
  const entries = items.entries();
  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (const [i, item] of entries) out[i] = await fn(item, i);
    }),
  );
  return out;
}
