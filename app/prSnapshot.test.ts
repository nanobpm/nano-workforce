// Issue #1344: one canonical, batched, tick-scoped PR snapshot. A fake GraphQL transport counts the
// queries and answers each aliased `p<N>` / `mq<i>` from a fixture, so these pin the query count,
// the decision equivalence of the `fetchPrState` view, no duplicate reads within a tick, and the
// rate-limit classification of a batched response.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { fetchPrState, POLL_PASS_SNAPSHOT_MAX_MS, prefetchPrSnapshots, prSnapshots, runInPollPass, updatePrBase, withPrWrite } from "./github.ts";
import { classifyGithubError } from "./githubTransient.ts";
import { buildBatchQuery, fetchPrSnapshot, fingerprintOf, type GraphqlPost, PR_FINGERPRINT_FIELDS, PR_SNAPSHOT_FIELDS, PrSnapshotStore, refreshPrSnapshots } from "./prSnapshot.ts";

type Pr = Record<string, unknown>;

function prNode(n: number, over: { head?: string; rollup?: unknown[]; mqEntry?: boolean; checkCounts?: number; contextsHasNext?: boolean; unresolved?: number } = {}): Pr {
  const rollup = over.rollup ?? [];
  return {
    number: n,
    state: "OPEN",
    mergedAt: null,
    isDraft: false,
    headRefOid: over.head ?? `h${n}`,
    updatedAt: "2026-12-17T00:00:00Z",
    baseRefName: "main",
    mergeStateStatus: "BLOCKED",
    reviewDecision: null,
    mergeQueueEntry: over.mqEntry ? { id: "MQE" } : null,
    fpThreads: { totalCount: over.unresolved ?? 0 },
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: Array.from({ length: over.unresolved ?? 0 }, () => ({ isResolved: false })) },
    commits: {
      nodes: [
        {
          commit: {
            oid: over.head ?? `h${n}`,
            statusCheckRollup: {
              state: "PENDING",
              fpContexts: { checkRunCount: over.checkCounts ?? rollup.length, checkRunCountsByState: [], statusContextCount: 0, statusContextCountsByState: [] },
              contexts: { pageInfo: { hasNextPage: over.contextsHasNext === true }, nodes: rollup },
            },
          },
        },
      ],
    },
  };
}

/** A fake transport: answers every `pN:` alias from `prs` and every `mqI:` alias with a queue. */
function fakeTransport(prs: Map<number, Pr>, opts: { rateLimited?: boolean } = {}) {
  const calls: string[] = [];
  const post: GraphqlPost = async (query) => {
    calls.push(query);
    if (opts.rateLimited) return { payload: { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] } };
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/\bp(\d+):pullRequest/g)) repository[`p${m[1]}`] = prs.get(Number(m[1])) ?? null;
    for (const m of query.matchAll(/\b(mq\d+):mergeQueue/g)) repository[m[1]] = { id: "MQ" };
    return { payload: { data: { repository } } };
  };
  return { calls, post };
}

test("#1344 query count: ⌈N/chunk⌉ fingerprint queries, full reads only for changed PRs", async () => {
  const prs = new Map<number, Pr>();
  for (let n = 1; n <= 60; n++) prs.set(n, prNode(n));
  const refs = [...prs.keys()].map((number) => ({ repo: "o/r", number }));
  const store = new PrSnapshotStore();
  const t = fakeTransport(prs);

  const first = await refreshPrSnapshots(store, t.post, refs, { chunk: 25 });
  assert.deepEqual(first, { fingerprintQueries: 3, fullQueries: 3, refreshed: 60 }, "cold pass: everything is new");

  const second = await refreshPrSnapshots(store, t.post, refs, { chunk: 25 });
  assert.deepEqual(second, { fingerprintQueries: 3, fullQueries: 0, refreshed: 0 }, "unchanged pass: fingerprints only");

  // A CI status change (check counts move) and a new head each change the fingerprint.
  prs.set(7, prNode(7, { checkCounts: 3 }));
  prs.set(42, prNode(42, { head: "new" }));
  const third = await refreshPrSnapshots(store, t.post, refs, { chunk: 25 });
  assert.deepEqual(third, { fingerprintQueries: 3, fullQueries: 1, refreshed: 2 });
  assert.equal(store.get("o/r", 42)?.headRefOid, "new");
  assert.equal(t.calls.length, 3 + 3 + 3 + 3 + 1);
});

