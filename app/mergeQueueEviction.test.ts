// #702: the merge-loop must auto-recover a PR EVICTED from the GitHub merge queue for ANY reason —
// not only a merge conflict (`DIRTY`). A PR dropped because required checks FAILED on the
// speculative `merge_group` commit (the ALLGREEN-batch invalidation) is NOT `DIRTY` — its head
// reverts to BLOCKED/UNSTABLE/CLEAN — so the old `mergeStateStatus`-only classifier kept it parked
// at `wait-landed` until the PT1H `landedWaitTimeout` escalated to a human. The poller now reads
// GROUND-TRUTH native-queue membership (GraphQL `mergeQueueEntry`) so a clean eviction publishes
// `merge-evicted` (→ `arm-merge` → the mergeable gate re-drives `fix-ci`/`rebase`).
//
// These are poller-level tests: they drive `pollMerges` over a `queued` PR row against a
// token-transport GitHub stub that serves BOTH the REST PR view and the GraphQL merge-queue probe.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { memHeldQuery } from "../test/memHeldQuery.ts";
import { memStatusCas } from "../test/memStatusCas.ts";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { fetchMergeQueueMembership } from "./github.ts";
import { _clearMergeProtocolCache } from "./mergeProtocol.ts";
import { MAX_NO_ENTRY_EVICTIONS, NO_ENTRY_EVICTED_OUTCOME, pollMerges, QUEUED_WITHOUT_ENTRY_WINDOW_MS } from "./mergeStage.ts";

function memData(): { data: DataLayer; stores: Record<string, any[]> } {
  const stores: Record<string, any[]> = {};
  function tbl(name: string, pk = "id") {
    const rows = (stores[name] ??= [] as any[]);
    const match = (r: any, where: any) => Object.entries(where).every(([k, v]) => r[k] === v);
    return {
      async all() {
        return rows.slice();
      },
      async get(id: any) {
        return rows.find((r) => r[pk] === id);
      },
      async find(where: any = {}) {
        return rows.filter((r) => match(r, where));
      },
      async insert(row: any) {
        // Autoincrement like SQLite, so ledger ordering (by id) works for inserted audit rows.
        const stored = { ...row, [pk]: row[pk] ?? rows.length + 1 };
        rows.push(stored);
        return stored[pk];
      },
      async update(id: any, patch: any) {
        const r = rows.find((row) => row[pk] === id);
        if (r) Object.assign(r, patch);
      },
      async delete(id: any) {
        for (let i = rows.length - 1; i >= 0; i--) if (rows[i][pk] === id) rows.splice(i, 1);
      },
    };
  }
  const data = {
    table: (n: string, pk?: string) => tbl(n, pk),
    open: () => ({
      query: async (sql: string, params: any[] = []) => {
        const rows = memHeldQuery(stores, sql, params);
        if (!rows) throw new Error(`memData.open().query: unsupported statement: ${sql}`);
        return rows;
      },
      exec: async (sql: string, params: any[] = []) => {
        const res = memStatusCas(stores, sql, params);
        if (!res) throw new Error(`memData.open().exec: unsupported statement: ${sql}`);
        return res;
      },
    }),
  } as any as DataLayer;
  return { data, stores };
}

function recordingEngine(): { engine: EngineClient; messages: any[] } {
  const messages: any[] = [];
  const engine = {
    async publishMessage(msg: any) {
      messages.push(msg);
    },
  } as any as EngineClient;
  return { engine, messages };
}

