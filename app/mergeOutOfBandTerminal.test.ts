// Class regression guard for the out-of-band terminal escape shared by EVERY merge-stage durable
// wait (issue #368).
//
// #368: a PR merged (or closed) OUT-OF-BAND — a maintainer clicks Merge, or a mergify queue lands
// it — while its merge-loop instance is parked at a durable GitHub wait can silently wedge forever.
// The `waiting_deps` branch of `pollMerges` only advanced a PR when its *declared dependencies*
// merged and had NO check on the PR itself already being merged: if those deps never cleared, the
// instance sat at `wait-deps` forever (ACTIVE, no incident, no timer boundary). `waiting_merge`
// already guarded this; the fix lifts that guard into ONE shared pre-check
// (`advanceIfTerminalOutOfBand`) run at the top of all four merge-stage waits — `waiting_deps`,
// `waiting_merge`, `waiting_lane`, `queued` — so no stage can strand on an out-of-band terminal
// transition. Each wait subscribes to a DIFFERENT catch, so the pre-check must publish the escape
// message THAT wait correlates to; this test asserts the class over every (status × merged/closed).
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { memHeldQuery } from "../test/memHeldQuery.ts";
import { memStatusCas } from "../test/memStatusCas.ts";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { advanceIfTerminalOutOfBand, pollMerges, reopenClosedMarker } from "./mergeStage.ts";
import { withDependencyLock } from "./overlapOrdering.ts";
import { classifyWaveTarget } from "./prTermination.ts";
import { execReopenMarkerSql } from "../test/reopenMarkerSql.ts";

// In-memory record gateway (get/find/insert/update/delete), matching app/promotionPoll.test.ts.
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
        rows.push({ ...row });
        return row[pk];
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
        // The waiting_deps pass reads repo-lock state (issue #1316); no lock rows here.
        if (!rows && /"repo_locks"|"feature_runs"|"pull_requests"|__tracking/.test(sql)) return [];
        if (!rows) throw new Error(`memData.open().query: unsupported statement: ${sql}`);
        return rows;
      },
      exec: async (sql: string, params: any[] = []) => {
        // The waiting_deps pass parks/takes back a PR run's repo-lock hold (issue #1316); no lock rows here.
        if (/"repo_locks"/.test(sql)) return { changed: 0 };
        const res = memStatusCas(stores, sql, params);
        if (!res) throw new Error(`memData.open().exec: unsupported statement: ${sql}`);
        return res;
      },
    }),
  } as any as DataLayer;
  return { data, stores };
}

// Records every message the poller publishes so a test can assert the exact escape.
function recordingEngine(): { engine: EngineClient; messages: any[] } {
  const messages: any[] = [];
  const engine = {
    async publishMessage(msg: any) {
      messages.push(msg);
    },
  } as any as EngineClient;
  return { engine, messages };
}

// A token-transport GitHub stub. Serves `GET /repos/{repo}/pulls/{n}` from a per-number liveness
// map so `fetchPrState` (→ `classifyPrLiveness`) reads "merged" / "closed" / "open".
type Live = "merged" | "closed" | "open";
function githubFetch(states: Map<number, Live>) {
  return (url: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const json = (obj: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } }));
    const m = u.pathname.match(/\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      const live = states.get(n) ?? "open";
      return json({
        merged: live === "merged",
        merged_at: live === "merged" ? "2026-08-20T02:35:42Z" : null,
        state: live === "open" ? "open" : "closed",
        mergeable_state: live === "open" ? "clean" : "unknown",
        draft: false,
        head: { sha: "deadbeef" },
      });
    }
    if (/\/repos\/[^/]+\/[^/]+\/contents\//.test(u.pathname)) return json({ message: "Not Found" }, 404);
    return Promise.resolve(new Response(`unexpected ${u.pathname}`, { status: 500 }));
  };
}