test("#1344 an unchanged fingerprint past maxReuseMs is re-read in full", async () => {
  let now = 0;
  const prs = new Map<number, Pr>([[1, prNode(1)]]);
  const store = new PrSnapshotStore({ now: () => now, maxReuseMs: 1000 });
  const t = fakeTransport(prs);
  await refreshPrSnapshots(store, t.post, [{ repo: "o/r", number: 1 }]);
  now = 2000;
  const s = await refreshPrSnapshots(store, t.post, [{ repo: "o/r", number: 1 }]);
  assert.equal(s.fullQueries, 1);
});

test("#1344 equivalence: a check-run event and a merge-queue entry survive the batched path", async () => {
  prSnapshots.clear();
  const rollup = [
    { __typename: "CheckRun", databaseId: 1, name: "build", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-11-12T00:30:00Z", completedAt: "2026-11-12T00:41:34Z", checkSuite: { workflowRun: { event: "pull_request", workflow: { name: "CI" } } } },
    { __typename: "CheckRun", databaseId: 2, name: "build", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-11-12T00:41:30Z", completedAt: "2026-11-12T00:41:38Z", checkSuite: { workflowRun: { event: "push", workflow: { name: "CI" } } } },
    { __typename: "StatusContext", context: "ci/legacy", state: "PENDING", createdAt: "2026-11-12T00:41:00Z" },
  ];
  const prs = new Map<number, Pr>([[5, prNode(5, { rollup, mqEntry: true, unresolved: 2 })]]);
  const t = fakeTransport(prs);
  await prefetchPrSnapshots([{ repo: "o/r", number: 5 }], "", { post: t.post });
  const before = t.calls.length;
  const st = await fetchPrState("o/r", 5, "", { withMergeQueue: true, withReviewThreads: true, post: t.post });
  assert.equal(t.calls.length, before, "served from the tick snapshot");
  assert.ok(st);
  assert.deepEqual(st.failingCheckNames, ["build"], "the red pull_request run is not collapsed by the green push run (#955)");
  assert.equal(st.mergeQueueEntry, true);
  assert.equal(st.unresolvedThreads, 2);
  assert.deepEqual(st.pendingCheckNames, ["ci/legacy"]);
  assert.equal(st.totalChecks, 3);
  assert.equal(st.state, "open");
  assert.equal(st.headRefOid, "h5");
  // Not opted in → the same unprobed sentinels as before.
  const plain = await fetchPrState("o/r", 5, "", { post: t.post });
  assert.equal(plain?.mergeQueueEntry, null);
  assert.equal(plain?.unresolvedThreads, -1);
  prSnapshots.clear();
});

test("#1344 no duplicate reads: a second stage reading the same PR in a tick makes no network call; fresh bypasses", async () => {
  prSnapshots.clear();
  const prs = new Map<number, Pr>([[9, prNode(9)]]);
  const t = fakeTransport(prs);
  await fetchPrState("o/r", 9, "", { post: t.post });
  assert.equal(t.calls.length, 1, "cache miss → ONE single-PR read through the same fragment");
  await fetchPrState("o/r", 9, "", { post: t.post });
  await fetchPrState("o/r", 9, "", { post: t.post });
  assert.equal(t.calls.length, 1, "later stages reuse the snapshot");
  await fetchPrState("o/r", 9, "", { post: t.post, fresh: true });
  assert.equal(t.calls.length, 2, "a correctness-critical read stays fresh");
  prSnapshots.clear();
});

test("#1344 a truncated rollup is never served from the snapshot", async () => {
  const store = new PrSnapshotStore();
  const prs = new Map<number, Pr>([[3, prNode(3, { contextsHasNext: true })]]);
  await refreshPrSnapshots(store, fakeTransport(prs).post, [{ repo: "o/r", number: 3 }]);
  assert.equal(store.get("o/r", 3)?.rollupComplete, false);
});

test("#1344 rate limits: a RATE_LIMITED batched response throws and classifies transient", async () => {
  const store = new PrSnapshotStore();
  const t = fakeTransport(new Map(), { rateLimited: true });
  await assert.rejects(
    () => refreshPrSnapshots(store, t.post, [{ repo: "o/r", number: 1 }]),
    (err: unknown) => {
      const c = classifyGithubError(err);
      assert.equal(c.transient, true);
      assert.equal(c.cause, "rate-limit");
      return true;
    },
  );
  // …and the poller's prefetch swallows it, leaving stages on single reads.
  assert.equal(await prefetchPrSnapshots([{ repo: "o/r", number: 1 }], "", { post: t.post }), null);
});

test("#1344 a per-PR error (e.g. a deleted PR) leaves the rest of the batch usable", async () => {
  const store = new PrSnapshotStore();
  const post: GraphqlPost = async (query) => {
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/\bp(\d+):pullRequest/g)) repository[`p${m[1]}`] = m[1] === "2" ? null : prNode(Number(m[1]));
    return { payload: { data: { repository }, errors: [{ type: "NOT_FOUND", path: ["repository", "p2"], message: "Could not resolve to a PullRequest" }] } };
  };
  await refreshPrSnapshots(store, post, [1, 2, 3].map((number) => ({ repo: "o/r", number })));
  assert.ok(store.get("o/r", 1));
  assert.equal(store.get("o/r", 2), null);
  assert.ok(store.get("o/r", 3));
});

