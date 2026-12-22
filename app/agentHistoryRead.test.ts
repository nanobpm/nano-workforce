import { test } from "node:test";
import { assert, assertEquals, assertRejects } from "#test-assert";
import { mapBounded, type ReadPage, readAgentHistory, readBudget, readPaged } from "./agentHistoryRead.ts";

interface Item {
  id: string;
  ts: string;
  status?: string;
}

/** A scripted paged source: `pages[i]` is served for cursor `i` (undefined = 0). */
function scripted(pages: Item[][], failAt: Set<number> = new Set()) {
  const calls: (string | undefined)[] = [];
  const fetchPage = async (after: string | undefined): Promise<ReadPage<Item>> => {
    calls.push(after);
    const i = after === undefined ? 0 : Number(after);
    if (failAt.has(i)) {
      failAt.delete(i);
      throw new Error("transient");
    }
    return { items: pages[i] ?? [], page: { endCursor: i + 1 < pages.length ? String(i + 1) : null } };
  };
  return { fetchPage, calls };
}

const it = (id: string, ts = "2026-01-01T00:00:00.000Z", status = "COMMITTED"): Item => ({ id, ts, status });
const big = () => readBudget({ bytes: 1 << 20 });

test("duplicate pages are de-duplicated by stable key", async () => {
  const { fetchPage } = scripted([[it("a"), it("b")], [it("a"), it("b")], [it("c")]]);
  const r = await readPaged({ fetchPage, key: (x) => x.id, budget: big() });
  assertEquals(r.stop, "complete");
  assertEquals(r.resumeAfter, null);
  assertEquals(
    r.items.map((x) => x.id),
    ["a", "b", "c"],
  );
});

test("budget exhausted mid-page yields a partial read with a safe resume point", async () => {
  const pages = [[it("a"), it("b")], [it("c"), it("d")], [it("e")]];
  const one = Buffer.byteLength(JSON.stringify(it("a")), "utf8");
  const budget = readBudget({ bytes: one * 3 });
  const src = scripted(pages);
  const first = await readPaged({ fetchPage: src.fetchPage, key: (x) => x.id, budget });
  assertEquals(first.stop, "budget");
  assert(budget.exhausted);
  assertEquals(
    first.items.map((x) => x.id),
    ["a", "b", "c"],
  );
  assertEquals(first.resumeAfter, "1", "resumes at the start of the partially-read page");
  const second = await readPaged({
    fetchPage: src.fetchPage,
    key: (x) => x.id,
    budget: big(),
    startAfter: first.resumeAfter ?? undefined,
    seen: new Set(first.items.map((x) => x.id)),
  });
  assertEquals(second.stop, "complete");
  assertEquals(
    second.items.map((x) => x.id),
    ["d", "e"],
    "nothing skipped, nothing doubled",
  );
});

test("page budget stops before fetching past the ceiling", async () => {
  const src = scripted([[it("a")], [it("b")], [it("c")]]);
  const r = await readPaged({ fetchPage: src.fetchPage, key: (x) => x.id, budget: readBudget({ bytes: 1 << 20, pages: 2 }) });
  assertEquals(r.stop, "budget");
  assertEquals(r.pages, 2);
  assertEquals(r.resumeAfter, "2");
});

test("transient read failure: throws by default, or returns a resumable partial read", async () => {
  await assertRejects(() => readPaged({ fetchPage: scripted([[it("a")], [it("b")]], new Set([1])).fetchPage, key: (x) => x.id, budget: big() }));
  const src = scripted([[it("a")], [it("b")]], new Set([1]));
  const r = await readPaged({ fetchPage: src.fetchPage, key: (x) => x.id, budget: big(), captureErrors: true });
  assertEquals(r.stop, "error");
  assert(r.error instanceof Error);
  assertEquals(
    r.items.map((x) => x.id),
    ["a"],
  );
  assertEquals(r.resumeAfter, "1");
  const resumed = await readPaged({ fetchPage: src.fetchPage, key: (x) => x.id, budget: big(), startAfter: "1" });
  assertEquals(
    resumed.items.map((x) => x.id),
    ["b"],
  );
});

test("records with equal timestamps are all kept (key, not timestamp, is identity)", async () => {
  const ts = "2026-01-01T00:00:00.000Z";
  const { fetchPage } = scripted([[it("a", ts), it("b", ts)], [it("c", ts)]]);
  const r = await readPaged({ fetchPage, key: (x) => x.id, budget: big() });
  assertEquals(r.items.length, 3);
});

