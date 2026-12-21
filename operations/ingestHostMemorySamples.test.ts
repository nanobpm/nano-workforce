// Tests for POST /app/api/agentic/host-memory → `ingestHostMemorySamples` (issue #1824): worker auth
// (fail closed), the batch shape and bound, and per-sample rejection without breaking the batch.
import { test } from "node:test";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { hostMemoryDb } from "../test/hostMemoryDb.ts";
import { noopLog } from "../test/log.ts";

// The secret is read at module load, so set it before importing.
process.env.NANO_AGENTIC_SECRET = "worker-secret";
const { default: handler } = await import("./ingestHostMemorySamples.ts");

function app(db: SqliteDb): AppApi {
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(body: unknown, secret: string | null = "worker-secret") {
  const headers = new Headers(secret === null ? {} : { "x-hook-secret": secret });
  return {
    req: { method: "POST", path: "/app/api/agentic/host-memory", query: new URLSearchParams(), headers, text: async () => JSON.stringify(body) } as never,
    params: {},
    query: {},
    body,
  };
}

const good = () => ({
  version: 1,
  host: "worker-1",
  sampledAt: new Date(Date.now() - 60_000).toISOString(),
  source: "c8ctl-plugin-nano",
  totalBytes: 16_000,
  availableBytes: 4_000,
  workerTreeRssBytes: 6_000,
  workerCount: 2,
  missingWorkerCount: 0,
  swapUsedBytes: null,
  swapInBytesPerSec: null,
  swapOutBytesPerSec: null,
  pressure: "normal",
  pressureSource: "linux-psi",
});

type Res = { status: number; body: { accepted?: number; duplicates?: number; rejected?: { index: number; error: string }[]; error?: string } };
const count = (db: SqliteDb) => db.all<{ n: number }>("SELECT COUNT(*) AS n FROM host_memory_samples")[0]?.n;

test("ingest requires the worker ingest secret", async () => {
  const db = hostMemoryDb();
  assertEquals(((await handler(input({ samples: [good()] }, null) as never, app(db))) as Res).status, 401);
  assertEquals(((await handler(input({ samples: [good()] }, "wrong") as never, app(db))) as Res).status, 401);
  assertEquals(count(db), 0);
});

test("ingest rejects a body that is not a batch, or an oversized batch", async () => {
  assertEquals(((await handler(input({ nope: 1 }) as never, app(hostMemoryDb()))) as Res).status, 400);
  const big = Array.from({ length: 1001 }, good);
  assertEquals(((await handler(input({ samples: big }) as never, app(hostMemoryDb()))) as Res).status, 400);
});

test("ingest stores good samples, counts duplicates and rejects bad ones by index", async () => {
  const db = hostMemoryDb();
  const s = good();
  const res = (await handler(input({ samples: [s, { ...s }, { ...s, pressure: "high" }] }) as never, app(db))) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.accepted, 1);
  assertEquals(res.body.duplicates, 1);
  assertEquals(res.body.rejected?.map((r) => r.index), [2]);
  assertEquals(count(db), 1);
});
