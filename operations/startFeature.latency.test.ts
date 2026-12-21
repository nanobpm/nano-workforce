// Issue #1723: start latency — every GitHub read happens ONCE and outside the per-repo lock, and one
// start request logs exactly ONE `feature run intake` line carrying the per-phase timings.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { resetDefaultBranchCache } from "../app/github.ts";
import { createLogger } from "@nanobpm/urban/runtime";
import { policySqlite } from "../test/policySqlite.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import startFeature from "./startFeature.ts";
import startFeatureBatch, { setBatchDeadlineMsForTest } from "./startFeatureBatch.ts";

// ── in-memory github model (default branch = main, so `confirmDefaultBase` is required) ───────────
const calls: string[] = [];
function githubFetch(repo: string) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname;
    calls.push(`${method} ${path}`);
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === `/repos/${repo}/issues/1723`) {
      return Promise.resolve(json({ title: "Speed up starts", body: "no deps", labels: [{ name: "size:large" }] }));
    }
    if (method === "GET" && path === `/repos/${repo}`) return Promise.resolve(json({ default_branch: "main" }));
    const refPrefix = `/repos/${repo}/git/ref/heads/`;
    if (method === "GET" && path.startsWith(refPrefix)) {
      const branch = decodeURIComponent(path.slice(refPrefix.length));
      if (branch !== "main" && branch !== "epic/integration") return Promise.resolve(new Response("Not Found", { status: 404 }));
      return Promise.resolve(json({ ref: `refs/heads/${branch}`, object: { sha: `${branch}-sha` } }));
    }
    return Promise.resolve(new Response(`unexpected ${method} ${path}`, { status: 500 }));
  };
}

async function withGithub<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "tok";
  resetDefaultBranchCache();
  globalThis.fetch = githubFetch(repo) as typeof fetch;
  try {
    return await fn();
  } finally {
    resetDefaultBranchCache();
    globalThis.fetch = prevFetch;
    if (prevMode === undefined) delete process.env["NANO_PR_GITHUB_TRANSPORT"];
    else process.env["NANO_PR_GITHUB_TRANSPORT"] = prevMode;
    if (prevTok === undefined) delete process.env["GITHUB_TOKEN"];
    else process.env["GITHUB_TOKEN"] = prevTok;
  }
}

// ── in-memory app (data + engine) ────────────────────────────────────────────
// `started` records each engine.createInstance call so a test can assert the run's seeded variables.
function makeApp() {
  const tables = new Map<string, Record<string, unknown>[]>();
  const logs: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
  const started: { processDefinitionId?: string; variables?: Record<string, unknown> }[] = [];
  const table = (name: string, key: string) => {
    const rows = tables.get(name) ?? (() => {
      const fresh: Record<string, unknown>[] = [];
      tables.set(name, fresh);
      return fresh;
    })();
    return {
      get: (k: unknown) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
      find: (q: Record<string, unknown>) =>
        Promise.resolve(rows.filter((r) => Object.entries(q).every(([f, v]) => r[f] === v))),
      findOne: (q: Record<string, unknown>) =>
        Promise.resolve(rows.find((r) => Object.entries(q).every(([f, v]) => r[f] === v)) ?? null),
      insert: (r: Record<string, unknown>) => {
        rows.push(r);
        return Promise.resolve(r);
      },
      update: (k: unknown, patch: Record<string, unknown>) => {
        const row = rows.find((r) => r[key] === k);
        if (row) Object.assign(row, patch);
        return Promise.resolve(row);
      },
      delete: (k: unknown) => {
        const i = rows.findIndex((r) => r[key] === k);
        if (i >= 0) rows.splice(i, 1);
        return Promise.resolve();
      },
    };
  };
  const app = {
    // `open()` is the raw-SQL seam (repo-lock admission); a no-op here.
    data: { table: withTrackingViews(table), open: () => ({ exec: async () => ({ changed: 0 }), query: async () => [] }), source: policySqlite().source },
    engine: {
      createInstance: (req: { processDefinitionId?: string; variables?: Record<string, unknown> }) => {
        started.push(req);
        return Promise.resolve({ processInstanceKey: "PI-F1" });
      },
      publishMessage: () => Promise.resolve({}),
    },
    log: createLogger((level: string, msg: string, fields?: Record<string, unknown>) => {
      logs.push({ level, msg, fields: fields ?? {} });
    }),
  } as any as AppApi;
  return { app, started, logs };
}