async function withGithub<T>(states: Map<number, Live>, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = githubFetch(states) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function prRow(prKey: string, number: number, status: string) {
  const ts = "2026-08-20T00:00:00Z";
  return {
    pr_key: prKey,
    repo: "o/r",
    number,
    url: `https://github.com/o/r/pull/${number}`,
    title: "t",
    status,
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

// Every merge-stage durable wait, with the escape message its parked catch subscribes to. The
// escape differs per wait because each subscribes to a different message — the whole point of the
// shared pre-check is to publish the RIGHT one so it correlates instead of being dropped.
const CASES: { status: string; merged: string; closed: string }[] = [
  // wait-deps subscribes only `deps-cleared` (→ arm-merge → wait-mergeable, where block 2 converges).
  { status: "waiting_deps", merged: "deps-cleared", closed: "deps-cleared" },
  // wait-mergeable subscribes `merge-ready` (→ gw-mergeable → attempt-merge terminal short-circuits).
  { status: "waiting_merge", merged: "merge-ready", closed: "merge-ready" },
  // waiting_lane is an app hold that leaves the process on wait-mergeable → also `merge-ready`.
  { status: "waiting_lane", merged: "merge-ready", closed: "merge-ready" },
  // wait-landed subscribes `merge-landed` (→ mark-merged) and `merge-evicted` (→ arm-merge). A
  // merged queue PR lands; a closed one can never land, so re-arm and let block 2 abandon it.
  { status: "queued", merged: "merge-landed", closed: "merge-evicted" },
];

for (const c of CASES) {
  for (const live of ["merged", "closed"] as const) {
    test(`out-of-band ${live} PR at ${c.status} converges via ${live === "merged" ? c.merged : c.closed}`, async () => {
      const { data, stores } = memData();
      const { engine, messages } = recordingEngine();
      stores["pull_requests"] = [prRow("o/r#100", 100, c.status)];
      // A declared dependency that has NOT merged — the exact condition that wedged `waiting_deps`:
      // the deps loop would never clear, so ONLY the PR's own terminal state can converge it.
      stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];

      await withGithub(new Map<number, Live>([[100, live], [200, "open"]]), () =>
        pollMerges(data, engine, "tok"),
      );

      assertEquals(messages.length, 1, `expected exactly one escape message for ${c.status}/${live}`);
      const expected = live === "merged" ? c.merged : c.closed;
      assertEquals(messages[0].name, expected);
      assertEquals(messages[0].correlationKey, "o/r#100");
      if (expected === "merge-ready") assertEquals(messages[0].variables.mergeState, "ready");
      // Flipped onto the transient `merging` status so a slow pass can't double-signal.
      assertEquals(stores["pull_requests"][0].status, "merging");
    });
  }
}

// Negative guard: a still-OPEN `waiting_deps` PR whose declared dep is unmerged must NOT be forced
// terminal by the pre-check — it stays parked (no escape published), proving the pre-check fires
// only on a real out-of-band terminal transition and never drops a live PR.
test("still-open waiting_deps PR with an unmerged dep publishes nothing and stays parked", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "waiting_deps")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];

  await withGithub(new Map<number, Live>([[100, "open"], [200, "open"]]), () =>
    pollMerges(data, engine, "tok"),
  );

  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_deps");
});

// PR #935 review: a poll pass reads `queued`, then stalls on GitHub while the process's own landing
// timeout path completes `mark-merged` (status → `merged`). When the delayed pass resumes, its flip
// must NOT clobber the terminal `merged` with `merging` (no pass scans `merging`, so it would stick)
// nor publish a `merge-landed` whose subscription is gone. The flip is a compare-and-set on the
// status the pass read; a lost race skips the publish entirely.
// Asserted on `waiting_deps` (the flip is the one shared helper every merge-stage wait uses).
test("a delayed merge-stage poll never overwrites a concurrently-written terminal status", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "waiting_deps")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  const inner = githubFetch(new Map<number, Live>([[100, "merged"]]));
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  // While the poll awaits GitHub, the timeout path's `mark-merged` lands the terminal status.
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
    // Replace (not mutate) the row: a real DB read hands the pass a snapshot, not a live reference.
    stores["pull_requests"][0] = { ...stores["pull_requests"][0], status: "merged" };
    return inner(url, init);
  }) as typeof fetch;
  try {
    await pollMerges(data, engine, "tok");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assertEquals(messages.length, 0, "a lost race must not publish to a vanished subscription");
  assertEquals(stores["pull_requests"][0].status, "merged");
});