test("#1344 the batch query is well-formed and JSON-escapes repo/base literals", () => {
  for (const fields of [PR_FINGERPRINT_FIELDS, PR_SNAPSHOT_FIELDS]) {
    const q = buildBatchQuery('o/r"x', [1, 2], fields, ['ma"in']);
    let depth = 0;
    for (const ch of q) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      assert.ok(depth >= 0);
    }
    assert.equal(depth, 0, "balanced braces");
    assert.ok(q.includes('name:"r\\"x"'));
    assert.ok(q.includes('mq0:mergeQueue(branch:"ma\\"in")'));
    assert.ok(q.includes("p1:pullRequest(number:1)") && q.includes("p2:pullRequest(number:2)"));
  }
});

/** A transport whose response is held until `release()`, so a read can straddle a write. */
function gatedTransport(prs: Map<number, Pr>) {
  const inner = fakeTransport(prs);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const post: GraphqlPost = async (q, ctx) => {
    await gate;
    return inner.post(q, ctx);
  };
  return { post, release: () => release() };
}

test("#1344 write fence: a single read completing DURING a write is not cached", async () => {
  const store = new PrSnapshotStore();
  const end = store.beginWrite("o/r", 1);
  const snap = await fetchPrSnapshot(store, fakeTransport(new Map([[1, prNode(1)]])).post, "o/r", 1);
  assert.ok(snap, "the caller still gets its read");
  assert.equal(store.get("o/r", 1), null);
  end();
  assert.equal(store.get("o/r", 1), null);
});

test("#1344 write fence: a single read started before a write and landing after it is not cached", async () => {
  const store = new PrSnapshotStore();
  const t = gatedTransport(new Map([[1, prNode(1)]]));
  const read = fetchPrSnapshot(store, t.post, "o/r", 1);
  const end = store.beginWrite("o/r", 1);
  end();
  t.release();
  await read;
  assert.equal(store.get("o/r", 1), null);
});