test("status transition on reread: replace keeps the newer copy, keep-first the original", async () => {
  const pages = [[it("a", undefined, "PENDING")], [it("a", undefined, "COMMITTED")]];
  const replaced = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: big(), onDuplicate: "replace" });
  assertEquals(replaced.items.length, 1);
  assertEquals(replaced.items[0]?.status, "COMMITTED");
  const kept = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: big() });
  assertEquals(kept.items[0]?.status, "PENDING");
});

test("replace charges the size delta: a larger replacement past the byte budget stops with budget", async () => {
  const small = it("a", undefined, "PENDING");
  const large = { ...it("a", undefined, "COMMITTED"), ts: "x".repeat(500) };
  const pages = [[small], [large]];
  const smallSize = Buffer.byteLength(JSON.stringify(small), "utf8");
  const largeSize = Buffer.byteLength(JSON.stringify(large), "utf8");
  const tight = readBudget({ bytes: smallSize + 10 });
  const r = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: tight, onDuplicate: "replace" });
  assertEquals(r.stop, "budget");
  assertEquals(r.resumeAfter, "1");
  assert(tight.exhausted);
  const fits = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: readBudget({ bytes: largeSize + 10 }), onDuplicate: "replace" });
  assertEquals(fits.stop, "complete");
  assertEquals(fits.items[0]?.status, "COMMITTED");
  assertEquals(fits.bytes, largeSize);
});

test("resume with replace: a held key's newer copy is returned, charged by delta (Map) or in full (Set)", async () => {
  const small = it("a", undefined, "PENDING");
  const large = { ...it("a", undefined, "COMMITTED"), ts: "x".repeat(500) };
  const pages = [[small], [large]];
  const smallSize = Buffer.byteLength(JSON.stringify(small), "utf8");
  const largeSize = Buffer.byteLength(JSON.stringify(large), "utf8");
  const tight = readBudget({ bytes: smallSize + 10 });
  const first = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: tight, onDuplicate: "replace" });
  assertEquals(first.stop, "budget");
  const resumeAfter = first.resumeAfter ?? undefined;
  const held = new Map(first.items.map((x) => [x.id, x]));
  const resumed = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: readBudget({ bytes: largeSize }), onDuplicate: "replace", ...(resumeAfter === undefined ? {} : { startAfter: resumeAfter }), seen: held });
  assertEquals(resumed.stop, "complete");
  assertEquals(resumed.items[0]?.status, "COMMITTED");
  assertEquals(resumed.bytes, largeSize - smallSize);
  const viaSet = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: readBudget({ bytes: largeSize }), onDuplicate: "replace", ...(resumeAfter === undefined ? {} : { startAfter: resumeAfter }), seen: new Set(held.keys()) });
  assertEquals(viaSet.items[0]?.status, "COMMITTED");
  assertEquals(viaSet.bytes, largeSize);
  const keepFirst = await readPaged({ fetchPage: scripted(pages).fetchPage, key: (x) => x.id, budget: big(), ...(resumeAfter === undefined ? {} : { startAfter: resumeAfter }), seen: held });
  assertEquals(keepFirst.items.length, 0);
});

test("classify stop ends the read after the current page", async () => {
  const src = scripted([[it("a"), it("x"), it("b")], [it("c")]]);
  const r = await readPaged({ fetchPage: src.fetchPage, key: (x) => x.id, budget: big(), classify: (x) => (x.id === "x" ? "stop" : "keep") });
  assertEquals(r.stop, "complete");
  assertEquals(
    r.items.map((x) => x.id),
    ["a", "b"],
  );
  assertEquals(src.calls.length, 1);
});

test("readAgentHistory requests PENDING, DISCARDED and COMMITTED explicitly", async () => {
  const seenFilters: unknown[] = [];
  const engine = {
    searchAgentInstanceHistoryPage: async (_k: string, q?: { filter?: unknown }) => {
      seenFilters.push(q?.filter);
      return { items: [], page: { totalItems: 0, hasMoreTotalItems: false, startCursor: null, endCursor: null } };
    },
  };
  const r = await readAgentHistory(engine, "A1", { budget: big() });
  assertEquals(r.stop, "complete");
  assertEquals(seenFilters, [{ commitStatus: { $in: ["PENDING", "DISCARDED", "COMMITTED"] } }]);
});

test("mapBounded caps concurrency and preserves order", async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapBounded([5, 1, 4, 2, 3], 2, async (n) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n));
    inFlight -= 1;
    return n * 10;
  });
  assertEquals(out, [50, 10, 40, 20, 30]);
  assertEquals(peak, 2);
});

test("the safety page ceiling flags the budget exhausted (a capped read is never 'full')", async () => {
  let n = 0;
  const budget = big();
  const r = await readPaged<Item>({
    fetchPage: async () => ({ items: [], page: { endCursor: String(++n) } }),
    key: (x) => x.id,
    budget,
  });
  assertEquals(r.stop, "budget");
  assertEquals(budget.exhausted, true);
});