// The publish-failure revert is conditional too: it only undoes its OWN `merging`.
test("a failed publish reverts merging back to the read status", async () => {
  const { data, stores } = memData();
  const engine = {
    async publishMessage() {
      throw new Error("boom");
    },
  } as any as EngineClient;
  stores["pull_requests"] = [prRow("o/r#100", 100, "waiting_deps")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  await withGithub(new Map<number, Live>([[100, "merged"]]), () => pollMerges(data, engine, "tok").catch(() => {}));
  assertEquals(stores["pull_requests"][0].status, "waiting_deps");
});

// Controlled interleaving (#1007 review, round 6): an adoption adding an UNMERGED prerequisite under
// the PR's dependency lock while the poller evaluates `waiting_deps` must never let the poller clear
// the PR from the pre-addition set. The poller's read + `deps-cleared` publish serializes behind the
// same lock, so it sees the added blocker and holds the PR.
test("pollMerges never clears deps from a set a concurrent adoption is extending (#1007 round 6)", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "waiting_deps"), { ...prRow("o/r#200", 200, "merged") }];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  let release: () => void = () => {};
  const adoption = withDependencyLock("o/r#100", async () => {
    await new Promise<void>((r) => (release = r));
    stores["pr_dependencies"].push({ pr_key: "o/r#100", depends_on_key: "o/r#300", created_at: "t" });
  });
  await withGithub(new Map<number, Live>([[100, "open"], [300, "open"]]), async () => {
    const polling = pollMerges(data, engine, "tok");
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    release();
    await adoption;
    await polling;
  });
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "waiting_deps");
});

// PR https://github.com/nanobpm/nano-workforce/pull/1137 review: `pr.merge` writes `waiting_deps`
// before its job completes and the token opens the `wait-deps` subscription. If the dependency clears
// in that window, the poller must NOT publish `deps-cleared` (it would be dropped and the row flipped
// to the unscanned `merging`). It publishes only once the subscription is observed OPEN.
test("waiting_deps publishes deps-cleared only into an observed-open wait-deps subscription", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: "PI-1" }];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  let subscriptionOpen = false;
  const searches: any[] = [];
  const gh = githubFetch(new Map<number, Live>([[100, "open"], [200, "merged"]]));
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/message-subscriptions/search")) {
      searches.push(JSON.parse(String(init?.body)));
      const items = subscriptionOpen
        ? [{ messageName: "deps-cleared", correlationKey: "o/r#100", messageSubscriptionState: "CREATED" }]
        : [];
      return Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }));
    }
    return gh(url, init);
  };
  const run = async () => {
    const prev = globalThis.fetch;
    const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
    process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
    globalThis.fetch = fetchStub as typeof fetch;
    try {
      await pollMerges(data, engine, "tok", { restAddress: "http://engine.test/v2/" });
    } finally {
      globalThis.fetch = prev;
      if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
      else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    }
  };

  // Race window: the dependency merged, but attempt-merge has not completed yet (no subscription).
  await run();
  assertEquals(messages.length, 0, "no deps-cleared before the wait-deps subscription exists");
  assertEquals(stores["pull_requests"][0].status, "waiting_deps", "the row stays scannable");
  assertEquals(searches[0].filter.processInstanceKey, "PI-1");
  assertEquals(searches[0].filter.messageName, "deps-cleared");

  // The token reached wait-deps: the next pass publishes.
  subscriptionOpen = true;
  await run();
  assertEquals(messages.map((m) => m.name), ["deps-cleared"]);
  assertEquals(stores["pull_requests"][0].status, "merging");
});