test("#1344 write fence: a batched refresh overlapping a write does not cache that PR (others still cached)", async () => {
  const store = new PrSnapshotStore();
  const t = gatedTransport(new Map([[1, prNode(1)], [2, prNode(2)]]));
  const refresh = refreshPrSnapshots(store, t.post, [{ repo: "o/r", number: 1 }, { repo: "o/r", number: 2 }]);
  await new Promise((r) => setImmediate(r));
  const end = store.beginWrite("o/r", 1);
  t.release();
  await refresh;
  end();
  assert.equal(store.get("o/r", 1), null);
  assert.ok(store.get("o/r", 2));
});

test("#1344 withPrWrite drops a snapshot cached before the write and releases the fence even when the write throws", async () => {
  const t = fakeTransport(new Map([[7, prNode(7)]]));
  await fetchPrSnapshot(prSnapshots, t.post, "o/fence", 7);
  assert.ok(prSnapshots.get("o/fence", 7));
  await assert.rejects(
    withPrWrite("o/fence", 7, async () => {
      await fetchPrSnapshot(prSnapshots, t.post, "o/fence", 7); // an interleaved read mid-write
      throw new Error("boom");
    }),
  );
  assert.equal(prSnapshots.get("o/fence", 7), null);
  await fetchPrSnapshot(prSnapshots, t.post, "o/fence", 7); // fence released: reads cache again
  assert.ok(prSnapshots.get("o/fence", 7));
  prSnapshots.invalidate("o/fence", 7);
});

test("#1344 a NESTED field error excludes that PR (never an empty rollup) and keeps the rest", async () => {
  const store = new PrSnapshotStore();
  const post: GraphqlPost = async (query) => {
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/\bp(\d+):pullRequest/g)) {
      const node = prNode(Number(m[1]), { rollup: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE" }] });
      if (m[1] === "2") node.commits = null; // the failed nested field is nulled, the PR node stays
      repository[`p${m[1]}`] = node;
    }
    return { payload: { data: { repository }, errors: [{ type: "INTERNAL", path: ["repository", "p2", "commits"], message: "boom" }] } };
  };
  await refreshPrSnapshots(store, post, [1, 2].map((number) => ({ repo: "o/r", number })));
  assert.ok(store.get("o/r", 1));
  assert.equal(store.get("o/r", 2), null);
});

test("#1344 an unscoped GraphQL error in a batch is fatal (not a silently empty pass)", async () => {
  const store = new PrSnapshotStore();
  const post: GraphqlPost = async (query) => {
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/\bp(\d+):pullRequest/g)) repository[`p${m[1]}`] = prNode(Number(m[1]));
    return { payload: { data: { repository }, errors: [{ message: "something failed" }] } };
  };
  await assert.rejects(refreshPrSnapshots(store, post, [{ repo: "o/r", number: 1 }]));
  assert.equal(store.get("o/r", 1), null);
});

test("#1344 an errored merge-queue probe leaves the snapshot unprobed (not 'not queued')", async () => {
  const store = new PrSnapshotStore();
  const post: GraphqlPost = async (query) => {
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/\bp(\d+):pullRequest/g)) repository[`p${m[1]}`] = prNode(Number(m[1]));
    for (const m of query.matchAll(/\b(mq\d+):mergeQueue/g)) repository[m[1]] = null;
    const errors = /mergeQueue/.test(query) ? [{ type: "FORBIDDEN", path: ["repository", "mq0"], message: "no" }] : undefined;
    return { payload: { data: { repository }, ...(errors ? { errors } : {}) } };
  };
  await refreshPrSnapshots(store, post, [{ repo: "o/r", number: 1 }]);
  assert.equal(store.get("o/r", 1)?.mergeQueueProbed, false);
});

test("#1344 pruning a PR's epoch cannot let a read captured before a write store afterwards", () => {
  const store = new PrSnapshotStore();
  const before = store.epoch("o/r", 1);
  store.beginWrite("o/r", 1)();
  store.retain([]); // PR untracked: its epoch marker is pruned
  const snap: unknown = { repo: "o/r", number: 1 };
  assert.equal(store.put(snapOf(snap), before), false);
  assert.equal(store.get("o/r", 1), null);
});