// A token-transport GitHub stub serving BOTH the REST `GET …/pulls/{n}` (the PR's merge state) and
// the GraphQL merge-queue membership probe. `mergeableState` is the head's `mergeable_state`;
// `hasQueue` says the base branch has a native merge queue; `enrolled` says the PR still holds a
// live `mergeQueueEntry`.
interface Fixture {
  mergeableState: string; // e.g. "blocked" | "unstable" | "clean" | "dirty"
  hasQueue: boolean;
  enrolled: boolean;
  /** GitHub auto-merge request state: armed (and whether a disable sticks). Default: none armed. */
  autoMerge?: "none" | "armed-disarmable" | "armed-stuck";
  /** `RemovedFromMergeQueueEvent` timeline nodes (issue #1465). Default: none recorded. */
  removals?: unknown[];
}
function githubFetch(fx: Fixture) {
  return (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const json = (obj: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } }));
    if (u.pathname === "/graphql") {
      const q = String(JSON.parse(String(_init?.body ?? "{}")).query ?? "");
      if (q.includes("disablePullRequestAutoMerge")) {
        if (fx.autoMerge === "armed-disarmable") fx.autoMerge = "none";
        return json({ data: { disablePullRequestAutoMerge: { clientMutationId: null } } });
      }
      if (q.includes("REMOVED_FROM_MERGE_QUEUE_EVENT")) {
        // The removal-timeline read: answered explicitly (an unreadable timeline fails closed).
        return json({ data: { repository: { pullRequest: { timelineItems: { nodes: fx.removals ?? [] } } } } });
      }
      if (q.includes("autoMergeRequest")) {
        const armed = fx.autoMerge === "armed-disarmable" || fx.autoMerge === "armed-stuck";
        return json({ data: { repository: { pullRequest: { id: "PR_1", autoMergeRequest: armed ? { enabledAt: "t" } : null } } } });
      }
      return json({
        data: {
          repository: {
            mergeQueue: fx.hasQueue ? { id: "MQ_1" } : null,
            pullRequest: { mergeQueueEntry: fx.enrolled ? { id: "MQE_1" } : null },
          },
        },
      });
    }
    const m = u.pathname.match(/\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/);
    if (m) {
      return json({
        merged: false,
        merged_at: null,
        state: "open",
        mergeable_state: fx.mergeableState,
        draft: false,
        head: { sha: "deadbeef" },
        base: { ref: "main" },
      });
    }
    return Promise.resolve(new Response(`unexpected ${u.pathname}`, { status: 500 }));
  };
}

async function withGithub<T>(fx: Fixture, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = githubFetch(fx) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function queuedRow(prKey: string, number: number) {
  const ts = "2026-08-20T00:00:00Z";
  return {
    pr_key: prKey,
    repo: "o/r",
    number,
    url: `https://github.com/o/r/pull/${number}`,
    title: "t",
    status: "queued",
    current_round: 0,
    process_key: null,
    waiting_since: null,
    last_review_id: null,
    outcome: null,
    created_at: ts,
    updated_at: ts,
    converged_at: null,
    merged_at: null,
  };
}

test("#702 poller: a queued PR dropped from the queue (not DIRTY) publishes merge-evicted", async () => {
  // The exact CI-on-merge_group eviction: head is BLOCKED (not DIRTY), native queue exists, but the
  // PR is no longer enrolled. The old DIRTY-only classifier stayed silent here.
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];

  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: false }, () =>
    pollMerges(data, engine, "tok"),
  );

  assertEquals(messages.length, 1, "an evicted queued PR must publish exactly one escape message");
  assertEquals(messages[0].name, "merge-evicted");
  assertEquals(messages[0].correlationKey, "o/r#100");
  // Flipped onto the transient `merging` status so a slow next pass can't double-signal.
  assertEquals(stores["pull_requests"][0].status, "merging");
});

test("#702 regression: a queued PR still ENROLLED (BLOCKED pending queue check) stays parked", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];

  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: true }, () =>
    pollMerges(data, engine, "tok"),
  );

  assertEquals(messages.length, 0, "a still-enrolled queuing PR must not be falsely evicted");
  assertEquals(stores["pull_requests"][0].status, "queued");
});

