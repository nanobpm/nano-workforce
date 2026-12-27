// Tests for GET /app/api/github-usage → operation `getGithubUsage` (issue #1345).
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { githubUsageDb } from "../test/githubUsageDb.ts";
import { noopLog } from "../test/log.ts";
import handler from "./getGithubUsage.ts";

function app(): AppApi {
  const db = githubUsageDb();
  db.run("INSERT INTO github_rate_samples (pool, sampled_at, rate_limit, used, remaining, reset_at) VALUES ('graphql', ?, 5000, 10, 4990, ?)", [
    new Date(Date.now() - 2 * 3_600_000).toISOString(),
    new Date(Date.now() + 3_600_000).toISOString(),
  ]);
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(query: Record<string, string>) {
  return {
    req: { method: "GET", path: "/app/api/github-usage", query: new URLSearchParams(query), headers: new Headers(), text: async () => "" } as never,
    params: {},
    query,
    body: undefined,
  };
}

type Res = { status: number; body: { since?: string; source?: string; pool?: string; coverage?: { sampledMinutes: number } } };

test("getGithubUsage returns the 24h graphql summary by default, with coverage", async () => {
  const res = (await handler(input({}) as never, app())) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.since, "24h");
  assertEquals(res.body.source, "raw");
  assertEquals(res.body.pool, "graphql");
  assertEquals((res.body.coverage?.sampledMinutes ?? 0) >= 119, true);
});

test("getGithubUsage reads the hourly rollup for 7d and takes a pool", async () => {
  const res = (await handler(input({ since: "7d", pool: "core" }) as never, app())) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.source, "hourly");
  assertEquals(res.body.pool, "core");
});

test("getGithubUsage rejects an unknown range", async () => {
  const res = (await handler(input({ since: "1y" }) as never, app())) as Res;
  assertEquals(res.status, 400);
});
