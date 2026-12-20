// Tests for the compute-usage doors (issue #1557): getComputeSummary, getComputeBreakdown and
// getComputeStatus — range/dimension validation and the shared-secret guard.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { noopLog } from "../test/log.ts";
import breakdown from "./getComputeBreakdown.ts";
import guidance from "./getComputeGuidance.ts";
import status from "./getComputeStatus.ts";
import summary from "./getComputeSummary.ts";
import tests from "./getComputeTestEconomics.ts";

function app(): AppApi {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  type P = (string | number | null)[];
  const db = { exec: (s: string) => raw.exec(s), run: (s: string, p: unknown[] = []) => raw.prepare(s).run(...(p as P)), all: (s: string, p: unknown[] = []) => raw.prepare(s).all(...(p as P)) };
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(query: Record<string, string>, headers: Record<string, string> = {}) {
  return { req: { method: "GET", path: "/app/api/compute", query: new URLSearchParams(query), headers: new Headers(headers), text: async () => "" } as never, params: {}, query, body: undefined };
}

type Res = { status: number; body: Record<string, unknown> };

test("compute doors return 200 with the canonical read and reject unknown ranges/dimensions", async () => {
  const a = app();
  const s = (await summary(input({ since: "7d", repo: "o/r" }) as never, a)) as Res;
  assertEquals(s.status, 200);
  assertEquals(s.body.since, "7d");
  assertEquals(s.body.filters, { repo: "o/r" });
  const b = (await breakdown(input({ by: "worker" }) as never, a)) as Res;
  assertEquals(b.status, 200);
  assertEquals(b.body.by, "worker");
  assertEquals(((await status(input({}) as never, a)) as Res).status, 200);
  assertEquals(((await summary(input({ since: "1y" }) as never, a)) as Res).status, 400);
  assertEquals(((await breakdown(input({ by: "rawCommand" }) as never, a)) as Res).status, 400);
});

test("compute doors require the shared secret when one is set", async () => {
  const a = app();
  process.env.NANO_PR_WEBHOOK_SECRET = "s3";
  try {
    for (const h of [summary, breakdown, status, guidance, tests]) {
      assertEquals(((await h(input({ repo: "o/r" }) as never, a)) as Res).status, 401);
      assertEquals(((await h(input({ repo: "o/r" }, { "x-hook-secret": "s3" }) as never, a)) as Res).status, 200);
    }
  } finally {
    delete process.env.NANO_PR_WEBHOOK_SECRET;
  }
});

test("getComputeGuidance requires an owner/name repo and returns a versioned profile", async () => {
  const a = app();
  assertEquals(((await guidance(input({}) as never, a)) as Res).status, 400);
  assertEquals(((await guidance(input({ repo: "../etc" }) as never, a)) as Res).status, 400);
  const g = (await guidance(input({ repo: "o/r" }) as never, a)) as Res;
  assertEquals(g.status, 200);
  assertEquals(g.body.repo, "o/r");
  assertEquals(g.body.version, 1);
  assertEquals(g.body.comparisons, []);
});

test("getComputeTestEconomics validates the range and returns the canonical read with the filters", async () => {
  const a = app();
  assertEquals(((await tests(input({ since: "1y" }) as never, a)) as Res).status, 400);
  const r = (await tests(input({ since: "90d", repo: "o/r" }) as never, a)) as Res;
  assertEquals(r.status, 200);
  assertEquals(r.body.since, "90d");
  assertEquals(r.body.filters, { repo: "o/r" });
  assertEquals(r.body.repos, []);
});