test("#702: a repo with NO native merge queue (Mergify/plain) never falsely evicts a queued PR", async () => {
  // `mergeQueueEntry` is perpetually null there — the #556 `landedWaitTimeout` backstop, not a false
  // eviction, must cover a never-lands wedge. So the poller stays silent and the PR stays queued.
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];

  await withGithub({ mergeableState: "blocked", hasQueue: false, enrolled: false }, () =>
    pollMerges(data, engine, "tok"),
  );

  assertEquals(messages.length, 0, "no native queue → indeterminate membership → keep waiting");
  assertEquals(stores["pull_requests"][0].status, "queued");
});

// #703 (suppressed-advisory follow-up): `fetchMergeQueueMembership` must stay conservative when the
// GraphQL payload carries a native `mergeQueue` but the `pullRequest` node is missing (partial
// `data` alongside `errors`, or an unreadable PR). A null `pullRequest` is INDETERMINATE (`null`),
// never a definitive eviction (`false`) — otherwise a transport hiccup would thrash `arm-merge`.
async function withProbeFetch<T>(body: unknown, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = ((): Promise<Response> =>
    Promise.resolve(
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
    )) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

test("#703: a native queue with a MISSING pullRequest node reads indeterminate (null), not evicted", async () => {
  const membership = await withProbeFetch(
    { data: { repository: { mergeQueue: { id: "MQ_1" }, pullRequest: null } } },
    () => fetchMergeQueueMembership("o/r", 100, "main", "tok"),
  );
  assertEquals(membership, null, "missing pullRequest must be indeterminate, never a false eviction");
});

test("#703: a native queue with a live pullRequest entry reads enrolled (true)", async () => {
  const membership = await withProbeFetch(
    { data: { repository: { mergeQueue: { id: "MQ_1" }, pullRequest: { mergeQueueEntry: { id: "MQE_1" } } } } },
    () => fetchMergeQueueMembership("o/r", 100, "main", "tok"),
  );
  assertEquals(membership, true);
});

test("#703: a native queue with a present PR but no entry reads a genuine eviction (false)", async () => {
  const membership = await withProbeFetch(
    { data: { repository: { mergeQueue: { id: "MQ_1" }, pullRequest: { mergeQueueEntry: null } } } },
    () => fetchMergeQueueMembership("o/r", 100, "main", "tok"),
  );
  assertEquals(membership, false);
});

test("PR #1137 review: a DIRTY eviction with the entry still enrolled publishes merge-evicted but records no confirmed dequeue", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];
  await withGithub({ mergeableState: "dirty", hasQueue: true, enrolled: true }, () => pollMerges(data, engine, "tok"));
  assertEquals(messages.length, 1);
  assertEquals(messages[0].name, "merge-evicted");
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 0);
});

test("PR #1137 review: an authoritative queue drop records the confirmed dequeue", async () => {
  const { data, stores } = memData();
  const { engine } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];
  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: false }, () => pollMerges(data, engine, "tok"));
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 1);
});

test("PR #1314 review: a held queued PR with a closed subscription gate is evicted and audited ONCE across passes", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  // Keyless (no process_key) → the `merge-evicted` subscription gate always `continue`s, so the row
  // stays `queued` and is rescanned every pass.
  stores["pull_requests"] = [{ ...queuedRow("o/r#100", 100), merge_requested: 0 }];
  stores["merges"] = [{ id: 1, pr_key: "o/r#100", outcome: "queued", at: "2026-08-20T00:00:00Z" }];
  const rest = { restAddress: "http://engine.invalid", auth: undefined } as any;
  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: false }, async () => {
    const base = globalThis.fetch;
    // No repo merge protocol file → the default (native) protocol is read, not "unreadable".
    // No pending auto-merge to cancel.
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname.includes("/contents/")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (String(init?.body ?? "").includes("autoMergeRequest")) {
        // Answer `mergeQueueEntry` too when the query selects it (nativeMergeArmed's absence probe).
        const withQueue = String(init?.body ?? "").includes("mergeQueueEntry");
        const pr = withQueue ? { id: "PR_1", autoMergeRequest: null, mergeQueueEntry: null } : { id: "PR_1", autoMergeRequest: null };
        const body = { data: { repository: { pullRequest: pr } } };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
      }
      return base(url, init);
    }) as typeof fetch;
    await pollMerges(data, engine, "tok", rest);
    await pollMerges(data, engine, "tok", rest);
  });
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 1);
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "queued");
});

