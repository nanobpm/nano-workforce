// nano-workforce — the engine-native AgentInstance/AgentHistory READ path (issue #745 / #747,
// umbrella #746). The CONSUMER half of the durable-agent-transcript work.
//
// The write path is engine-native: the worker harness (jwulf/c8ctl-plugin-nano#194) mints
// Create/Update/Complete AgentInstance/AgentHistory records against the engine for every element that
// carries the `<zeebe:agentDefinition agentType="external"/>` marker (the PRODUCER half, landed in
// #748). This module is the READ counterpart: it projects the engine's durable AgentInstance +
// AgentHistory read model onto the wire shapes the Cockpit "historical" transcript + per-turn metrics
// view renders — keyed by AGENT-INSTANCE / PROCESS-INSTANCE / ELEMENT-INSTANCE keys, never the
// slash-bearing `job:<jobKey>` relay stream id (so the #744 gateway-proxy bug class is moot for
// settled history; live tail stays on the relay overlay).
//
// The engine reach is the SINGLE engine-read seam — `@nanobpm/urban`'s `EngineClient`
// (`searchAgentInstances` / `searchAgentInstanceHistory` / `getAgentInstance`, added in urban 0.93 /
// nanobpm/nano-ide#563). No second broker-REST client, no `orchestration-cluster-api-js` fork: option
// (a) from the escalation, and the testkit serves the same reads from the
// `@nanobpm/engine-wasm/readmodel` engine, so operations/agentHistoryEndpoints.test.ts reads back a
// completed external agent job through the real endpoints.
//
// Invariant fit (ADR 0056): this is an ADVISORY, READ-ONLY engine query. It observes the engine read
// model to render a visibility view; it NEVER activates/completes a job, publishes a message, or gates
// a BPMN sequence flow. It is deliberately expressed against a NARROW reader shape (not the whole
// `EngineClient`) so the callers that drive it stay structurally decoupled from the engine — the same
// discipline as `./element-instance.ts`.
//
// Pure and side-effect-free apart from the injected reader: unit-testable on Node with a fake reader.

import type {
  AgentHistoryFilter,
  AgentHistoryRecord,
  AgentHistorySearchQuery,
  AgentInstanceFilter,
  AgentInstanceSearchQuery,
  AgentInstanceSummary,
  SearchPage,
  SearchPageInfo,
} from "@nanobpm/urban";
import type {
  AgentHistory as WireAgentHistory,
  AgentHistoryRecord as WireAgentHistoryRecord,
  AgentInstance as WireAgentInstance,
  AgentInstanceList as WireAgentInstanceList,
} from "../../nano-generated/api-io.d.ts";
import { AGENT_HISTORY_COMMIT_STATUSES, AGENT_HISTORY_PAGE_SIZE, readBudget, readPaged } from "../agentHistoryRead.ts";
import { listEnvelope } from "../apiShape.ts";

/**
 * The narrow slice of the engine read model the historical-transcript consumer needs: the three
 * engine-native agent read methods. `@nanobpm/urban`'s `EngineClient` satisfies it structurally; a
 * test supplies a fake. Kept minimal (three methods, not the whole `EngineClient`) so a caller depends
 * on a capability, not the engine.
 */
export interface AgentHistoryReader {
  searchAgentInstancesPage(query?: AgentInstanceSearchQuery): Promise<SearchPage<AgentInstanceSummary>>;
  searchAgentInstanceHistoryPage(
    agentInstanceKey: string,
    query?: AgentHistorySearchQuery,
  ): Promise<SearchPage<AgentHistoryRecord>>;
  getAgentInstance(agentInstanceKey: string): Promise<AgentInstanceSummary | null>;
}

/**
 * The page bound {@link listAgentInstances} sends on every engine agent-instances search (issue #1368).
 * An unpaged search leaves the result size to the engine default and, on a large read model, made one
 * Cockpit tab's poll hold the engine read lock most of the time. The Cockpit renders the newest runs,
 * so it asks for at most this many, newest-created first.
 */
export const AGENT_INSTANCES_PAGE_LIMIT = 100;

