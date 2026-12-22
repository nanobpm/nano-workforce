// Issue #1489: a merge loop parked at `wait-deps` must be woken once its dependencies are satisfied,
// even when its read-model row dropped out of the `waiting_deps` scan (a transient GitHub read
// failure) or is missing entirely. The engine-side reconcile derives waiters from the engine's open
// `deps-cleared` subscriptions, not from the read model.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { memStatusCas } from "../test/memStatusCas.ts";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { pollMerges } from "./mergeStage.ts";
import { openDepsWaitSubscriptions } from "./overlapOrdering.ts";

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
      // The repo-lock reacquire fence (issue #1364 review) re-reads the row's stage + owner by pr_key.
      query: async (sql: string, params: any[] = []) => {
        if (sql.includes(`SELECT "status", "process_key" FROM "pull_requests" WHERE "pr_key" = ?`))
          return (stores["pull_requests"] ?? [])
            .filter((r) => r.pr_key === params[0])
            .map((r) => ({ status: r.status, process_key: r.process_key }));
        // The park eligibility probe: report this PR's shared held lock rows (issue #1364 review).
        if (sql.includes(`SELECT COUNT(*) AS "n" FROM "repo_locks"`) && sql.includes(`"mode" = 'shared' AND "state" IN ('held','queued')`))
          return [{ n: (stores["repo_locks"] ?? []).filter((r) => r.run_key === params[1] && r.mode === "shared" && r.state === "held").length }];
        return [];
      },
      exec: async (sql: string, params: any[] = []) => {
        if (sql.includes(`UPDATE "repo_locks" SET "state" = 'parked'`)) {
          let changed = 0;
          for (const r of stores["repo_locks"] ?? [])
            if (r.run_key === params[1] && r.mode === "shared" && r.state === "held") {
              r.state = "parked";
              changed++;
            }
          return { changed };
        }
        // Other repo-lock writes (the reacquire's re-queue of a parked row): nothing parked here.
        if (sql.includes(`UPDATE "repo_locks"`)) return { changed: 0 };
        if (sql.includes("SET process_key = ?") && sql.includes("COALESCE(CAST(process_key AS TEXT), '') = ?")) {
          let changed = 0;
          for (const r of stores["pull_requests"] ?? []) {
            const owner = r.process_key == null ? "" : String(r.process_key);
            if (r.pr_key === params[4] && r.status === params[5] && owner === params[6]) {
              r.process_key = params[0];
              r.updated_at = params[1];
              r.converged_at ??= params[2];
              if (params[3] != null) r.abandon_token = params[3];
              changed++;
            }
          }
          return { changed };
        }
        const res = memStatusCas(stores, sql, params);
        if (!res) throw new Error(`unsupported statement: ${sql}`);
        return res;
      },
    }),
  } as any as DataLayer;
  return { data, stores };
}

function prRow(prKey: string, number: number, status: string) {
  return {
    pr_key: prKey,
    repo: "o/r",
    number,
    url: `https://github.com/o/r/pull/${number}`,
    title: "t",
    status,
    current_round: 0,
    process_key: "PI-1",
    waiting_since: null,
  };
}

type Live = "merged" | "open";

/** Engine + GitHub stub: one open `deps-cleared` subscription for o/r#100 on PI-1. `failing` PR
 * numbers answer 500 (a transient GitHub read failure). */
function stub(
  states: Map<number, Live>,
  failing: Set<number>,
  abandonVar: "ok" | "fail" | "absent" = "ok",
  instanceStates: Record<string, string> = { "PI-1": "ACTIVE" },
) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const json = (obj: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(obj), { status }));
    if (String(url).endsWith("/process-instances/search")) {
      const key = String(JSON.parse(String(init?.body)).filter?.processInstanceKey);
      const state = instanceStates[key];
      if (state === "ERROR") return json({ message: "unavailable" }, 503);
      return json({ items: state ? [{ processInstanceKey: key, state }] : [] });
    }
    if (String(url).endsWith("/message-subscriptions/search")) {
      const filter = JSON.parse(String(init?.body)).filter ?? {};
      if (filter.correlationKey !== undefined && filter.correlationKey !== "o/r#100") return json({ items: [] });
      if (filter.processInstanceKey !== undefined && String(filter.processInstanceKey) !== "PI-1") return json({ items: [] });
      return json({
        items: [
          { processInstanceKey: "PI-1", messageName: "deps-cleared", correlationKey: "o/r#100", messageSubscriptionState: "CREATED" },
        ],
      });
    }
    if (String(url).endsWith("/variables/search")) {
      if (abandonVar === "fail") return json({ message: "unavailable" }, 503);
      if (abandonVar === "absent") return json({ items: [] });
      const value = JSON.stringify("https://example.com/app/api/hooks/abandon?token=orig-tok");
      return json({ items: [{ name: "abandonUrl", value }] });
    }
    const u = new URL(String(url));
    const m = u.pathname.match(/\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/);
    if (m) {
      const n = Number(m[1]);
      if (failing.has(n)) return json({ message: "i/o timeout" }, 500);
      const live = states.get(n) ?? "open";
      return json({
        merged: live === "merged",
        merged_at: live === "merged" ? "2026-08-20T02:35:42Z" : null,
        state: live === "open" ? "open" : "closed",
        mergeable_state: "clean",
        draft: false,
        head: { sha: "deadbeef" },
      });
    }
    return json({ message: "Not Found" }, 404);
  };
}