function input(body: unknown) {
  return {
    req: { method: "POST", path: "/", query: new URLSearchParams(), headers: new Headers(), text: async () => "" } as any,
    params: {},
    query: {},
    body,
  };
}

const REPO = "owner/repo";

test("one start request → ONE issue read, no in-lock label/title reads, ONE intake line with timings", async () => {
  await withGithub(REPO, async () => {
    calls.length = 0;
    const { app, started, logs } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true }), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    // The single prefetched read feeds the title, the size-label SLA and the dependency scan.
    assertEquals(calls.filter((c) => c.includes("/issues/")), [`GET /repos/${REPO}/issues/1723`]);
    assertEquals(started[0].variables?.agentSlaTimeout, "PT4H");
    const intakes = logs.filter((l) => l.msg === "feature run intake");
    assertEquals(intakes.length, 1);
    for (const k of ["githubReadsMs", "lockWaitMs", "admissionMs", "engineCreateMs", "totalMs"]) {
      assertEquals(typeof intakes[0].fields[k], "number", k);
    }
  });
});

test("omitted baseBranch → the default-branch lookup and the issue read both run before the lock", async () => {
  await withGithub(REPO, async () => {
    calls.length = 0;
    const { app, logs } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#1723` }), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(calls.filter((c) => c.includes("/issues/")).length, 1);
    assertEquals(logs.filter((l) => l.msg === "feature run intake").length, 1);
  });
});

test("a failed metadata read is NOT retried under the repo lock — defaults apply, ONE issue read", async () => {
  await withGithub(REPO, async () => {
    const ok = globalThis.fetch;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname.includes("/issues/")) {
        calls.push(`GET ${new URL(String(url)).pathname}`);
        return Promise.resolve(new Response("boom", { status: 502 }));
      }
      return ok(url, init);
    }) as typeof fetch;
    calls.length = 0;
    const { app, started } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true }), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    assertEquals(calls.filter((c) => c.includes("/issues/")).length, 1);
  });
});

// Issue #1736: an invalid base branch must fail fast — the 400 must not wait for a slow issue read.
test("an invalid base branch returns 400 without waiting for a slow issue read", async () => {
  await withGithub(REPO, async () => {
    const ok = globalThis.fetch;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      if (new URL(String(url)).pathname.includes("/issues/")) {
        return gate.then(() => new Response(JSON.stringify({ title: "t", body: "", labels: [] }), { status: 200 }));
      }
      return ok(url, init);
    }) as typeof fetch;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { app, started } = makeApp();
      const outcome = await Promise.race([
        startFeature(input({ issue: `${REPO}#1723`, baseBranch: "no-such-branch" }), app),
        new Promise((r) => {
          timer = setTimeout(() => r("timed-out"), 2000);
        }),
      ]);
      assertEquals((outcome as any)?.status, 400);
      assertEquals(started.length, 0);
    } finally {
      clearTimeout(timer);
      release();
    }
  });
});

// Issue #1731: a client/proxy replay of the SAME request while the first is in flight joins it —
// ONE start, ONE intake line, identical responses.
test("identical concurrent start requests coalesce into ONE start and ONE intake line", async () => {
  await withGithub(REPO, async () => {
    const { app, started, logs } = makeApp();
    const body = { issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true };
    const res = (await Promise.all(
      Array.from({ length: 6 }, (_, i) => startFeature(input(i % 2 ? { confirmDefaultBase: true, baseBranch: "main", issue: body.issue } : body), app)),
    )) as any[];
    assertEquals(res.map((r) => r.status), [202, 202, 202, 202, 202, 202]);
    assertEquals(started.length, 1);
    assertEquals(logs.filter((l) => l.msg === "feature run intake").length, 1);
    assertEquals(logs.filter((l) => l.msg === "feature run intake replay coalesced").length, 5);
  });
});