test("concurrent reads sharing a page budget reserve pages before yielding", async () => {
  const budget = readBudget({ bytes: 1 << 20, pages: 1 });
  let fetches = 0;
  const fetchPage = async (): Promise<ReadPage<Item>> => {
    fetches += 1;
    await new Promise((r) => setTimeout(r, 5));
    return { items: [it(`x${fetches}`)], page: { endCursor: null } };
  };
  const rs = await Promise.all([readPaged({ fetchPage, key: (x) => x.id, budget }), readPaged({ fetchPage, key: (x) => x.id, budget })]);
  assertEquals(fetches, 1);
  assertEquals(budget.remainingPages, 0);
  assertEquals(rs.map((r) => r.stop).sort(), ["budget", "complete"]);
});

test("a failed fetch releases its page reservation", async () => {
  const budget = readBudget({ bytes: 1 << 20, pages: 1 });
  const src = scripted([[it("a")]], new Set([0]));
  const r = await readPaged({ fetchPage: src.fetchPage, key: (x) => x.id, budget, captureErrors: true });
  assertEquals(r.stop, "error");
  assertEquals(budget.remainingPages, 1);
});

test("page charging counts the whole response envelope, cursor included", async () => {
  const cursor = "c".repeat(500);
  const budget = big();
  const r = await readPaged<Item>({
    fetchPage: async (after) => ({ items: [], page: { endCursor: after === undefined ? cursor : null } }),
    key: (x) => x.id,
    budget,
    charge: "page",
  });
  assertEquals(r.stop, "complete");
  assert(r.bytes > 500, `expected cursor bytes charged, got ${r.bytes}`);
});

test("page charging prefers the transport-measured responseBytes when the engine reports it (#1536)", async () => {
  const budget = readBudget({ bytes: 10_000, pages: 10 });
  const r = await readPaged<Item>({
    fetchPage: async (after) => ({ items: [it("a")], page: { endCursor: after === undefined ? "1" : null }, responseBytes: 4_000 }),
    key: (x) => x.id,
    budget,
    charge: "page",
  });
  assertEquals(r.bytes, 8_000);
  assertEquals(budget.remainingBytes, 2_000);
});

test("measured bytes crossing the budget stop paging and return the resume cursor (#1536)", async () => {
  const budget = readBudget({ bytes: 5_000, pages: 10 });
  const seen: (string | undefined)[] = [];
  const r = await readPaged<Item>({
    fetchPage: async (after) => {
      seen.push(after);
      return { items: [it(`p${seen.length}`)], page: { endCursor: `c${seen.length}` }, responseBytes: 4_000 };
    },
    key: (x) => x.id,
    budget,
    charge: "page",
  });
  assertEquals(r.stop, "budget");
  assertEquals(seen, [undefined, "c1"]);
  assertEquals(r.resumeAfter, "c2");
  assertEquals(budget.exhausted, true);
});

test("page charging falls back to the exact full-envelope JSON size when responseBytes is absent or invalid", async () => {
  for (const responseBytes of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const res: ReadPage<Item> = { items: [it("a")], page: { endCursor: null } };
    if (responseBytes !== undefined) res.responseBytes = responseBytes;
    const r = await readPaged<Item>({ fetchPage: async () => res, key: (x) => x.id, budget: big(), charge: "page" });
    assertEquals(r.bytes, Buffer.byteLength(JSON.stringify(res), "utf8"), `responseBytes=${responseBytes}`);
  }
});

test("a non-consecutive cursor cycle (A → B → A) ends the read as complete", async () => {
  let calls = 0;
  const next: Record<string, string> = { A: "B", B: "A" };
  const r = await readPaged<Item>({
    fetchPage: async (after) => {
      calls += 1;
      return { items: [], page: { endCursor: after === undefined ? "A" : (next[after] ?? null) } };
    },
    key: (x) => x.id,
    budget: big(),
  });
  assertEquals(r.stop, "complete");
  assertEquals(calls, 3);
});

test("a cycle back to startAfter ends the read", async () => {
  let calls = 0;
  const r = await readPaged<Item>({
    fetchPage: async () => {
      calls += 1;
      return { items: [], page: { endCursor: "S" } };
    },
    key: (x) => x.id,
    budget: big(),
    startAfter: "S",
  });
  assertEquals(r.stop, "complete");
  assertEquals(calls, 1);
});

test("mapBounded maps undefined inputs too", async () => {
  const out = await mapBounded([undefined, 7], 2, async (v) => (v === undefined ? "u" : String(v)));
  assertEquals(out, ["u", "7"]);
});
