// Tests for POST /app/api/agentic/github-usage → operation `ingestGithubAgentCalls` (issue #1345): auth
// required, the contract shape validated, and a bad record rejected without breaking the batch.
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { githubUsageDb } from "../test/githubUsageDb.ts";
import { noopLog } from "../test/log.ts";

// The secret is read at module load (like every guarded operation), so set it before importing.
process.env.NANO_AGENTIC_SECRET = "s3cret-ingest";
const { default: handler, ingestSecret } = await import("./ingestGithubAgentCalls.ts");

function app(db: SqliteDb): AppApi {
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(body: unknown, secret: string | null = "s3cret-ingest") {
  const headers = new Headers(secret === null ? {} : { "x-hook-secret": secret });
  return {
    req: { method: "POST", path: "/app/api/agentic/github-usage", query: new URLSearchParams(), headers, text: async () => JSON.stringify(body) } as never,
    params: {},
    query: {},
    body,
  };
}

const good = {
  ts: "2026-12-01T00:10:00.000Z",
  host: "merlin",
  worker: "w1",
  jobType: "senior:feature",
  jobKey: "123",
  repo: "o/r",
  command: "pr checks",
  pool: "graphql",
  exitCode: 0,
  rateLimited: false,
  durationMs: 250,
  cost: 1,
};

type Res = { status: number; body: { accepted?: number; rejected?: { index: number; error: string }[]; error?: string } };

test("ingest requires the shared secret", async () => {
  const db = githubUsageDb();
  assertEquals(((await handler(input({ records: [good] }, null) as never, app(db))) as Res).status, 401);
  assertEquals(((await handler(input({ records: [good] }, "wrong") as never, app(db))) as Res).status, 401);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_calls")[0]?.n, 0);
});

test("ingest falls back to the hook secret when no agentic secret is set", () => {
  assertEquals(ingestSecret((k) => (k === "NANO_PR_WEBHOOK_SECRET" ? "hook" : null)), "hook");
  assertEquals(ingestSecret((k) => (k === "NANO_AGENTIC_SECRET" ? "agentic" : "hook")), "agentic");
  assertEquals(ingestSecret(() => null), "");
});

test("ingest rejects a body that is not a batch", async () => {
  const res = (await handler(input({ nope: 1 }) as never, app(githubUsageDb()))) as Res;
  assertEquals(res.status, 400);
});

test("ingest stores valid records and rejects bad ones by index without breaking the batch", async () => {
  const db = githubUsageDb();
  const res = (await handler(input({ records: [good, { ...good, command: "pr view 12 --repo o/r" }, { ...good, pool: 3 }, good] }) as never, app(db))) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.accepted, 2);
  assertEquals(
    res.body.rejected?.map((r) => r.index),
    [1, 2],
  );
  const rows = db.all<{ source: string; key: string; host: string; job_type: string; job_key: string; transport: string }>("SELECT * FROM github_calls");
  assertEquals(rows.length, 2);
  assertEquals([rows[0]?.source, rows[0]?.key, rows[0]?.host, rows[0]?.job_type, rows[0]?.job_key, rows[0]?.transport], ["agent", "pr checks", "merlin", "senior:feature", "123", "broker"]);
});

test("ingest answers 503 and stores nothing while another transaction holds the connection", async () => {
  const db = githubUsageDb();
  db.run("BEGIN");
  const res = (await handler(input({ records: [good] }) as never, app(db))) as Res;
  db.run("ROLLBACK");
  assertEquals(res.status, 503);
  assertEquals(db.all<{ n: number }>("SELECT COUNT(*) AS n FROM github_calls")[0]?.n, 0);
});

test("openapi: batch items are unconstrained so non-object records reach per-record validation", async () => {
  const { readFileSync } = await import("node:fs");
  const spec = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
  const block = spec.slice(spec.indexOf("    GithubAgentCallBatch:"), spec.indexOf("    GithubAgentCallRejection:"));
  assertEquals(/type: object\s+additionalProperties/.test(block.slice(block.indexOf("items:"))), false);
  const res = (await handler(input({ records: [good, null] }) as never, app(githubUsageDb()))) as Res;
  assertEquals(res.body.accepted, 1);
  assertEquals(res.body.rejected?.map((r) => r.index), [1]);
});
