// Tests for the listComputeExecutions door (issue #1560): validation (400s) and restricted access.
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { noopLog } from "../test/log.ts";
import { applyMigrationSet, readMigrationSetFromDisk } from "../test/migrations.ts";
import { encodeCursor } from "../app/computeExecutions.ts";
import executions from "./listComputeExecutions.ts";

function app(): AppApi {
  const raw = new DatabaseSync(":memory:");
  applyMigrationSet(raw, readMigrationSetFromDisk());
  type P = (string | number | null)[];
  const db = { exec: (s: string) => raw.exec(s), run: (s: string, p: unknown[] = []) => raw.prepare(s).run(...(p as P)), all: (s: string, p: unknown[] = []) => raw.prepare(s).all(...(p as P)) };
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(query: Record<string, string>, headers: Record<string, string> = {}) {
  return { req: { method: "GET", path: "/app/api/compute/executions", query: new URLSearchParams(query), headers: new Headers(headers), text: async () => "" } as never, params: {}, query, body: undefined };
}

type Res = { status: number; body: Record<string, unknown> };
const call = async (q: Record<string, string>, h: Record<string, string> = {}) => (await executions(input(q, h) as never, app())) as Res;

test("listComputeExecutions returns a page and rejects invalid range, sort, limit, cursor and filters", async () => {
  const ok = await call({ since: "7d", sort: "wall", limit: "10", status: "COMMITTED" });
  assertEquals(ok.status, 200);
  assertEquals([ok.body.sort, ok.body.page, ok.body.filters, ok.body.items], ["wall", { totalItems: 0, limit: 10, nextCursor: null }, { status: "COMMITTED" }, []]);
  for (const q of [{ since: "1y" }, { sort: "memory" }, { limit: "500" }, { cursor: "%%" }, { limit: "" }, { cursor: "" }, { status: "DONE" }, { repoSource: "x" }]) assertEquals((await call(q)).status, 400, JSON.stringify(q));
  // A cursor is bound to the sort it was minted under: reusing a cpu cursor with sort=wall/rss is a 400.
  const day = 86_400_000;
  const cpu = encodeCursor({ v: 5, a: "A", h: "h", sort: "cpu", fromMs: 1_000_000, toMs: 1_000_000 + day });
  assertEquals((await call({ since: "24h", sort: "cpu", cursor: cpu })).status, 200);
  for (const sort of ["wall", "rss"]) assertEquals((await call({ since: "24h", sort, cursor: cpu })).body, { error: "cursor does not match sort" });
});

test("listComputeExecutions requires the shared secret when one is set", async () => {
  process.env.NANO_PR_WEBHOOK_SECRET = "s3";
  try {
    assertEquals((await call({})).status, 401);
    assertEquals((await call({}, { "x-hook-secret": "wrong" })).status, 401);
    assertEquals((await call({}, { "x-hook-secret": "s3" })).status, 200);
  } finally {
    delete process.env.NANO_PR_WEBHOOK_SECRET;
  }
});