async function pass(data: DataLayer, engine: EngineClient, fetchStub: typeof fetch) {
  const prev = globalThis.fetch;
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  globalThis.fetch = fetchStub;
  try {
    await pollMerges(data, engine, "tok", { restAddress: "http://engine.test/v2/" });
  } finally {
    globalThis.fetch = prev;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
  }
}

function recordingEngine() {
  const messages: any[] = [];
  const engine = {
    async publishMessage(msg: any) {
      messages.push(msg);
    },
  } as any as EngineClient;
  return { engine, messages };
}

test("a waiter with no remaining dependency rows and no read-model row is woken by the reconcile", async () => {
  const { data } = memData();
  const { engine, messages } = recordingEngine();
  await pass(data, engine, stub(new Map(), new Set()) as typeof fetch);
  assertEquals(
    messages.filter((m) => m.name === "deps-cleared").map((m) => m.correlationKey),
    ["o/r#100"],
  );
});

test("a waiting_deps row with no pr_dependencies rows is woken on the next pass (#1489 ada#116 shape)", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "waiting_deps")];
  await pass(data, engine, stub(new Map(), new Set()) as typeof fetch);
  assertEquals(
    messages.filter((m) => m.name === "deps-cleared").map((m) => m.correlationKey),
    ["o/r#100"],
  );
  assertEquals(stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100")?.status, "merging");
});

test("a waiter whose row left waiting_deps is woken once its last dependency merged", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  // The row was mis-staged out of the `waiting_deps` scan while the token sat at `wait-deps`.
  stores["pull_requests"] = [prRow("o/r#100", 100, "merging")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  const states = new Map<number, Live>([[200, "open"]]);
  await pass(data, engine, stub(states, new Set()) as typeof fetch);
  assertEquals(messages.length, 0, "dependency still open: no wake");
  states.set(200, "merged");
  await pass(data, engine, stub(states, new Set()) as typeof fetch);
  assertEquals(messages.map((m) => m.name), ["deps-cleared"]);
});

test("a mis-staged live waiter parks its shared hold while a dependency is pending (#1364 review)", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "merging")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  stores["repo_locks"] = [{ repo: "o/r", run_key: "o/r#100", mode: "shared", state: "held" }];
  await pass(data, engine, stub(new Map([[200, "open"]]), new Set()) as typeof fetch);
  assertEquals(messages.length, 0, "dependency still open: no wake");
  assertEquals(stores["repo_locks"][0].state, "parked", "a waiting merge loop must not keep a shared hold");
});

test("a mis-staged waiter whose row names another owner keeps its hold (owner fence, #1364 review)", async () => {
  const { data, stores } = memData();
  const { engine } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "merging"), process_key: "PI-OTHER" }];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  stores["repo_locks"] = [{ repo: "o/r", run_key: "o/r#100", mode: "shared", state: "held" }];
  await pass(data, engine, stub(new Map([[200, "open"]]), new Set(), "ok", { "PI-1": "ACTIVE", "PI-OTHER": "ACTIVE" }) as typeof fetch);
  assertEquals(stores["repo_locks"][0].state, "held");
});

test("a waiter whose own GitHub read fails as its last dependency merges is woken on the next pass", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [prRow("o/r#100", 100, "waiting_deps")];
  stores["pr_dependencies"] = [{ pr_key: "o/r#100", depends_on_key: "o/r#200", created_at: "t" }];
  const states = new Map<number, Live>([[200, "merged"]]);
  // The waiter's own read fails (and may keep failing); the engine reconcile wakes it in the same pass.
  await pass(data, engine, stub(states, new Set([100])) as typeof fetch);
  assertEquals(messages.filter((m) => m.name === "deps-cleared").length, 1);
});