test("PR #1314 review: a held queued PR on a repo WITHOUT a native queue records the verified absence (no stranded withdrawal)", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  // Keyless (no process_key) → the `merge-evicted` subscription gate always `continue`s, so the row
  // stays `queued` and is rescanned every pass.
  stores["pull_requests"] = [{ ...queuedRow("o/r#100", 100), merge_requested: 0 }];
  stores["merges"] = [{ id: 1, pr_key: "o/r#100", outcome: "queued", at: "2026-08-20T00:00:00Z" }];
  const rest = { restAddress: "http://engine.invalid", auth: undefined } as any;
  await withGithub({ mergeableState: "blocked", hasQueue: false, enrolled: false }, async () => {
    const base = globalThis.fetch;
    // No repo merge protocol file → the default (native) protocol is read, not "unreadable".
    // No pending auto-merge to cancel.
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname.includes("/contents/")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (String(init?.body ?? "").includes("autoMergeRequest")) {
        // Answer `mergeQueueEntry` too when the query selects it (nativeMergeArmed's absence probe).
        const withQueue = String(init?.body ?? "").includes("mergeQueueEntry");
        const pr = withQueue ? { id: "PR_1", autoMergeRequest: null, mergeQueueEntry: null } : { id: "PR_1", autoMergeRequest: null };
        const body = { data: { repository: { pullRequest: pr } } };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
      }
      return base(url, init);
    }) as typeof fetch;
    await pollMerges(data, engine, "tok", rest);
    await pollMerges(data, engine, "tok", rest);
  });
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 1);
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "queued");
});

// PR #1314 review: a PARTIAL GraphQL failure (top-level `errors` alongside readable data, or an
// OMITTED `mergeQueueEntry` field) is unverifiable absence — it must read indeterminate (null),
// never a confirmed removal (false) that would clear the ledger of a still-queued held PR.
test("PR #1314 review: GraphQL errors alongside a nulled mergeQueueEntry read indeterminate (null)", async () => {
  const membership = await withProbeFetch(
    {
      data: { repository: { mergeQueue: { id: "MQ_1" }, pullRequest: { mergeQueueEntry: null } } },
      errors: [{ message: "Something went wrong while executing your query.", path: ["repository", "pullRequest", "mergeQueueEntry"] }],
    },
    () => fetchMergeQueueMembership("o/r", 100, "main", "tok"),
  );
  assertEquals(membership, null);
});

test("PR #1314 review: an OMITTED mergeQueueEntry field reads indeterminate (null), not removed", async () => {
  const membership = await withProbeFetch(
    { data: { repository: { mergeQueue: { id: "MQ_1" }, pullRequest: {} } } },
    () => fetchMergeQueueMembership("o/r", 100, "main", "tok"),
  );
  assertEquals(membership, null);
});

test("PR #1314 review: a queue drop with auto-merge STILL ARMED keeps the ledger entry outstanding", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];
  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: false, autoMerge: "armed-stuck" }, () =>
    pollMerges(data, engine, "tok"),
  );
  assertEquals(messages.length, 1, "the eviction still re-arms the run");
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 0, "armed auto-merge is not a withdrawal");
});

test("PR #1314 review: a queue drop disarms a pending auto-merge, then records the confirmed dequeue", async () => {
  const { data, stores } = memData();
  const { engine } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100)];
  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: false, autoMerge: "armed-disarmable" }, () =>
    pollMerges(data, engine, "tok"),
  );
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 1);
});