function snapOf(base: unknown): import("./prSnapshot.ts").PrSnapshot {
  const now = Date.now();
  return Object.assign(
    {
      repo: "o/r", number: 1, fetchedAt: now, validatedAt: now, fingerprint: "", state: "OPEN", mergedAt: null, isDraft: false,
      headRefOid: "h", baseRefName: "main", mergeStateStatus: "BLOCKED", updatedAt: null, rollup: [], rollupComplete: true,
      mergeQueueProbed: false, mergeQueueEntry: null, unresolvedThreads: 0,
    },
    base,
  );
}

test("#1344 a changed PR whose full re-read fails drops its outdated snapshot", async () => {
  const store = new PrSnapshotStore();
  const prs = new Map<number, Pr>([[1, prNode(1)]]);
  await refreshPrSnapshots(store, fakeTransport(prs).post, [{ repo: "o/r", number: 1 }]);
  assert.ok(store.get("o/r", 1));
  const post: GraphqlPost = async (query) => {
    const full = query.includes("reviewThreads(first:");
    const repository = { p1: full ? null : prNode(1, { head: "moved" }) };
    return { payload: { data: { repository }, ...(full ? { errors: [{ type: "NOT_FOUND", path: ["repository", "p1"], message: "x" }] } : {}) } };
  };
  await refreshPrSnapshots(store, post, [{ repo: "o/r", number: 1 }]);
  assert.equal(store.get("o/r", 1), null);
});

test("#1344 a failed single read drops the cached snapshot", async () => {
  const store = new PrSnapshotStore();
  assert.ok(store.put(snapOf({})));
  const post: GraphqlPost = async () => ({ payload: { data: { repository: { p1: null } }, errors: [{ type: "INTERNAL", message: "x" }] } });
  await assert.rejects(fetchPrSnapshot(store, post, "o/r", 1));
  assert.equal(store.get("o/r", 1), null);
});

test("#1344 a definitive merge-queue probe is cached on the snapshot; a write in between discards it", () => {
  const store = new PrSnapshotStore();
  const s = snapOf({});
  store.put(s);
  const e = store.epoch("o/r", 1);
  assert.equal(store.recordMergeQueue(s, true, e), true);
  assert.equal(store.get("o/r", 1)?.mergeQueueProbed, true);
  const s2 = snapOf({});
  store.put(s2);
  const e2 = store.epoch("o/r", 1);
  store.beginWrite("o/r", 1)();
  assert.equal(store.recordMergeQueue(s2, false, e2), false);
});

test("#1344 the poller pass reuses its prefetched snapshots past the worker freshness bound", async () => {
  prSnapshots.clear();
  const prs = new Map<number, Pr>([[41, prNode(41)]]);
  const t = fakeTransport(prs);
  const realNow = Date.now;
  let clock = realNow();
  Object.defineProperty(prSnapshots, "now", { value: () => clock, configurable: true });
  try {
    await runInPollPass(async () => {
      await prefetchPrSnapshots([{ repo: "o/r", number: 41 }], "", { post: t.post });
      const n = t.calls.length;
      clock += prSnapshots.maxAgeMs + 5_000; // a slow pass: past the 30s worker bound
      assert.ok(await fetchPrState("o/r", 41, "", { post: t.post }));
      assert.equal(t.calls.length, n, "a stage in the same pass makes no extra read");
    });
    // Outside the pass (a worker) the short bound applies → a fresh read.
    const n = t.calls.length;
    assert.ok(await fetchPrState("o/r", 41, "", { post: t.post }));
    assert.equal(t.calls.length, n + 1);
    assert.ok(POLL_PASS_SNAPSHOT_MAX_MS > prSnapshots.maxAgeMs);
  } finally {
    Object.defineProperty(prSnapshots, "now", { value: realNow, configurable: true });
    prSnapshots.clear();
  }
});