for (const status of ["converging", "converged", "waiting_review", "reviewing", "escalated", "merged", "abandoned"]) {
  test(`a waiter whose row is at non-merge-stage status ${status} is never touched`, async () => {
    const { data, stores } = memData();
    const { engine, messages } = recordingEngine();
    stores["pull_requests"] = [prRow("o/r#100", 100, status)];
    await pass(data, engine, stub(new Map(), new Set()) as typeof fetch);
    assertEquals(messages.length, 0);
    assertEquals(stores["pull_requests"]?.[0]?.status, status);
  });
}

test("a missing row is restored (owned by the waiter) before the wake, so arm-merge re-arms the poller", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  await pass(data, engine, stub(new Map(), new Set()) as typeof fetch);
  assertEquals(messages.length, 1);
  const row = stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100");
  assertEquals([row?.repo, row?.number, row?.process_key, row?.status], ["o/r", 100, "PI-1", "merging"]);
  assertEquals(row?.abandon_token, "orig-tok", "the live instance's abandon token is preserved");
  // Merge-stage marker: autoMerge=false adoption (submitPrCritical) keys merge-stage on converged_at.
  assertEquals(typeof row?.converged_at === "string" && row.converged_at.length > 0, true, "converged_at restored");
  // arm-merge updates the existing row; the next pass's waiting_merge scan now sees it.
  await data.table("pull_requests", "pr_key").update("o/r#100", { status: "waiting_merge" });
  assertEquals((await data.table("pull_requests", "pr_key").find({ status: "waiting_merge" })).length, 1);
});

test("a missing row's restore is deferred while the instance's abandonUrl cannot be read", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  await pass(data, engine, stub(new Map(), new Set(), "fail") as typeof fetch);
  assertEquals(messages.length, 0);
  assertEquals(stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100"), undefined);
  await pass(data, engine, stub(new Map(), new Set(), "ok") as typeof fetch);
  assertEquals(messages.length, 1);
});

test("a missing row for an instance without abandonUrl is restored with a fresh token", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  await pass(data, engine, stub(new Map(), new Set(), "absent") as typeof fetch);
  assertEquals(messages.length, 1);
  const tok = stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100")?.abandon_token;
  assertEquals(typeof tok === "string" && tok.length > 0, true);
});

for (const processKey of [null, "PI-stale"]) {
  test(`a waiting_deps row with process_key ${processKey} is re-owned by the live waiter, woken, and stays owned through re-arm`, async () => {
    const { data, stores } = memData();
    const { engine, messages } = recordingEngine();
    // e.g. a row rebuilt by `ensurePr` (no process_key) or pointing at a retired instance.
    stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: processKey }];
    const fetchStub = stub(new Map(), new Set(), "ok", { "PI-1": "ACTIVE", "PI-stale": "TERMINATED" }) as typeof fetch;
    await pass(data, engine, fetchStub);
    assertEquals(
      messages.filter((m) => m.name === "deps-cleared").map((m) => m.correlationKey),
      ["o/r#100"],
    );
    const row = stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100");
    assertEquals([row?.process_key, row?.status], ["PI-1", "merging"]);
    assertEquals(typeof row?.converged_at === "string" && row.converged_at.length > 0, true, "converged_at stamped");
    // arm-merge updates only the status; the next waiting_merge pass must see the live owner and
    // must not start a convergence handoff (a null owner) or skip it as cancelled (a retired owner).
    await data.table("pull_requests", "pr_key").update("o/r#100", { status: "waiting_merge" });
    // `deps-cleared` correlated, so its subscription is gone on the next pass.
    const afterWake = ((url: string | URL | Request, init?: RequestInit) =>
      String(url).endsWith("/message-subscriptions/search")
        ? Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }))
        : fetchStub(url, init)) as typeof fetch;
    messages.length = 0;
    await pass(data, engine, afterWake);
    const after = stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100");
    assertEquals(after?.process_key, "PI-1");
    assertEquals(after?.status === "waiting_merge" || after?.status === "merging", true, `status ${after?.status}`);
    assertEquals(messages.filter((m) => m.name === "deps-cleared").length, 0);
  });
}

for (const [label, ownerState] of [
  ["still ACTIVE (a live owner)", "ACTIVE"],
  ["of unknown state", "ERROR"],
] as const) {
  test(`a merge-stage row whose different owner is ${label} is never re-owned or woken`, async () => {
    const { data, stores } = memData();
    const { engine, messages } = recordingEngine();
    stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: "PI-other" }];
    await pass(data, engine, stub(new Map(), new Set(), "ok", { "PI-1": "ACTIVE", "PI-other": ownerState }) as typeof fetch);
    assertEquals(messages.length, 0);
    const row = stores["pull_requests"]?.find((r) => r.pr_key === "o/r#100");
    assertEquals([row?.process_key, row?.status], ["PI-other", "waiting_deps"]);
  });
}

