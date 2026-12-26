// Issue #2024: the declared agent id (`X-Nano-Agent-Id`) through the real operation doors. It is
// recorded beside the verified submitter, never in its place, never changes an authorization result,
// and two identical starts that differ only in the header start ONE run (the first value wins).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { createLogger } from "@nanobpm/urban/runtime";
import { DECLARED_AGENT_HEADER } from "../app/declaredAgent.ts";
import { resetDefaultBranchCache } from "../app/github.ts";
import { declaredSubmitterOf, submitterOf } from "../app/identity.ts";
import { policySqlite } from "../test/policySqlite.ts";
import { withTrackingViews } from "../test/trackingViews.ts";
import cancelPrRun from "./cancelPrRun.ts";
import startFeature from "./startFeature.ts";

const REPO = "owner/repo";
const ISSUE = `${REPO}#2024`;

function githubFetch(repo: string) {
  return (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === `/repos/${repo}/issues/2024`) return Promise.resolve(json({ title: "Declared agent", body: "", labels: [] }));
    if (method === "GET" && path === `/repos/${repo}`) return Promise.resolve(json({ default_branch: "main" }));
    if (method === "GET" && path === `/repos/${repo}/collaborators/alice/permission`) return Promise.resolve(json({ permission: "write" }));
    if (method === "GET" && path === `/repos/${repo}/git/ref/heads/main`) return Promise.resolve(json({ ref: "refs/heads/main", object: { sha: "main-sha" } }));
    return Promise.resolve(new Response(`unexpected ${method} ${path}`, { status: 500 }));
  };
}

async function withGithub<T>(fn: () => Promise<T>): Promise<T> {
  const prevMode = process.env["NANO_PR_GITHUB_TRANSPORT"];
  const prevTok = process.env["GITHUB_TOKEN"];
  const prevFetch = globalThis.fetch;
  process.env["NANO_PR_GITHUB_TRANSPORT"] = "token";
  process.env["GITHUB_TOKEN"] = "tok";
  resetDefaultBranchCache();
  globalThis.fetch = githubFetch(REPO) as typeof fetch;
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

function makeApp() {
  const tables = new Map<string, Record<string, unknown>[]>();
  const logs: { level: string; msg: string }[] = [];
  const started: { variables?: Record<string, unknown> }[] = [];
  const sql = policySqlite();
  const table = (name: string, key: string) => {
    const rows =
      tables.get(name) ??
      (() => {
        const fresh: Record<string, unknown>[] = [];
        tables.set(name, fresh);
        return fresh;
      })();
    const match = (q: Record<string, unknown>) => (r: Record<string, unknown>) => Object.entries(q).every(([f, v]) => r[f] === v);
    return {
      get: (k: unknown) => Promise.resolve(rows.find((r) => r[key] === k) ?? null),
      find: (q: Record<string, unknown>) => Promise.resolve(rows.filter(match(q))),
      findOne: (q: Record<string, unknown>) => Promise.resolve(rows.find(match(q)) ?? null),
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
    data: { table: withTrackingViews(table), open: () => ({ exec: async () => ({ changed: 0 }), query: async () => [] }), source: sql.source },
    engine: {
      createInstance: (req: { variables?: Record<string, unknown> }) => {
        started.push(req);
        return Promise.resolve({ processInstanceKey: "PI-1" });
      },
      publishMessage: () => Promise.resolve({}),
    },
    log: createLogger((level: string, msg: string) => {
      logs.push({ level, msg });
    }),
  } as any as AppApi;
  return { app, started, logs };
}

function input(body: unknown, declared?: string, caller?: unknown) {
  const headers = new Headers(declared === undefined ? {} : { [DECLARED_AGENT_HEADER]: declared });
  return {
    req: { method: "POST", path: "/", query: new URLSearchParams(), headers, text: async () => "" } as any,
    params: {},
    query: {},
    body,
    ...(caller === undefined ? {} : { caller }),
  } as any;
}

const BODY = { issue: ISSUE, baseBranch: "main", confirmDefaultBase: true };
const run = { kind: "feature" as const, subjectKey: ISSUE };
const alice = { kind: "user" as const, username: "alice", login: "alice", roles: [], groups: [], claims: {} };

test("auth off: a submit with the header records declaredAgent and leaves submittedBy null", async () => {
  await withGithub(async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input(BODY, "nano-coder:release-steward"), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    assertEquals(declaredSubmitterOf(app.data, run), "nano-coder:release-steward");
    assertEquals(submitterOf(app.data, run), null);
    // A claim never becomes escalation ownership.
    assertEquals(started[0].variables?.escalationAssignee ?? null, null);
  });
});

test("auth off without the header: behaviour unchanged, no declared agent", async () => {
  await withGithub(async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input(BODY), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    assertEquals(declaredSubmitterOf(app.data, run), null);
    assertEquals(submitterOf(app.data, run), null);
  });
});

test("an invalid header is ignored with a warning and never fails the request", async () => {
  await withGithub(async () => {
    const { app, started, logs } = makeApp();
    const res = (await startFeature(input(BODY, "not a valid id!"), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    assertEquals(declaredSubmitterOf(app.data, run), null);
    assertEquals(logs.filter((l) => l.level === "warn" && l.msg.includes(DECLARED_AGENT_HEADER)).length, 1);
  });
});

test("auth on: both the verified submitter and the declared agent are recorded, separately", async () => {
  await withGithub(async () => {
    const { app, started } = makeApp();
    const res = (await startFeature(input(BODY, "nano-coder:sess-1a2b3c4d", alice), app)) as any;
    assertEquals(res.status, 202);
    assertEquals(started.length, 1);
    assertEquals(submitterOf(app.data, run), "alice");
    assertEquals(declaredSubmitterOf(app.data, run), "nano-coder:sess-1a2b3c4d");
    assertEquals(started[0].variables?.escalationAssignee, "alice");
  });
});

test("concurrent identical starts that differ only in the header start ONE run; the first value wins", async () => {
  await withGithub(async () => {
    const { app, started } = makeApp();
    const res = (await Promise.all([startFeature(input(BODY, "nano-coder:first"), app), startFeature(input(BODY, "nano-coder:second"), app)])) as any[];
    assertEquals(res.map((r) => r.status), [202, 202]);
    assertEquals(started.length, 1);
    assertEquals(declaredSubmitterOf(app.data, run), "nano-coder:first");
  });
});

test("auth on: a header claiming an operator or the steward gets the same 403 as no header", async () => {
  const { app } = makeApp();
  const body = { processInstanceKey: "PI-9" };
  const plain = (await cancelPrRun(input(body, undefined, alice), app)) as any;
  assertEquals(plain.status, 403);
  for (const claim of ["operator", "escalation-steward", "nano-coder:release-steward"]) {
    const claimed = (await cancelPrRun(input(body, claim, alice), app)) as any;
    assertEquals(claimed.status, 403, claim);
    assertEquals(claimed.body, plain.body, claim);
  }
});