// PR #1137 review: the observed-open guard applies to the out-of-band TERMINAL `deps-cleared` path too.
// A PR that merges after `pr.merge` wrote `waiting_deps` but before the token reached `wait-deps` must
// not publish into the missing subscription (dropped message → unscanned `merging`).
test("waiting_deps: the out-of-band terminal deps-cleared also waits for an observed-open subscription", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: "PI-1" }];
  // The dep is still OPEN: only the terminal path (dependency bypass) can clear this PR.
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  let subscriptionOpen = false;
  const gh = githubFetch(new Map<number, Live>([[100, "merged"], [200, "open"]]));
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/message-subscriptions/search")) {
      const items = subscriptionOpen
        ? [{ messageName: "deps-cleared", correlationKey: "o/r#100", messageSubscriptionState: "CREATED" }]
        : [];
      return Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }));
    }
    return gh(url, init);
  };
  const run = async () => {
    const prev = globalThis.fetch;
    const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
    process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
    globalThis.fetch = fetchStub as typeof fetch;
    try {
      await pollMerges(data, engine, "tok", { restAddress: "http://engine.test/v2/" });
    } finally {
      globalThis.fetch = prev;
      if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
      else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    }
  };
  await run();
  assertEquals(messages.length, 0, "no terminal deps-cleared before the wait-deps subscription exists");
  assertEquals(stores["pull_requests"][0].status, "waiting_deps");
  subscriptionOpen = true;
  await run();
  // Terminal path still bypasses the (open) dependency.
  assertEquals(messages.map((m) => m.name), ["deps-cleared"]);
  assertEquals(stores["pull_requests"][0].status, "merging");
});

// PR #1137 review: a queued PR whose recorded dependency is still open is dequeued and re-armed.
test("queued PR with a still-open dependency is dequeued and re-armed via merge-evicted", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "queued"), prRow("o/r#200", 200, "converging")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  const graphql: string[] = [];
  const gh = githubFetch(new Map<number, Live>([[100, "open"], [200, "open"]]));
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/graphql")) {
      const q = String(JSON.parse(String(init?.body)).query);
      graphql.push(q);
      const body = q.includes("dequeuePullRequest")
        ? { data: { dequeuePullRequest: { clientMutationId: null } } }
        : q.includes("mergeQueueEntry")
          ? { data: { repository: { mergeQueue: { id: "MQ" }, pullRequest: { mergeQueueEntry: { id: "E" } } } } }
          : { data: { repository: { pullRequest: { id: "PR_100", autoMergeRequest: null } } } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }
    return gh(url, init);
  };
  const prev = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = fetchStub as typeof fetch;
  try {
    await pollMerges(data, engine, "tok");
  } finally {
    globalThis.fetch = prev;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assert(graphql.some((q) => q.includes("dequeuePullRequest")), "the PR is pulled from the merge queue");
  assertEquals(messages.map((m) => m.name), ["merge-evicted"]);
  assertEquals(stores["pull_requests"][0].status, "merging");
});

// PR #1137 review: a REFUSED native dequeue (false) while the PR is still enrolled is not an eviction.
test("queued PR: a refused dequeue does not publish merge-evicted while the PR is still queued", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "queued"), prRow("o/r#200", 200, "converging")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  const gh = githubFetch(new Map<number, Live>([[100, "open"], [200, "open"]]));
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/graphql")) {
      const q = String(JSON.parse(String(init?.body)).query);
      const body = q.includes("dequeuePullRequest")
        ? { errors: [{ message: "refused" }] }
        : q.includes("mergeQueueEntry")
          ? { data: { repository: { mergeQueue: { id: "MQ" }, pullRequest: { mergeQueueEntry: { id: "E" } } } } }
          : { data: { repository: { pullRequest: { id: "PR_100", autoMergeRequest: null } } } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }
    return gh(url, init);
  };
  const prev = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = fetchStub as typeof fetch;
  try {
    await pollMerges(data, engine, "tok");
  } finally {
    globalThis.fetch = prev;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assertEquals(messages.length, 0, "no merge-evicted on a refused dequeue");
  assertEquals(stores["pull_requests"][0].status, "queued");
});