test("#1344 read ordering: an older read settling last cannot overwrite a newer cached snapshot", async () => {
  const store = new PrSnapshotStore();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const slow: GraphqlPost = async (q) => {
    await gate;
    return { payload: { data: { repository: { p1: q.includes("reviewThreads(first:") ? prNode(1, { head: "old" }) : null } } } };
  };
  const older = fetchPrSnapshot(store, slow, "o/r", 1);
  const fast: GraphqlPost = async () => ({ payload: { data: { repository: { p1: prNode(1, { head: "new" }) } } } });
  await fetchPrSnapshot(store, fast, "o/r", 1);
  release();
  await older;
  assert.equal(store.get("o/r", 1)?.headRefOid, "new");
});

test("#1344 a changed PR whose full re-read fails at the TRANSPORT / rate limit drops its outdated snapshot", async () => {
  for (const mode of ["transport", "rate"] as const) {
    const store = new PrSnapshotStore();
    await refreshPrSnapshots(store, fakeTransport(new Map([[1, prNode(1)]])).post, [{ repo: "o/r", number: 1 }]);
    assert.ok(store.get("o/r", 1));
    const post: GraphqlPost = async (query) => {
      if (!query.includes("reviewThreads(first:")) return { payload: { data: { repository: { p1: prNode(1, { head: "moved" }) } } } };
      if (mode === "transport") throw new Error("socket hang up");
      return { payload: { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] } };
    };
    await assert.rejects(refreshPrSnapshots(store, post, [{ repo: "o/r", number: 1 }]));
    assert.equal(store.get("o/r", 1), null, mode);
  }
});

test("#1344 a single read failing at the transport drops the cached snapshot", async () => {
  const store = new PrSnapshotStore();
  assert.ok(store.put(snapOf({})));
  const post: GraphqlPost = async () => {
    throw new Error("HTTP 502");
  };
  await assert.rejects(fetchPrSnapshot(store, post, "o/r", 1));
  assert.equal(store.get("o/r", 1), null);
});

test("#1344 a PR retargeted between fingerprint and full reads does not inherit the old base's queue probe", async () => {
  const store = new PrSnapshotStore();
  const post: GraphqlPost = async (query) => {
    const repository: Record<string, unknown> = {};
    const full = /:mergeQueue\(/.test(query);
    for (const m of query.matchAll(/\bp(\d+):pullRequest/g)) repository[`p${m[1]}`] = { ...prNode(Number(m[1]), { mqEntry: true }), baseRefName: full ? "dev" : "main" };
    for (const m of query.matchAll(/\b(mq\d+):mergeQueue/g)) repository[m[1]] = { id: "MQ" };
    return { payload: { data: { repository } } };
  };
  await refreshPrSnapshots(store, post, [{ repo: "o/r", number: 1 }]);
  const snap = store.get("o/r", 1);
  assert.equal(snap?.baseRefName, "dev");
  assert.equal(snap?.mergeQueueProbed, false, "the 'main' probe must not be attributed to base 'dev'");
});

test("#1352 two contexts swapping SUCCESS/FAILURE change the fingerprint (counts alone do not)", () => {
  const pr = (a: string, b: string, runA: string, runB: string) => ({
    headRefOid: "h",
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE", fpContexts: { statusContextCount: 2 }, fpStates: { pageInfo: { hasNextPage: false }, nodes: [
      { __typename: "StatusContext", context: "ci/a", state: a },
      { __typename: "StatusContext", context: "ci/b", state: b },
      { __typename: "CheckRun", databaseId: 1, status: "COMPLETED", conclusion: runA },
      { __typename: "CheckRun", databaseId: 2, status: "COMPLETED", conclusion: runB },
    ] } } } }] },
  });
  assert.notEqual(fingerprintOf(pr("SUCCESS", "FAILURE", "SUCCESS", "FAILURE")), fingerprintOf(pr("FAILURE", "SUCCESS", "SUCCESS", "FAILURE")), "status context swap");
  assert.notEqual(fingerprintOf(pr("SUCCESS", "FAILURE", "SUCCESS", "FAILURE")), fingerprintOf(pr("SUCCESS", "FAILURE", "FAILURE", "SUCCESS")), "check run swap");
  assert.equal(fingerprintOf(pr("SUCCESS", "FAILURE", "SUCCESS", "FAILURE")), fingerprintOf(pr("SUCCESS", "FAILURE", "SUCCESS", "FAILURE")));
});