/** The selectors {@link listAgentInstances} understands (all optional; an empty filter lists all). */
export interface AgentInstanceQuery {
  readonly processInstanceKey?: string;
  readonly rootProcessInstanceKey?: string;
  readonly status?: string;
  readonly elementId?: string;
  /** Element-instance keys: an agent run matches when it belongs to ANY of them. An empty list matches nothing. */
  readonly elementInstanceKeys?: readonly string[];
}

/** The most element-instance keys one agent-instances search names (newest first). */
export const AGENT_INSTANCES_MAX_ELEMENT_KEYS = 200;

/**
 * The element-instance keys of the jobs a worker instance ran, newest first, distinct and bounded: the
 * join from a worker (which the engine does not record) to its engine agent runs. A row whose engine
 * placement never resolved has no key and is left out, because it can't be tied to one run.
 */
export function workerElementInstanceKeys(
  store: { byInstance(instance: string): readonly { readonly elementInstanceKey?: string }[] } | undefined,
  instance: string,
): string[] {
  const keys = new Set<string>();
  for (const row of store?.byInstance(instance) ?? []) {
    if (present(row.elementInstanceKey)) keys.add(row.elementInstanceKey);
    if (keys.size >= AGENT_INSTANCES_MAX_ELEMENT_KEYS) break;
  }
  return [...keys];
}

/** The selectors {@link readAgentHistory} understands beyond the required `agentInstanceKey`. */
export interface AgentHistoryQuery {
  readonly role?: AgentHistoryRecord["role"];
  readonly loopIteration?: number;
  readonly elementInstanceKey?: string;
}

/** Drop an empty/blank string filter value (No Drift Surfaces — the presence rule the key selectors
 *  elsewhere in this seam use: an omitted/blank selector is not applied). */