// PR #1137 review: `pr.merge` writes `queued` before the token reaches `wait-landed`; a late
// dependency must not dequeue + flip into a missing `merge-evicted` subscription.
test("queued PR with a late dependency waits for an observed-open merge-evicted subscription", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "queued"), process_key: "PI-1" }, prRow("o/r#200", 200, "converging")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  let subscriptionOpen = false;
  const graphql: string[] = [];
  const searches: { filter: Record<string, string> }[] = [];
  const gh = githubFetch(new Map<number, Live>([[100, "open"], [200, "open"]]));
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/message-subscriptions/search")) {
      searches.push(JSON.parse(String(init?.body)));
      const items = subscriptionOpen
        ? [{ messageName: "merge-evicted", correlationKey: "o/r#100", messageSubscriptionState: "CREATED" }]
        : [];
      return Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }));
    }
    if (String(url).endsWith("/graphql")) {
      const q = String(JSON.parse(String(init?.body)).query);
      graphql.push(q);
      const body = q.includes("dequeuePullRequest")
        ? { data: { dequeuePullRequest: { clientMutationId: null } } }
        : q.includes("mergeQueueEntry")
          ? { data: { repository: { mergeQueue: { id: "MQ" }, pullRequest: { mergeQueueEntry: { id: "E" } } } } }
          : { data: { repository: { pullRequest: { id: "PR_100", autoMergeRequest: null } } } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }
    return gh(url, init);
  };
  const run = async () => {
    const prev = globalThis.fetch;
    const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
    process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
    globalThis.fetch = fetchStub as typeof fetch;
    try {
      await pollMerges(data, engine, "tok", { restAddress: "http://engine.test/v2/" });
    } finally {
      globalThis.fetch = prev;
      if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
      else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    }
  };
  await run();
  assertEquals(messages.length, 0, "no merge-evicted before the wait-landed subscription exists");
  assert(!graphql.some((q) => q.includes("dequeuePullRequest")), "not dequeued before the subscription is open");
  assertEquals(stores["pull_requests"][0].status, "queued");
  assertEquals(searches.at(-1)?.filter.messageName, "merge-evicted");
  assertEquals(searches.at(-1)?.filter.processInstanceKey, "PI-1");
  subscriptionOpen = true;
  await run();
  assert(graphql.some((q) => q.includes("dequeuePullRequest")));
  assertEquals(messages.map((m) => m.name), ["merge-evicted"]);
  assertEquals(stores["pull_requests"][0].status, "merging");
});

test("queued PR whose dependencies merged is left queued (no dequeue)", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "queued"), prRow("o/r#200", 200, "merged")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  await withGithub(new Map<number, Live>([[100, "open"], [200, "merged"]]), () => pollMerges(data, engine, "tok"));
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"][0].status, "queued");
});

// PR #1314 review: a HELD run whose enqueue ack timed out sits `escalated` with an outstanding ledger
// entry — the queue entry must still be withdrawn (and pending auto-merge disarmed), with no engine
// wake-up, even though the row is not `queued`.
test("held escalated PR with an outstanding queue entry is withdrawn without waking the engine", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "escalated"), merge_requested: 0 }];
  stores["merges"] = [{ id: 1, pr_key: "o/r#100", outcome: "enqueue-posted", at: "2026-12-01T00:00:00Z" }];
  const graphql: string[] = [];
  const gh = githubFetch(new Map<number, Live>([[100, "open"]]));
  let armed = true;
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/graphql")) {
      const q = String(JSON.parse(String(init?.body)).query);
      graphql.push(q);
      if (q.includes("disablePullRequestAutoMerge")) armed = false;
      const body = q.includes("dequeuePullRequest") || q.includes("disablePullRequestAutoMerge")
        ? { data: { ok: { clientMutationId: null } } }
        : { data: { repository: { pullRequest: { id: "PR_100", autoMergeRequest: armed ? { enabledAt: "t" } : null } } } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }
    return gh(url, init);
  };
  const prev = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = fetchStub as typeof fetch;
  try {
    await pollMerges(data, engine, "tok");
  } finally {
    globalThis.fetch = prev;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assert(graphql.some((q) => q.includes("disablePullRequestAutoMerge")), "pending auto-merge disarmed");
  assert(graphql.some((q) => q.includes("dequeuePullRequest")), "queue entry withdrawn");
  assertEquals(messages.length, 0, "no engine wake-up for a non-queued row");
  assert((stores["merges"] ?? []).some((r: any) => String(r.outcome).includes("dequeued") || r.outcome === "dequeued"), "withdrawal recorded");
});

