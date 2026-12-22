// Issue #1315: the repo-lock mode through the operation EDGE — `exclusive: true` seeds
// `lockMode: "exclusive"`, absent/false seeds the default `shared`, a non-boolean is a 400.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { resetDefaultBranchCache } from "../app/github.ts";
import { noopLog } from "../test/log.ts";
import { policySqlite } from "../test/policySqlite.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import startFeature, { parseExclusive } from "./startFeature.ts";

// ── in-memory github model (default branch = main, so `confirmDefaultBase` is required) ───────────
function githubFetch(repo: string) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    const method = (init?.method ?? "GET").toUpperCase();
    const path = u.pathname;
    const json = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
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
    },
    log: noopLog(),
  } as any as AppApi;
  return { app, started, tables };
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
const GATED_BASE = { baseBranch: "main", confirmDefaultBase: true } as const;

test("parseExclusive: absent/null ⇒ false, booleans pass through, anything else ⇒ null", () => {
  assertEquals(parseExclusive({}), false);
  assertEquals(parseExclusive({ exclusive: null }), false);
  assertEquals(parseExclusive({ exclusive: true }), true);
  assertEquals(parseExclusive({ exclusive: false }), false);
  assertEquals(parseExclusive({ exclusive: "true" }), null);
  assertEquals(parseExclusive({ exclusive: 1 }), null);
});

for (const [body, mode] of [[{ exclusive: true }, "exclusive"], [{ exclusive: false }, "shared"], [{}, "shared"]] as const) {
  test(`start feature ${JSON.stringify(body)} → 202 seeded lockMode=${mode}`, async () => {
    await withGithub(REPO, async () => {
      const { app, started } = makeApp();
      const res = (await startFeature(input({ issue: `${REPO}#577`, ...GATED_BASE, ...body }), app)) as any;
      assertEquals(res.status, 202);
      assertEquals(started[0].variables?.lockMode, mode);
    });
  });
}

test("start feature exclusive=\"yes\" → 400, nothing started", async () => {
  await withGithub(REPO, async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input({ issue: `${REPO}#577`, ...GATED_BASE, exclusive: "yes" }), app)) as any;
    assertEquals(res.status, 400);
    assertEquals(res.body.error, "exclusive must be a boolean");
    assertEquals(started.length, 0);
  });
});

// Issue #1666: a refused start (its PR run still in flight) created nothing — 409 Conflict, not a 500.
test("start feature whose PR run is still in flight → 409 Conflict, nothing started", async () => {
  await withGithub(REPO, async () => {
    const { app, started, tables } = makeApp();
    tables.set("feature_runs", [{ feature_key: `${REPO}#577`, status: "converging", process_key: "PI-OLD", pr_key: `${REPO}#900`, base_branch: "main" }]);
    tables.set("pull_requests", [{ pr_key: `${REPO}#900`, status: "waiting_merge", process_key: "PI-PR" }]);
    const res = (await startFeature(input({ issue: `${REPO}#577`, ...GATED_BASE }), app)) as any;
    assertEquals(res.status, 409);
    assertEquals(/still in flight/.test(res.body.error), true);
    assertEquals(started.length, 0);
  });
});