test("PR #1314 review: a held queued PR whose PR-state read FAILS still attempts withdrawal of its outstanding entry", async () => {
  const { data, stores } = memData();
  const { engine } = recordingEngine();
  stores["pull_requests"] = [{ ...queuedRow("o/r#100", 100), merge_requested: 0 }];
  stores["merges"] = [{ id: 1, pr_key: "o/r#100", outcome: "queued", at: "2026-08-20T00:00:00Z" }];
  const withdrawals: string[] = [];
  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: true }, async () => {
    const base = globalThis.fetch;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.includes("/contents/")) return Promise.resolve(new Response("{}", { status: 404 }));
      if (/\/pulls\/\d+$/.test(path)) return Promise.resolve(new Response("boom", { status: 502 }));
      const body = String(init?.body ?? "");
      if (body.includes("dequeuePullRequest")) withdrawals.push("dequeue");
      if (body.includes("autoMergeRequest")) withdrawals.push("disarm");
      return base(url, init);
    }) as typeof fetch;
    await pollMerges(data, engine, "tok");
  });
  assertEquals(withdrawals.length > 0, true, "the withdrawal is attempted despite the failed state read");
  assertEquals((stores["merges"] ?? []).filter((r) => r.outcome === "dequeued").length, 0, "unconfirmed → not recorded");
});

test("issue #1465 review: a person's removal while a dependency is pending is classified as manual, not a dependency withdrawal", async () => {
  const { data, stores } = memData();
  const { engine } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100), { ...queuedRow("o/r#200", 200), status: "reviewing" }];
  stores["pr_dependencies"] = [{ id: 1, pr_key: "o/r#100", depends_on_key: "o/r#200", source: "declared" }];
  stores["merges"] = [{ id: 1, pr_key: "o/r#100", outcome: "queued", at: "2026-08-20T00:00:00Z" }];
  const removals = [{ __typename: "RemovedFromMergeQueueEvent", reason: "MANUAL", actor: { __typename: "User", login: "alice" }, createdAt: "2026-08-21T00:00:00Z" }];
  await withGithub({ mergeableState: "blocked", hasQueue: true, enrolled: false, removals }, () => pollMerges(data, engine, "tok"));
  const outcomes = stores["merges"].map((r) => `${r.outcome}:${r.method ?? r.detail ?? ""}`);
  assertEquals(outcomes.some((o) => o.includes("withdrawn: dependency")), false, `no dependency withdrawal: ${outcomes}`);
  assertEquals(stores["merges"].some((r) => JSON.stringify(r).includes("manual")), true, `manual removal recorded: ${JSON.stringify(stores["merges"])}`);
});

test("issue #1465 review: a DIRTY PR still enrolled with a pending dependency is withdrawn, not treated as departed", async () => {
  const { data, stores } = memData();
  const { engine } = recordingEngine();
  stores["pull_requests"] = [queuedRow("o/r#100", 100), { ...queuedRow("o/r#200", 200), status: "reviewing" }];
  stores["pr_dependencies"] = [{ id: 1, pr_key: "o/r#100", depends_on_key: "o/r#200", source: "declared" }];
  stores["merges"] = [{ id: 1, pr_key: "o/r#100", outcome: "queued", at: "2026-08-20T00:00:00Z" }];
  const withdrawals: string[] = [];
  await withGithub({ mergeableState: "dirty", hasQueue: true, enrolled: true }, async () => {
    const base = globalThis.fetch;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("dequeuePullRequest")) withdrawals.push("dequeue");
      if (body.includes("autoMergeRequest")) withdrawals.push("disarm");
      return base(url, init);
    }) as typeof fetch;
    await pollMerges(data, engine, "tok");
  });
  assertEquals(withdrawals.length > 0, true, "the still-enrolled PR is withdrawn ahead of its dependency");
});
// Issue #1474 review: poller-level coverage of the overdue missing-entry recovery and its bounded
// budget. A seeded enqueue (`queued` ledger row) plus a controlled clock drives `pollMerges` itself,
// not just the helpers it composes. Each test uses its own prKey: the unconfirmed-entry window is
// tracked per PR in a module-level map.
const ENQUEUED_AT = "2026-08-20T00:00:00.000Z";
const T0 = Date.parse(ENQUEUED_AT);