function present(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

/** Project an engine {@link AgentInstanceSummary} onto the wire {@link WireAgentInstance}, dropping the
 *  optional fields the engine did not report (so the wire object is minimal and stable). */
export function toWireInstance(summary: AgentInstanceSummary): WireAgentInstance {
  const out: WireAgentInstance = {
    agentInstanceKey: summary.agentInstanceKey,
    status: summary.status,
    processInstanceKey: summary.processInstanceKey,
  };
  if (present(summary.elementId)) out.elementId = summary.elementId;
  if (summary.elementInstanceKeys !== undefined && summary.elementInstanceKeys.length > 0) {
    out.elementInstanceKeys = [...summary.elementInstanceKeys];
  }
  if (present(summary.rootProcessInstanceKey)) out.rootProcessInstanceKey = summary.rootProcessInstanceKey;
  if (present(summary.processDefinitionKey)) out.processDefinitionKey = summary.processDefinitionKey;
  if (present(summary.processDefinitionId)) out.processDefinitionId = summary.processDefinitionId;
  if (summary.metrics !== undefined) {
    out.metrics = {
      inputTokens: summary.metrics.inputTokens,
      outputTokens: summary.metrics.outputTokens,
      modelCalls: summary.metrics.modelCalls,
      toolCalls: summary.metrics.toolCalls,
    };
  }
  if (present(summary.creationDate)) out.creationDate = summary.creationDate;
  if (present(summary.lastUpdatedDate)) out.lastUpdatedDate = summary.lastUpdatedDate;
  if (present(summary.completionDate)) out.completionDate = summary.completionDate;
  return out;
}

/** Project one engine {@link AgentHistoryRecord} (turn) onto the wire {@link WireAgentHistoryRecord},
 *  preserving the Camunda `AgentHistoryRecordValue` conversation grammar (role, content blocks, tool
 *  calls, per-turn metrics) the transcript store already models — one shape, no drift. */
export function toWireRecord(record: AgentHistoryRecord): WireAgentHistoryRecord {
  const out: WireAgentHistoryRecord = {
    historyItemKey: record.historyItemKey,
    agentInstanceKey: record.agentInstanceKey,
    loopIteration: record.loopIteration,
    role: record.role,
    commitStatus: record.commitStatus,
    content: record.content.map((block) => {
      const b: WireAgentHistoryRecord["content"][number] = { contentType: block.contentType };
      if (block.text !== undefined) b.text = block.text;
      if (block.documentReference !== undefined) b.documentReference = block.documentReference;
      if (block.object !== undefined) b.object = block.object;
      return b;
    }),
    toolCalls: record.toolCalls.map((call) => {
      const c: WireAgentHistoryRecord["toolCalls"][number] = {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        arguments: { ...call.arguments },
      };
      if (present(call.elementId)) c.elementId = call.elementId;
      return c;
    }),
  };
  if (record.metrics !== undefined) {
    out.metrics = {
      inputTokens: record.metrics.inputTokens,
      outputTokens: record.metrics.outputTokens,
      reasoningTokenCount: record.metrics.reasoningTokenCount,
      cacheCreationTokenCount: record.metrics.cacheCreationTokenCount,
      cacheReadTokenCount: record.metrics.cacheReadTokenCount,
      durationMs: record.metrics.durationMs,
    };
  }
  if (present(record.elementInstanceKey)) out.elementInstanceKey = record.elementInstanceKey;
  if (present(record.jobKey)) out.jobKey = record.jobKey;
  if (present(record.producedAt)) out.producedAt = record.producedAt;
  return out;
}

/**
 * List the engine-native agent instances matching `query`, projected onto the wire list shape and
 * sorted newest-created-first (stable on `agentInstanceKey`). Only non-blank selectors are applied.
 * Read-as-absence: an engine with no AgentInstance channel (or no matching instance) yields an empty
 * list, never an error.
 */
export async function listAgentInstances(
  reader: AgentHistoryReader,
  query: AgentInstanceQuery = {},
): Promise<WireAgentInstanceList> {
  // Nothing to match: skip the engine read rather than send an empty `$in`.
  if (query.elementInstanceKeys?.length === 0) return { generatedAt: new Date().toISOString(), ...listEnvelope([]) };
  const filter: AgentInstanceFilter = {
    ...(present(query.processInstanceKey) ? { processInstanceKey: query.processInstanceKey } : {}),
    ...(present(query.rootProcessInstanceKey) ? { rootProcessInstanceKey: query.rootProcessInstanceKey } : {}),
    ...(present(query.status) ? { status: query.status } : {}),
    ...(present(query.elementId) ? { elementId: query.elementId } : {}),
    ...(query.elementInstanceKeys !== undefined ? { elementInstanceKeys: [{ $in: [...query.elementInstanceKeys] }] } : {}),
  };
  // Bounded + sorted server-side (#1368): never rely on the engine's default page size.
  const { items: summaries } = await reader.searchAgentInstancesPage({
    filter,
    sort: [{ field: "creationDate", order: "DESC" }],
    page: { limit: AGENT_INSTANCES_PAGE_LIMIT },
  });
  const instances = summaries.map(toWireInstance).sort((a, b) => {
    // Newest-created first; a missing creationDate sorts last (oldest), stable on the key.
    const byTime = (b.creationDate ?? "").localeCompare(a.creationDate ?? "");
    return byTime !== 0 ? byTime : a.agentInstanceKey.localeCompare(b.agentInstanceKey);
  });
  return { generatedAt: new Date().toISOString(), ...listEnvelope(instances) };
}

/** How long one engine agent-instance list is shared between callers (issue #1491). Every open
 *  Cockpit tab polls the list every ~2 s, and each unfiltered page is ~100 items x ~20 KB; serving
 *  every caller from one read per window bounds the gateway cost to one page per TTL, however many
 *  tabs are open. */
export const AGENT_INSTANCE_LIST_TTL_MS = 15_000;

/** A per-reader, single-flight, TTL-bounded read cache: concurrent and repeated reads of the same
 *  `key` on the same reader within `ttlMs` share ONE engine read. A failed read is not cached. */
function sharedReads<T>(ttlMs: number, clock: () => number): (reader: AgentHistoryReader, key: string, read: () => Promise<T>) => Promise<T> {
  // `at === null` marks a PENDING read: it is shared until it settles, however long it takes (a slow
  // engine or a queued concurrency slot must never spawn a duplicate read). The TTL starts on success;
  // a failure is evicted (#1499 review).
  const caches = new WeakMap<AgentHistoryReader, Map<string, { at: number | null; value: Promise<T> }>>();
  return (reader, key, read) => {
    let cache = caches.get(reader);
    if (cache === undefined) {
      cache = new Map();
      caches.set(reader, cache);
    }
    const now = clock();
    const hit = cache.get(key);
    if (hit && (hit.at === null || now - hit.at < ttlMs)) return hit.value;
    for (const [k, v] of cache) if (v.at !== null && now - v.at >= ttlMs) cache.delete(k);
    const value = read();
    const entry: { at: number | null; value: Promise<T> } = { at: null, value };
    cache.set(key, entry);
    const own = cache;
    value.then(
      () => {
        if (own.get(key) === entry) entry.at = clock();
      },
      () => {
        if (own.get(key) === entry) own.delete(key);
      },
    );
    return value;
  };
}

/** A shared, single-flight, TTL-bounded {@link listAgentInstances}: concurrent and repeated calls with
 *  the same reader and query within `ttlMs` share ONE engine read. A failed read is not cached. */
export function cachedAgentInstanceLister(
  ttlMs: number = AGENT_INSTANCE_LIST_TTL_MS,
  clock: () => number = Date.now,
): (reader: AgentHistoryReader, query?: AgentInstanceQuery) => Promise<WireAgentInstanceList> {
  const shared = sharedReads<WireAgentInstanceList>(ttlMs, clock);
  return (reader, query = {}) =>
    shared(reader, JSON.stringify([query.processInstanceKey, query.rootProcessInstanceKey, query.status, query.elementId, query.elementInstanceKeys]), () =>
      listAgentInstances(reader, query),
    );
}

/** How long one agent instance's history read is shared between callers (issue #1491). */
export const AGENT_HISTORY_READ_TTL_MS = 5_000;
/** At most this many distinct history reads hit the engine at once (issue #1491); the rest queue. */
export const AGENT_HISTORY_MAX_CONCURRENT_READS = 4;

/** A shared {@link readAgentHistory}: identical reads within `ttlMs` share ONE engine read, and at most
 *  `maxConcurrent` distinct reads are in flight against the engine at once, however many Cockpit tabs
 *  poll. */
export function cachedAgentHistoryReader(
  ttlMs: number = AGENT_HISTORY_READ_TTL_MS,
  maxConcurrent: number = AGENT_HISTORY_MAX_CONCURRENT_READS,
  clock: () => number = Date.now,
): (reader: AgentHistoryReader, agentInstanceKey: string, query?: AgentHistoryQuery) => Promise<WireAgentHistory> {
  const shared = sharedReads<WireAgentHistory>(ttlMs, clock);
  let active = 0;
  const waiting: (() => void)[] = [];
  const limited = async <T>(fn: () => Promise<T>): Promise<T> => {
    // A queued waiter inherits the releasing read's slot directly (`active` is unchanged across the
    // hand-off), so no read arriving in an intervening microtask can take it and exceed the cap.
    if (active >= maxConcurrent) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
  return (reader, agentInstanceKey, query = {}) =>
    shared(reader, JSON.stringify([agentInstanceKey, query.role, query.loopIteration, query.elementInstanceKey]), () =>
      limited(() => readAgentHistory(reader, agentInstanceKey, query)),
    );
}

/**
 * Read one agent instance's durable conversation history (turns + per-turn metrics) from the engine,
 * projected onto the wire shape and sorted in conversational order — by `loopIteration`, then by the
 * creation-ordered `historyItemKey` within an iteration. Enriched with the owning instance's summary
 * (its rolled-up metrics + lifecycle) when the engine still reports it. A blank key or an unknown
 * instance yields an empty history (read-as-absence), never an error.
 */
/**
 * The history total to report on the wire: the engine's `totalItems` when it exceeds what was
 * returned, and at least one more than returned when the engine flags further items
 * (`hasMoreTotalItems`) without an exact total. Never below the returned count.
 */
export function engineHistoryTotal(page: SearchPageInfo | undefined, returned: number): number {
  const total = page?.totalItems;
  let n = typeof total === "number" && Number.isFinite(total) ? Math.max(total, returned) : returned;
  if (page?.hasMoreTotalItems === true && n <= returned) n = returned + 1;
  return n;
}

/** Bounds on one Cockpit history read (#1560 review): pages followed and response bytes charged. A
 *  read that hits either stays visibly partial (`page.totalItems > items.length`). */
export const AGENT_HISTORY_VIEW_MAX_PAGES = 20;
export const AGENT_HISTORY_VIEW_MAX_BYTES = 32 * 1024 * 1024;

export async function readAgentHistory(
  reader: AgentHistoryReader,
  agentInstanceKey: string,
  query: AgentHistoryQuery = {},
): Promise<WireAgentHistory> {
  if (!present(agentInstanceKey)) {
    return { agentInstanceKey: "", generatedAt: new Date().toISOString(), ...listEnvelope([]) };
  }
  const filter: AgentHistoryFilter = {
    ...(query.role !== undefined ? { role: query.role } : {}),
    ...(query.loopIteration !== undefined ? { loopIteration: query.loopIteration } : {}),
    ...(present(query.elementInstanceKey) ? { elementInstanceKey: query.elementInstanceKey } : {}),
    // The engine defaults to COMMITTED-only history; a retained PENDING/DISCARDED run must stay traceable.
    commitStatus: { $in: [...AGENT_HISTORY_COMMIT_STATUSES] },
  };

  // allSettled, not all: a rejection must not return (and so release a concurrency slot) while the
  // sibling engine request is still outstanding (#1499 review).
  // Follow the history cursor (bounded) through the ONE canonical paged reader, so a drilled command
  // beyond the engine's first page stays reachable from its Cockpit link (#1560 review).
  let lastPage: SearchPageInfo | undefined;
  const paged = readPaged<AgentHistoryRecord>({
    fetchPage: async (after) => {
      const res = await reader.searchAgentInstanceHistoryPage(agentInstanceKey, {
        filter,
        page: after === undefined ? { limit: AGENT_HISTORY_PAGE_SIZE } : { limit: AGENT_HISTORY_PAGE_SIZE, after },
      });
      lastPage = res.page;
      return res;
    },
    key: (r) => r.historyItemKey,
    budget: readBudget({ bytes: AGENT_HISTORY_VIEW_MAX_BYTES, pages: AGENT_HISTORY_VIEW_MAX_PAGES }),
    charge: "page",
  });
  const [recordsResult, summaryResult] = await Promise.allSettled([paged, reader.getAgentInstance(agentInstanceKey)]);
  if (recordsResult.status === "rejected") throw recordsResult.reason;
  if (summaryResult.status === "rejected") throw summaryResult.reason;
  const rawRecords = recordsResult.value.items;
  const partial = recordsResult.value.stop !== "complete";
  const summary = summaryResult.value;
  const records = rawRecords.map(toWireRecord).sort((a, b) => {
    if (a.loopIteration !== b.loopIteration) return a.loopIteration - b.loopIteration;
    return a.historyItemKey.localeCompare(b.historyItemKey);
  });
  const out: WireAgentHistory = {
    agentInstanceKey,
    generatedAt: new Date().toISOString(),
    ...listEnvelope(records),
  };
  // The engine pages history; a truncated page must stay visible downstream (the cockpit's
  // "partial history" warning reads `page.totalItems > items.length`), so carry the engine's
  // total instead of the returned-item count (#1590 review).
  // The newest page's engine total (or its "more" flag) — a bounded stop stays visibly partial.
  const total = engineHistoryTotal(lastPage, records.length);
  out.page = { totalItems: partial && total <= records.length ? records.length + 1 : total };
  if (summary !== null) out.instance = toWireInstance(summary);
  return out;
}
