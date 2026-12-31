// Pure projection tests for the engine-native AgentInstance/AgentHistory READ path (issue #745/#747).
// Exercises app/agentic/agent-history.ts against a fake AgentHistoryReader — no engine, no I/O — so the
// engine→wire projection, keying, ordering, optional-field dropping, and read-as-absence are pinned on
// Node. The read-back against the read-model engine is in operations/agentHistoryEndpoints.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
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
import {
  AGENT_HISTORY_VIEW_MAX_PAGES,
  AGENT_INSTANCES_PAGE_LIMIT,
  type AgentHistoryReader,
  cachedAgentHistoryReader,
  cachedAgentInstanceLister,
  listAgentInstances,
  readAgentHistory,
  toWireInstance,
  toWireRecord,
} from "./agent-history.ts";

class FakeReader implements AgentHistoryReader {
  instanceFilter: AgentInstanceFilter | undefined;
  instanceQuery: AgentInstanceSearchQuery | undefined;
  historyFilter: AgentHistoryFilter | undefined;
  historyKey: string | undefined;
  historyPage: SearchPageInfo | undefined;
  readonly #instances: readonly AgentInstanceSummary[];
  readonly #history: readonly AgentHistoryRecord[];
  readonly #byKey: Record<string, AgentInstanceSummary>;
  constructor(
    instances: readonly AgentInstanceSummary[],
    history: readonly AgentHistoryRecord[] = [],
    byKey: Record<string, AgentInstanceSummary> = {},
  ) {
    this.#instances = instances;
    this.#history = history;
    this.#byKey = byKey;
  }
  async searchAgentInstancesPage(query?: AgentInstanceSearchQuery): Promise<SearchPage<AgentInstanceSummary>> {
    this.instanceQuery = query;
    this.instanceFilter = query?.filter;
    return { items: [...this.#instances], page: { totalItems: this.#instances.length } };
  }
  async searchAgentInstanceHistoryPage(
    agentInstanceKey: string,
    query?: AgentHistorySearchQuery,
  ): Promise<SearchPage<AgentHistoryRecord>> {
    this.historyKey = agentInstanceKey;
    this.historyFilter = query?.filter;
    return { items: [...this.#history], page: this.historyPage ?? { totalItems: this.#history.length } };
  }
  async getAgentInstance(agentInstanceKey: string): Promise<AgentInstanceSummary | null> {
    return this.#byKey[agentInstanceKey] ?? null;
  }
}

const instance = (over: Partial<AgentInstanceSummary> & { agentInstanceKey: string }): AgentInstanceSummary => ({
  status: "COMPLETED",
  processInstanceKey: "pi-1",
  ...over,
});

const record = (over: Partial<AgentHistoryRecord> & { historyItemKey: string }): AgentHistoryRecord => ({
  agentInstanceKey: "ai-1",
  loopIteration: 0,
  role: "ASSISTANT",
  content: [],
  toolCalls: [],
  commitStatus: "COMMITTED",
  ...over,
});

test("toWireInstance drops unreported optional fields and copies metrics", () => {
  const bare = toWireInstance(instance({ agentInstanceKey: "ai-1", elementId: "", creationDate: "" }));
  assert.deepEqual(bare, { agentInstanceKey: "ai-1", status: "COMPLETED", processInstanceKey: "pi-1" });

  const full = toWireInstance(
    instance({
      agentInstanceKey: "ai-2",
      elementId: "implement-task",
      elementInstanceKeys: ["ei-9"],
      rootProcessInstanceKey: "root-1",
      metrics: { inputTokens: 10, outputTokens: 4, modelCalls: 2, toolCalls: 1 },
      creationDate: "2024-01-01T00:00:00Z",
      completionDate: "2024-01-01T00:05:00Z",
    }),
  );
  assert.equal(full.elementId, "implement-task");
  assert.deepEqual(full.elementInstanceKeys, ["ei-9"]);
  assert.deepEqual(full.metrics, { inputTokens: 10, outputTokens: 4, modelCalls: 2, toolCalls: 1 });
  assert.equal(full.completionDate, "2024-01-01T00:05:00Z");
});

test("toWireRecord preserves conversation grammar and per-turn metrics", () => {
  const wire = toWireRecord(
    record({
      historyItemKey: "h-1",
      loopIteration: 3,
      role: "ASSISTANT",
      content: [
        { contentType: "TEXT", text: "hello" },
        { contentType: "OBJECT", object: { a: 1 } },
      ],
      toolCalls: [{ toolCallId: "t-1", toolName: "grep", elementId: "tool-task", arguments: { q: "x" } }],
      metrics: {
        inputTokens: 5,
        outputTokens: 2,
        reasoningTokenCount: 1,
        cacheCreationTokenCount: 0,
        cacheReadTokenCount: 0,
        durationMs: 1200,
      },
      elementInstanceKey: "ei-3",
    }),
  );
  assert.equal(wire.content.length, 2);
  assert.equal(wire.content[0]?.text, "hello");
  assert.deepEqual(wire.content[1]?.object, { a: 1 });
  assert.equal(wire.toolCalls[0]?.elementId, "tool-task");
  assert.deepEqual(wire.toolCalls[0]?.arguments, { q: "x" });
  assert.equal(wire.metrics?.durationMs, 1200);
  assert.equal(wire.elementInstanceKey, "ei-3");
});

test("listAgentInstances applies only non-blank selectors and sorts newest-created first", async () => {
  const reader = new FakeReader([
    instance({ agentInstanceKey: "old", creationDate: "2024-01-01T00:00:00Z" }),
    instance({ agentInstanceKey: "new", creationDate: "2024-02-01T00:00:00Z" }),
  ]);
  const out = await listAgentInstances(reader, { processInstanceKey: "pi-1", status: "", elementId: undefined });
  assert.deepEqual(reader.instanceFilter, { processInstanceKey: "pi-1" });
  assert.equal(out.page.totalItems, 2);
  assert.deepEqual(
    out.items.map((i) => i.agentInstanceKey),
    ["new", "old"],
  );
});

test("readAgentHistory sorts by loopIteration then key, enriches with the owning instance", async () => {
  const owner = instance({ agentInstanceKey: "ai-1", metrics: { inputTokens: 1, outputTokens: 1, modelCalls: 1, toolCalls: 0 } });
  const reader = new FakeReader(
    [],
    [
      record({ historyItemKey: "h-2", loopIteration: 1 }),
      record({ historyItemKey: "h-1", loopIteration: 1 }),
      record({ historyItemKey: "h-0", loopIteration: 0 }),
    ],
    { "ai-1": owner },
  );
  const out = await readAgentHistory(reader, "ai-1", { role: "ASSISTANT", loopIteration: 1, elementInstanceKey: "" });
  assert.equal(reader.historyKey, "ai-1");
  // Every commit status: the engine defaults to COMMITTED only, hiding PENDING/DISCARDED runs (#1855 review).
  assert.deepEqual(reader.historyFilter, {
    role: "ASSISTANT",
    loopIteration: 1,
    commitStatus: { $in: ["PENDING", "DISCARDED", "COMMITTED"] },
  });
  assert.deepEqual(
    out.items.map((r) => r.historyItemKey),
    ["h-0", "h-1", "h-2"],
  );
  assert.equal(out.instance?.agentInstanceKey, "ai-1");
  assert.equal(out.instance?.metrics?.inputTokens, 1);
});

test("readAgentHistory read-as-absence: a blank key yields an empty history and no engine call", async () => {
  const reader = new FakeReader([instance({ agentInstanceKey: "x" })], [record({ historyItemKey: "h" })]);
  const out = await readAgentHistory(reader, "");
  assert.equal(out.page.totalItems, 0);
  assert.equal(out.agentInstanceKey, "");
  assert.equal(reader.historyKey, undefined);
});

test("listAgentInstances sends a bounded, newest-first page — never an unpaged search (#1368)", async () => {
  const reader = new FakeReader([]);
  await listAgentInstances(reader, { processInstanceKey: "pi-1" });
  assert.deepEqual(reader.instanceQuery?.page, { limit: AGENT_INSTANCES_PAGE_LIMIT });
  assert.deepEqual(reader.instanceQuery?.sort, [{ field: "creationDate", order: "DESC" }]);
  assert.ok(AGENT_INSTANCES_PAGE_LIMIT > 0 && AGENT_INSTANCES_PAGE_LIMIT <= 200);
});

test("issue #1491: cachedAgentInstanceLister shares one engine read per TTL across callers", async () => {
  const reader = new FakeReader([instance({ agentInstanceKey: "a" })]);
  let reads = 0;
  const counting: AgentHistoryReader = {
    searchAgentInstancesPage: (q) => {
      reads += 1;
      return reader.searchAgentInstancesPage(q);
    },
    searchAgentInstanceHistoryPage: (k, q) => reader.searchAgentInstanceHistoryPage(k, q),
    getAgentInstance: (k) => reader.getAgentInstance(k),
  };
  let now = 0;
  const list = cachedAgentInstanceLister(1000, () => now);
  await Promise.all([list(counting), list(counting), list(counting)]);
  assert.equal(reads, 1, "concurrent polls share one read");
  now = 999;
  await list(counting);
  assert.equal(reads, 1, "a poll within the TTL is served from cache");
  await list(counting, { processInstanceKey: "pi-1" });
  assert.equal(reads, 2, "a different query is its own read");
  now = 1000;
  await list(counting);
  assert.equal(reads, 3, "the TTL expires");
});

test("issue #1491: cachedAgentInstanceLister does not cache a failed read", async () => {
  let reads = 0;
  const failing: AgentHistoryReader = {
    searchAgentInstancesPage: async () => {
      reads += 1;
      throw new Error("engine down");
    },
    searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
    getAgentInstance: async () => null,
  };
  const list = cachedAgentInstanceLister(1000, () => 0);
  await assert.rejects(list(failing));
  await new Promise((r) => setImmediate(r));
  await assert.rejects(list(failing));
  assert.equal(reads, 2);
});

test("issue #1491: cachedAgentHistoryReader shares reads and caps concurrent engine reads", async () => {
  let inFlight = 0;
  let peak = 0;
  let reads = 0;
  const slow: AgentHistoryReader = {
    searchAgentInstancesPage: async () => ({ items: [], page: {} }),
    searchAgentInstanceHistoryPage: async () => {
      reads += 1;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return { items: [], page: {} };
    },
    getAgentInstance: async () => null,
  };
  const read = cachedAgentHistoryReader(1000, 2, () => 0);
  await Promise.all(["a", "b", "c", "d", "e", "a", "b"].map((k) => read(slow, k)));
  assert.equal(reads, 5, "identical keys share one read");
  assert.ok(peak <= 2, `peak concurrency ${peak}`);
});

test("#1499 review: a released slot is handed to a queued read, never stolen by a new arrival", async () => {
  let inFlight = 0;
  let peak = 0;
  const releases: (() => void)[] = [];
  const gated: AgentHistoryReader = {
    searchAgentInstancesPage: async () => ({ items: [], page: {} }),
    searchAgentInstanceHistoryPage: async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((r) => releases.push(r));
      inFlight -= 1;
      return { items: [], page: {} };
    },
    getAgentInstance: async () => null,
  };
  const read = cachedAgentHistoryReader(1000, 1, () => 0);
  const all = [read(gated, "a"), read(gated, "b")];
  while (releases.length < 1) await new Promise((r) => setImmediate(r));
  // Release "a" and, in the same tick, start "c": it must queue behind "b", not run beside it.
  releases.shift()?.();
  all.push(read(gated, "c"));
  for (let i = 0; i < 50 && all.length; i++) {
    await new Promise((r) => setImmediate(r));
    releases.shift()?.();
  }
  await Promise.all(all);
  assert.equal(peak, 1, `peak concurrency ${peak}`);
});

test("#1499 review: a pending read is shared past the TTL until it settles; the TTL starts on success", async () => {
  let reads = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const slow: AgentHistoryReader = {
    searchAgentInstancesPage: async () => {
      reads += 1;
      await gate;
      return { items: [], page: {} };
    },
    searchAgentInstanceHistoryPage: async () => ({ items: [], page: {} }),
    getAgentInstance: async () => null,
  };
  let now = 0;
  const list = cachedAgentInstanceLister(1000, () => now);
  const first = list(slow);
  now = 5000;
  const second = list(slow);
  assert.equal(reads, 1, "an unresolved read is never duplicated, however slow");
  release();
  await Promise.all([first, second]);
  await new Promise((r) => setImmediate(r));
  now = 5999;
  await list(slow);
  assert.equal(reads, 1, "the TTL runs from settlement");
  now = 6000;
  await list(slow);
  assert.equal(reads, 2);
});

test("#1499 review: a failed history request keeps its slot until its sibling request settles", async () => {
  let pending = 0;
  let peak = 0;
  const releases: (() => void)[] = [];
  const reader: AgentHistoryReader = {
    searchAgentInstancesPage: async () => ({ items: [], page: {} }),
    searchAgentInstanceHistoryPage: async () => {
      throw new Error("boom");
    },
    getAgentInstance: async () => {
      pending += 1;
      peak = Math.max(peak, pending);
      await new Promise<void>((r) => releases.push(r));
      pending -= 1;
      return null;
    },
  };
  const read = cachedAgentHistoryReader(1000, 1, () => 0);
  const all = ["a", "b", "c"].map((k) => assert.rejects(read(reader, k)));
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setImmediate(r));
    releases.shift()?.();
  }
  await Promise.all(all);
  assert.equal(peak, 1, `outstanding engine requests ${peak}`);
});

test("#1590 review: a truncated engine history page keeps its engine total so the cockpit can flag partial history", async () => {
  const reader = new FakeReader([], [record({ historyItemKey: "h1" }), record({ historyItemKey: "h2" })]);
  reader.historyPage = { totalItems: 250, hasMoreTotalItems: false, startCursor: null, endCursor: "c" };
  const out = await readAgentHistory(reader, "ai-1");
  assert.equal(out.items.length, 2);
  assert.equal(out.page.totalItems, 250, "engine total, not the returned-item count");
});

test("#1590 review: hasMoreTotalItems without an exact total still reports more than was returned", async () => {
  const reader = new FakeReader([], [record({ historyItemKey: "h1" })]);
  reader.historyPage = { totalItems: 1, hasMoreTotalItems: true, startCursor: null, endCursor: "c" };
  const out = await readAgentHistory(reader, "ai-1");
  assert.ok(out.page.totalItems > out.items.length);
});

test("#1590 review: a complete page (or a page without totals) reports exactly the returned count", async () => {
  const reader = new FakeReader([], [record({ historyItemKey: "h1" })]);
  assert.equal((await readAgentHistory(reader, "ai-1")).page.totalItems, 1);
  reader.historyPage = {};
  assert.equal((await readAgentHistory(reader, "ai-1")).page.totalItems, 1);
});

test("#1560 review: readAgentHistory follows the history cursor so a command beyond page 1 is reachable", async () => {
  const afters: (string | undefined)[] = [];
  const pages: Record<string, { items: AgentHistoryRecord[]; next: string | null }> = {
    start: { items: [record({ historyItemKey: "h-1" })], next: "c1" },
    c1: { items: [record({ historyItemKey: "h-2" })], next: "c2" },
    c2: { items: [record({ historyItemKey: "h-3" })], next: null },
  };
  const reader: AgentHistoryReader = {
    searchAgentInstancesPage: async () => ({ items: [], page: {} }),
    searchAgentInstanceHistoryPage: async (_k, q) => {
      const after = q?.page?.after;
      afters.push(after);
      const p = pages[after ?? "start"];
      assert.ok(p, `unexpected cursor ${after}`);
      return { items: p.items, page: { totalItems: 3, ...(p.next ? { endCursor: p.next } : {}) } };
    },
    getAgentInstance: async () => null,
  };
  const out = await readAgentHistory(reader, "ai-1");
  assert.deepEqual(afters, [undefined, "c1", "c2"]);
  assert.deepEqual(out.items.map((r) => r.historyItemKey), ["h-1", "h-2", "h-3"]);
  assert.equal(out.page?.totalItems, 3);
});

test("#1560 review: a history read stops at its page bound and stays visibly partial", async () => {
  let reads = 0;
  const reader: AgentHistoryReader = {
    searchAgentInstancesPage: async () => ({ items: [], page: {} }),
    searchAgentInstanceHistoryPage: async () => {
      reads += 1;
      return { items: [record({ historyItemKey: `h-${reads}` })], page: { hasMoreTotalItems: true, endCursor: `c${reads}` } };
    },
    getAgentInstance: async () => null,
  };
  const out = await readAgentHistory(reader, "ai-1");
  assert.equal(reads, AGENT_HISTORY_VIEW_MAX_PAGES);
  assert.ok((out.page?.totalItems ?? 0) > out.items.length);
});

test("readAgentHistory: a run reported completed always comes with its last turns, even if it completes mid-read", async () => {
  let completed = false;
  const reader: AgentHistoryReader = {
    searchAgentInstancesPage: async () => ({ items: [], page: {} }),
    searchAgentInstanceHistoryPage: async () => {
      const items = [record({ historyItemKey: "h-0" }), ...(completed ? [record({ historyItemKey: "h-last" })] : [])];
      completed = true; // the run ends right after this page was read
      return { items, page: { totalItems: items.length } };
    },
    getAgentInstance: async (agentInstanceKey) => {
      const status = await new Promise<string>((r) => setImmediate(() => r(completed ? "COMPLETED" : "THINKING")));
      return instance({ agentInstanceKey, status });
    },
  };
  const first = await readAgentHistory(reader, "ai-1");
  assert.equal(first.instance?.status, "THINKING", "the summary is not newer than the turns");
  const second = await readAgentHistory(reader, "ai-1");
  assert.equal(second.instance?.status, "COMPLETED");
  assert.deepEqual(second.items.map((i) => i.historyItemKey), ["h-0", "h-last"]);
});