/** GitHub stub for the overdue path: membership indeterminate (no native queue node), the PR open
 *  and BLOCKED, and the repo's merge protocol served from AGENTS.md (`null` → none: the default). */
type SubscriptionMode = "open" | "closed" | "error";
const ENGINE_BASE = "http://localhost:8080/v2";

function overdueFetch(protocolBlock: string | null, subscription?: SubscriptionMode, searches: string[] = []) {
  const base = githubFetch({ mergeableState: "blocked", hasQueue: false, enrolled: false });
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (String(url).startsWith(ENGINE_BASE) && u.pathname.endsWith("/message-subscriptions/search")) {
      searches.push(String(init?.body ?? ""));
      if (subscription === "error") return Promise.resolve(new Response("boom", { status: 500 }));
      const items = subscription === "open" ? [{ messageName: "merge-evicted", correlationKey: JSON.parse(String(init?.body)).filter.correlationKey, messageSubscriptionState: "CREATED" }] : [];
      return Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }));
    }
    if (u.pathname.endsWith("/contents/AGENTS.md") && protocolBlock !== null) {
      return Promise.resolve(new Response(`# repo\n\n\`\`\`merge-protocol\n${protocolBlock}\n\`\`\`\n`, { status: 200 }));
    }
    if (u.pathname.includes("/contents/")) return Promise.resolve(new Response("not found", { status: 404 }));
    return base(url, init);
  };
}

async function pollAt(
  nowMs: number,
  data: DataLayer,
  engine: EngineClient,
  protocolBlock: string | null,
  subscription?: SubscriptionMode,
  searches?: string[],
): Promise<void> {
  const prevNow = Date.now;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  Date.now = () => nowMs;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = overdueFetch(protocolBlock, subscription, searches) as typeof fetch;
  _clearMergeProtocolCache();
  try {
    await pollMerges(data, engine, "tok", subscription === undefined ? undefined : { restAddress: ENGINE_BASE });
  } finally {
    Date.now = prevNow;
    globalThis.fetch = prevFetch;
    _clearMergeProtocolCache();
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function seedEnqueued(stores: Record<string, any[]>, prKey: string, number: number, priorRecoveries = 0): void {
  stores["pull_requests"] = [queuedRow(prKey, number)];
  stores["merges"] = [{ id: 1, pr_key: prKey, outcome: "queued", method: "queue", detail: "", at: ENQUEUED_AT }];
  for (let i = 0; i < priorRecoveries; i++) {
    stores["merges"].push({ id: 2 + i, pr_key: prKey, outcome: NO_ENTRY_EVICTED_OUTCOME, method: "queue", detail: "", at: ENQUEUED_AT });
  }
}

const recoveries = (stores: Record<string, any[]>) => (stores["merges"] ?? []).filter((r) => r.outcome === NO_ENTRY_EVICTED_OUTCOME).length;
const PAST_WINDOW = QUEUED_WITHOUT_ENTRY_WINDOW_MS + 60_000;

test("#1474 poller: an overdue native missing entry publishes merge-evicted and charges the recovery budget", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  seedEnqueued(stores, "o/r#201", 201);
  // First unconfirmed observation opens the window — nothing published yet.
  await pollAt(T0 + 60_000, data, engine, null);
  assertEquals(messages.length, 0, "the window starts at the first unconfirmed observation");
  assertEquals(stores["pull_requests"][0].status, "queued");
  // Past the window: re-armed once, and the recovery charged once.
  await pollAt(T0 + 60_000 + PAST_WINDOW, data, engine, null);
  assertEquals(messages.length, 1);
  assertEquals(messages[0].name, "merge-evicted");
  assertEquals(messages[0].correlationKey, "o/r#201");
  assertEquals(stores["pull_requests"][0].status, "merging");
  assertEquals(recoveries(stores), 1);
});

test("#1474 poller: a Mergify-landed repo never evicts for a missing native entry", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  seedEnqueued(stores, "o/r#202", 202);
  const mergify = JSON.stringify({ land: { method: "mergify-queue" } });
  await pollAt(T0 + 60_000, data, engine, mergify);
  await pollAt(T0 + 60_000 + PAST_WINDOW, data, engine, mergify);
  assertEquals(messages.length, 0, "Mergify has no native queue entry to wait for");
  assertEquals(stores["pull_requests"][0].status, "queued");
  assertEquals(recoveries(stores), 0);
});