test("re-owning a merge-stage row restores the live instance's abandon token", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: null, abandon_token: "fresh-tok" }];
  await pass(data, engine, stub(new Map(), new Set()) as typeof fetch);
  assertEquals(messages.length, 1);
  assertEquals(stores["pull_requests"]?.[0]?.abandon_token, "orig-tok");
});

test("re-owning a merge-stage row is deferred while the live instance's abandonUrl cannot be read", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [{ ...prRow("o/r#100", 100, "waiting_deps"), process_key: null, abandon_token: "fresh-tok" }];
  await pass(data, engine, stub(new Map(), new Set(), "fail") as typeof fetch);
  assertEquals(messages.length, 0);
  assertEquals([stores["pull_requests"]?.[0]?.process_key, stores["pull_requests"]?.[0]?.abandon_token], [null, "fresh-tok"]);
});

test("a predecessor pending retirement is never re-adopted from a retired successor's row", async () => {
  const { data, stores } = memData();
  const { engine, messages } = recordingEngine();
  stores["pull_requests"] = [
    { ...prRow("o/r#100", 100, "waiting_merge"), process_key: "PI-succ", retire_pending_key: "PI-1" },
  ];
  await pass(data, engine, stub(new Map(), new Set(), "ok", { "PI-1": "ACTIVE", "PI-succ": "TERMINATED" }) as typeof fetch);
  assertEquals(messages.filter((m) => m.name === "deps-cleared").length, 0);
  assertEquals(stores["pull_requests"]?.[0]?.process_key, "PI-succ");
});

/** A deps-cleared listing split over two pages: 100 items + endCursor "c1", then a short page.
 * `secondPage` controls the second listing read; every other request is delegated to `inner`. */
function paged(inner: typeof fetch, secondPage: "ok" | "500" | "throw"): typeof fetch {
  const sub = (n: number) => ({
    processInstanceKey: n === 100 ? "PI-1" : `PI-${n}`,
    messageName: "deps-cleared",
    correlationKey: `o/r#${n}`,
    messageSubscriptionState: "CREATED",
  });
  return ((url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/message-subscriptions/search")) {
      const body = JSON.parse(String(init?.body));
      const filter = body.filter ?? {};
      if (filter.correlationKey === undefined && filter.processInstanceKey === undefined) {
        const json = (obj: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(obj), { status }));
        if (body.page?.after === undefined) {
          return json({ items: Array.from({ length: 100 }, (_, i) => sub(i + 100)), page: { endCursor: "c1" } });
        }
        if (body.page.after !== "c1") return json({ message: "bad cursor" }, 400);
        if (secondPage === "throw") return Promise.reject(new Error("socket hang up"));
        if (secondPage === "500") return json({ message: "unavailable" }, 500);
        return json({ items: [sub(200), sub(201)], page: { endCursor: "c2" } });
      }
    }
    return inner(url, init);
  }) as typeof fetch;
}

async function withFetch<T>(f: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const prev = globalThis.fetch;
  globalThis.fetch = f;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
}

test("openDepsWaitSubscriptions returns every subscription across two pages", async () => {
  const notFound = (() => Promise.resolve(new Response("{}", { status: 404 }))) as typeof fetch;
  const subs = await withFetch(paged(notFound, "ok"), () => openDepsWaitSubscriptions("http://engine.test/v2", {}));
  assertEquals(subs?.length, 102);
  assertEquals(subs?.map((s) => s.prKey), [
    ...Array.from({ length: 100 }, (_, i) => `o/r#${i + 100}`),
    "o/r#200",
    "o/r#201",
  ]);
});

for (const failure of ["500", "throw"] as const) {
  test(`a second-page listing failure (${failure}) returns null and the reconcile publishes nothing`, async () => {
    const notFound = (() => Promise.resolve(new Response("{}", { status: 404 }))) as typeof fetch;
    const subs = await withFetch(paged(notFound, failure), () =>
      openDepsWaitSubscriptions("http://engine.test/v2", {}),
    );
    assertEquals(subs, null);
    const { data } = memData();
    const { engine, messages } = recordingEngine();
    await pass(data, engine, paged(stub(new Map(), new Set()) as typeof fetch, failure));
    assertEquals(messages.filter((m) => m.name === "deps-cleared"), []);
  });
}