// PR #1400 review: a dependency-wait timeout can close `wait-deps` AFTER a pass observed it open but
// BEFORE that pass publishes. The subscription is re-checked inside the dependency lock (which the
// timeout's `restoreDepsWaitAfterTimeout` also holds), so the delayed publication is suppressed and
// the row stays `waiting_deps` for the next pass instead of stranding at `merging`.
test("waiting_deps: a subscription closed by a deps timeout after the outer check suppresses the publish", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: "PI-1" }];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  let searches = 0;
  const gh = githubFetch(new Map<number, Live>([[100, "open"], [200, "merged"]]));
  const fetchStub = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (String(url).endsWith("/message-subscriptions/search")) {
      searches += 1;
      // Open on the outer check only; the timer then fires and the token leaves `wait-deps`.
      const items =
        searches === 1 ? [{ messageName: "deps-cleared", correlationKey: "o/r#100", messageSubscriptionState: "CREATED" }] : [];
      return Promise.resolve(new Response(JSON.stringify({ items }), { status: 200 }));
    }
    return gh(url, init);
  };
  const prev = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = fetchStub as typeof fetch;
  try {
    await pollMerges(data, engine, "tok", { restAddress: "http://engine.test/v2/" });
  } finally {
    globalThis.fetch = prev;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
  assert(searches >= 2, "the subscription is re-checked inside the dependency lock");
  assertEquals(messages.length, 0, "no deps-cleared into a closed subscription");
  assertEquals(stores["pull_requests"][0].status, "waiting_deps", "the row stays scannable");
});

// Issue #1257 (PR #1673 review): the reopen marker must be read from the FRESH tracking row, and the
// wave gate must not abandon a closed PR a live owner is still waiting to reopen.
function trackedData(row: Record<string, unknown> | undefined) {
  const tbl = { get: async () => row, update: async () => {} };
  const rows = row ? [row as { pr_key: string }] : [];
  const open = () => ({ exec: async (sql: string, params: unknown[]) => execReopenMarkerSql(rows, sql, params) ?? { changed: 0 } });
  return { table: () => tbl, open } as any as DataLayer;
}
const nwfClosedRow = (marker: string | null, derived = "waiting_merge") => ({
  pr_key: "o/r#7",
  repo: "o/r",
  number: 7,
  status: "waiting_merge",
  derived_status: derived,
  fresh_head_run_head: marker,
});

test("advanceIfTerminalOutOfBand: a stale scan marker released since the scan never reopens the PR", async () => {
  const { engine } = recordingEngine();
  let reopened = 0;
  const scan = nwfClosedRow(reopenClosedMarker("h1"));
  await advanceIfTerminalOutOfBand(trackedData(nwfClosedRow(null)), engine, scan, "t", { merged: false, state: "closed" } as any, async () => {
    reopened++;
    return true;
  }).catch(() => {});
  assertEquals(reopened, 0);
});

test("advanceIfTerminalOutOfBand: an intent-only marker never reopens a closed PR — PR #1673 review", async () => {
  const { engine } = recordingEngine();
  let reopened = 0;
  const row = nwfClosedRow("reopen-pending:h1");
  await advanceIfTerminalOutOfBand(trackedData(row), engine, row, "t", { merged: false, state: "closed" } as any, async () => {
    reopened++;
    return true;
  }).catch(() => {});
  assertEquals(reopened, 0);
});