test("#2055 the snapshot path carries run number, attempt and run status, and a run settling changes the fingerprint", async () => {
  prSnapshots.clear();
  const run = (databaseId: number, name: string, conclusion: string, runNumber: number, status: string) =>
    ({ __typename: "CheckRun", databaseId, name, status: "COMPLETED", conclusion, checkSuite: { status, workflowRun: { event: "push", runNumber, runAttempt: 1, workflow: { databaseId: 9, name: "CI" } } } });
  // The newer run is between two jobs: only its suite status says it is still running.
  const pr = (status: string) => prNode(6, { rollup: [run(1, "build", "CANCELLED", 1, "COMPLETED"), run(2, "setup", "SUCCESS", 2, status)] });
  const st = await fetchPrState("o/r", 6, "", { post: fakeTransport(new Map([[6, pr("IN_PROGRESS")]])).post });
  assert.deepEqual([st?.failingCheckNames, st?.pendingCheckNames, st?.awaitingRerunCheckNames], [[], ["build"], ["build"]]);
  prSnapshots.clear();
  const red = prNode(6, { rollup: [run(1, "build", "CANCELLED", 1, "COMPLETED"), run(2, "build", "FAILURE", 2, "COMPLETED")] });
  assert.deepEqual((await fetchPrState("o/r", 6, "", { post: fakeTransport(new Map([[6, red]])).post }))?.decidedFailingCheckNames, ["build"]);
  prSnapshots.clear();
  const fp = (status: string) => fingerprintOf({ headRefOid: "h", commits: { nodes: [{ commit: { statusCheckRollup: { fpStates: { nodes: [run(2, "setup", "SUCCESS", 2, status)] } } } }] } });
  assert.notEqual(fp("IN_PROGRESS"), fp("COMPLETED"));
});

test("#1344 a read started after the last write cannot repopulate a pruned PR with stale state", () => {
  const store = new PrSnapshotStore();
  store.beginWrite("o/r", 1)();
  const staleEpoch = store.epoch("o/r", 1);
  const staleTicket = store.ticket();
  const freshEpoch = store.epoch("o/r", 1);
  assert.equal(store.put(snapOf({ state: "MERGED" }), freshEpoch, store.ticket()), true);
  store.retain([]);
  assert.equal(store.put(snapOf({ state: "OPEN" }), staleEpoch, staleTicket), false);
  assert.equal(store.get("o/r", 1), null);
});

test("#899 retargeting a PR's base runs under the write fence (drops the snapshot cached against the old base)", async () => {
  const t = fakeTransport(new Map([[8, prNode(8)]]));
  await fetchPrSnapshot(prSnapshots, t.post, "o/retarget", 8);
  assert.ok(prSnapshots.get("o/retarget", 8));
  const prev = process.env.NANO_PR_GITHUB_TRANSPORT;
  process.env.NANO_PR_GITHUB_TRANSPORT = "token";
  try {
    assert.equal(await updatePrBase("o/retarget", 8, "main", ""), null); // no token → no transport, still fenced
  } finally {
    if (prev === undefined) delete process.env.NANO_PR_GITHUB_TRANSPORT;
    else process.env.NANO_PR_GITHUB_TRANSPORT = prev;
  }
  assert.equal(prSnapshots.get("o/retarget", 8), null);
});