test("batch start dispatches each entry through startFeature with a per-entry outcome", async () => {
  await withGithub(REPO, async () => {
    const { app, started, logs } = makeApp();
    const res = (await startFeatureBatch(
      input({
        starts: [
          { issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true },
          { issue: "not an issue" },
          { issue: `${REPO}#1723`, converge: "true" },
        ],
      }),
      app,
    )) as any;
    assertEquals(res.status, 207);
    assertEquals(res.body.results.map((r: any) => [r.index, r.issue, r.status, r.ok]), [
      [0, `${REPO}#1723`, 202, true],
      [1, null, 400, false],
      [2, `${REPO}#1723`, 400, false],
    ]);
    assertEquals(started.length, 1);
    assertEquals(logs.filter((l) => l.msg === "feature run intake").length, 1);
    const empty = (await startFeatureBatch(input({ starts: [] }), app)) as any;
    assertEquals(empty.status, 400);
    const tooMany = (await startFeatureBatch(input({ starts: Array.from({ length: 51 }, () => ({ issue: `${REPO}#1723` })) }), app)) as any;
    assertEquals(tooMany.status, 400);
    assertEquals(started.length, 1);
  });
});

test("identical starts on two independent app instances each start once (no cross-app coalescing)", async () => {
  await withGithub(REPO, async () => {
    const a = makeApp();
    const b = makeApp();
    const body = { issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true };
    const res = (await Promise.all([startFeature(input(body), a.app), startFeature(input(body), b.app)])) as any[];
    assertEquals(res.map((r) => r.status), [202, 202]);
    assertEquals([a.started.length, b.started.length], [1, 1]);
  });
});

test("coalesced replay logs the canonical feature key, never the raw URL", async () => {
  await withGithub(REPO, async () => {
    const { app, logs } = makeApp();
    const body = { url: `https://github.com/${REPO}/issues/1723?secret=x#frag`, baseBranch: "main", confirmDefaultBase: true };
    await Promise.all([startFeature(input(body), app), startFeature(input(body), app)]);
    const replay = logs.find((l) => l.msg === "feature run intake replay coalesced");
    assertEquals(replay?.fields.featureKey, `${REPO}#1723`);
  });
});

test("batch start rejects a missing/wrong shared secret before dispatching anything", async () => {
  await withGithub(REPO, async () => {
    const prev = process.env["NANO_PR_WEBHOOK_SECRET"];
    process.env["NANO_PR_WEBHOOK_SECRET"] = "s3cret";
    try {
      const { app, started } = makeApp();
      const res = (await startFeatureBatch(input({ starts: [{ issue: `${REPO}#1723` }] }), app)) as any;
      assertEquals(res.status, 401);
      assertEquals(started.length, 0);
    } finally {
      if (prev === undefined) delete process.env["NANO_PR_WEBHOOK_SECRET"];
      else process.env["NANO_PR_WEBHOOK_SECRET"] = prev;
    }
  });
});

test("batch past its deadline reports every unattempted entry explicitly and dispatches none", async () => {
  await withGithub(REPO, async () => {
    const prev = setBatchDeadlineMsForTest(0);
    try {
      const { app, started } = makeApp();
      const res = (await startFeatureBatch(input({ starts: [{ issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true }] }), app)) as any;
      assertEquals(res.status, 207);
      assertEquals(res.body.results.map((r: any) => [r.issue, r.status, r.ok]), [[`${REPO}#1723`, 503, false]]);
      assertEquals(started.length, 0);
    } finally {
      setBatchDeadlineMsForTest(prev);
    }
  });
});

// PR #1772 review: batch entries bypass the typed single route, so each is checked against the canonical
// FeatureStart schema — a malformed entry is an indexed 400 and its valid sibling still starts.
test("batch entries are validated against FeatureStart per entry; valid siblings still start", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeatureBatch(
      input({ starts: [null, "owner/repo#1", { issue: `${REPO}#1723`, baseBranch: 42 }, { issue: `${REPO}#1723`, baseBranch: "main", confirmDefaultBase: true }] }),
      app,
    )) as any;
    assertEquals(res.status, 207);
    assertEquals(res.body.results.map((r: any) => [r.index, r.status]), [[0, 400], [1, 400], [2, 400], [3, 202]]);
    assertEquals(started.length, 1);
  });
});

test("the batch route leaves `starts` items unconstrained and declares the optional hookSecret", async () => {
  const { parseSpec } = await import("@nanobpm/urban/toolkit");
  const { readFileSync } = await import("node:fs");
  const doc: any = parseSpec(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8"));
  const op = doc.paths["/actions/start/feature-batch"].post;
  const items = op.requestBody.content["application/json"].schema.properties.starts.items;
  assertEquals(items.type, undefined);
  assertEquals(op.security, [{ hookSecret: [] }, {}]);
});