test("#1474 poller: an exhausted recovery budget stops re-arming and leaves the landing timeout to escalate", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  seedEnqueued(stores, "o/r#203", 203, MAX_NO_ENTRY_EVICTIONS);
  await pollAt(T0 + 60_000, data, engine, null);
  await pollAt(T0 + 60_000 + PAST_WINDOW, data, engine, null);
  assertEquals(messages.length, 0, "no re-arm once the budget is spent");
  assertEquals(stores["pull_requests"][0].status, "queued");
  assertEquals(recoveries(stores), MAX_NO_ENTRY_EVICTIONS);
});

test("#1474 poller: a failed re-arm handoff leaves the budget unchanged and the next pass retries", async () => {
  const { data, stores } = memData();
  let fail = true;
  const messages: any[] = [];
  const engine = {
    async publishMessage(msg: any) {
      if (fail) throw new Error("engine unavailable");
      messages.push(msg);
    },
  } as any as EngineClient;
  seedEnqueued(stores, "o/r#204", 204);
  await pollAt(T0 + 60_000, data, engine, null);
  await pollAt(T0 + 60_000 + PAST_WINDOW, data, engine, null);
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "queued", "a failed publish reverts the flip");
  assertEquals(recoveries(stores), 0, "a failed handoff re-armed nothing, so it charges nothing");
  // The window was not cleared, so the next pass retries the same recovery straight away.
  fail = false;
  await pollAt(T0 + 120_000 + PAST_WINDOW, data, engine, null);
  assertEquals(messages.length, 1);
  assertEquals(messages[0].name, "merge-evicted");
  assertEquals(recoveries(stores), 1);
});

// Issue #1474 review: with an engine REST seam and a real process key, the overdue re-arm publishes only
// into an OPEN `merge-evicted` subscription — a closed or unreadable one leaves the row queued, publishes
// nothing, and charges no recovery; an open one permits the handoff.
for (const [mode, n] of [["closed", 211], ["error", 212], ["open", 213]] as const) {
  test(`#1474 poller: the overdue re-arm honours the subscription guard (${mode})`, async () => {
    const { data, stores } = memData();
    const { engine, messages } = recordingEngine();
    seedEnqueued(stores, `o/r#${n}`, n);
    stores["pull_requests"][0].process_key = "9001";
    const searches: string[] = [];
    await pollAt(T0 + 60_000, data, engine, null, mode, searches);
    await pollAt(T0 + 60_000 + PAST_WINDOW, data, engine, null, mode, searches);
    const guard = searches.map((b) => JSON.parse(b).filter ?? {}).filter((f) => f.messageName === "merge-evicted");
    assertEquals(guard.length > 0, true, "the merge-evicted subscription guard is consulted");
    assertEquals(guard[0].processInstanceKey, "9001");
    if (mode === "open") {
      assertEquals(messages.length, 1);
      assertEquals(messages[0].name, "merge-evicted");
      assertEquals(stores["pull_requests"][0].status, "merging");
      assertEquals(recoveries(stores), 1);
    } else {
      assertEquals(messages.length, 0, "no publish into a closed/unknown subscription");
      assertEquals(stores["pull_requests"][0].status, "queued");
      assertEquals(recoveries(stores), 0, "nothing re-armed, nothing charged");
    }
  });
}