test("advanceIfTerminalOutOfBand: a fresh live marker reopens the PR", async () => {
  const { engine } = recordingEngine();
  let reopened = 0;
  const row = nwfClosedRow(reopenClosedMarker("h1"));
  const advanced = await advanceIfTerminalOutOfBand(trackedData(row), engine, row, "t", { merged: false, state: "closed" } as any, async () => {
    reopened++;
    return true;
  });
  assertEquals([advanced, reopened], [true, 1]);
});

test("classifyWaveTarget: a closed PR whose live owner holds a reopen marker stays pending", async () => {
  const state = await withGithub(new Map([[7, "closed"]]), () =>
    classifyWaveTarget(trackedData(nwfClosedRow(reopenClosedMarker("h1"))), "o/r#7", "t"),
  );
  assertEquals(state, "pending");
});

test("classifyWaveTarget: a closed PR with no marker (or a terminal owner) is closed", async () => {
  const plain = await withGithub(new Map([[7, "closed"]]), () => classifyWaveTarget(trackedData(nwfClosedRow(null)), "o/r#7", "t"));
  const terminal = await withGithub(new Map([[7, "closed"]]), () =>
    classifyWaveTarget(trackedData(nwfClosedRow(reopenClosedMarker("h1"), "converged")), "o/r#7", "t"),
  );
  assert(plain === "closed" && terminal === "closed");
});

// Issue #1711: confirmed-close evidence in the SIDE slot (a replacement's draft-toggle marker holds the
// primary `fresh_head_run_head`) still keeps a closed PR pending and gets it reopened — never abandoned.
const toggleWithSideClose = () => ({ ...nwfClosedRow("toggle-converted:h2@3"), close_recovery_marker: reopenClosedMarker("h1") });

test("classifyWaveTarget: side-slot close evidence keeps a closed PR pending (issue #1711)", async () => {
  const state = await withGithub(new Map([[7, "closed"]]), () => classifyWaveTarget(trackedData(toggleWithSideClose()), "o/r#7", "t"));
  assertEquals(state, "pending");
});

test("advanceIfTerminalOutOfBand: side-slot confirmed-close evidence reopens the PR and keeps the toggle marker (issue #1711)", async () => {
  const { engine } = recordingEngine();
  let reopened = 0;
  const row = toggleWithSideClose();
  const advanced = await advanceIfTerminalOutOfBand(trackedData(row), engine, row, "t", { merged: false, state: "closed" } as any, async () => {
    reopened++;
    return true;
  });
  assertEquals([advanced, reopened], [true, 1]);
  assertEquals([row.fresh_head_run_head, row.close_recovery_marker], ["toggle-converted:h2@3", null]);
});

// PR #1770 review: a positive OPEN observation on ANY status settles stale side-slot close evidence, so it
// can never later authorise reopening a PR a person closed deliberately.
test("advanceIfTerminalOutOfBand: an OPEN PR settles stale side-slot close evidence (issue #1711)", async () => {
  const { engine } = recordingEngine();
  const row = { ...toggleWithSideClose(), status: "waiting_deps" };
  const advanced = await advanceIfTerminalOutOfBand(trackedData(row), engine, row, "t", { merged: false, state: "open" } as any);
  assertEquals([advanced, row.fresh_head_run_head, row.close_recovery_marker], [false, "toggle-converted:h2@3", null]);
});

// PR #1770 review: a resubmission that transfers the captured primary marker to the side slot (and
// replaces the owner) while the reopen is awaited must not leave confirmed evidence behind.
test("advanceIfTerminalOutOfBand: a marker relocated to the side slot mid-reopen is still settled (PR #1770 review)", async () => {
  const { engine } = recordingEngine();
  const row: any = nwfClosedRow(reopenClosedMarker("h1"));
  const advanced = await advanceIfTerminalOutOfBand(trackedData(row), engine, row, "t", { merged: false, state: "closed" } as any, async () => {
    row.close_recovery_marker = row.fresh_head_run_head;
    row.fresh_head_run_head = "toggle-converted:h2@3";
    row.process_key = "replacement";
    return true;
  });
  assertEquals([advanced, row.fresh_head_run_head, row.close_recovery_marker], [true, "toggle-converted:h2@3", null]);
});
