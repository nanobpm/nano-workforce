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
const { default: issue } = await import("./issueHostKey.ts");

function app(db: SqliteDb): AppApi {
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(body: unknown, secret: string | null = "worker-secret", hostKey: string | null = null) {
  const headers = new Headers(secret === null ? {} : { "x-hook-secret": secret });
  if (hostKey !== null) headers.set("x-host-key", hostKey);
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

/** Claim worker-1's per-host key through the real `issueHostKey` door (issue #1833). */
async function keyFor(db: SqliteDb, host = "worker-1"): Promise<string> {
  const res = (await issue(issueInput({ host }) as never, app(db))) as { status: number; body: { key?: string } };
  assertEquals(res.status, 200);
  return res.body.key ?? "";
}

function issueInput(body: unknown, secret?: string | null) {
  const i = secret === undefined ? input(body) : input(body, secret);
  return { ...i, req: { ...i.req, path: "/app/api/agentic/host-key" } as never };
}

function withKey(body: unknown, key: string) {
  const i = input(body);
  i.req = { ...i.req, headers: new Headers([...i.req.headers, ["x-host-key", key]]) } as never;
  return i;
}

type Res = { status: number; body: { accepted?: number; duplicates?: number; rejected?: { index: number; error: string }[]; error?: string } };
const count = (db: SqliteDb) => db.all<{ n: number }>("SELECT COUNT(*) AS n FROM host_memory_samples")[0]?.n;

test("ingest requires the worker ingest secret", async () => {
  const db = hostMemoryDb();
  assertEquals(((await handler(input({ samples: [good()] }, null) as never, app(db))) as Res).status, 401);
  assertEquals(((await handler(input({ samples: [good()] }, "wrong") as never, app(db))) as Res).status, 401);
  assertEquals(count(db), 0);
});

test("ingest rejects a body that is not a batch, or an oversized batch", async () => {
  const db = hostMemoryDb();
  const key = await keyFor(db);
  assertEquals(((await handler(withKey({ nope: 1 }, key) as never, app(db))) as Res).status, 400);
  const big = Array.from({ length: 1001 }, good);
  assertEquals(((await handler(withKey({ samples: big }, key) as never, app(db))) as Res).status, 400);
});

test("ingest stores good samples, counts duplicates and rejects bad ones by index", async () => {
  const db = hostMemoryDb();
  const s = good();
  const res = (await handler(withKey({ samples: [s, { ...s }, { ...s, pressure: "high" }] }, await keyFor(db)) as never, app(db))) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.accepted, 1);
  assertEquals(res.body.duplicates, 1);
  assertEquals(res.body.rejected?.map((r) => r.index), [2]);
  assertEquals(count(db), 1);
});

test("ingest requires a valid per-host key (issue #1833)", async () => {
  const db = hostMemoryDb();
  await keyFor(db);
  assertEquals(((await handler(input({ samples: [good()] }) as never, app(db))) as Res).status, 401);
  assertEquals(((await handler(withKey({ samples: [good()] }, "forged") as never, app(db))) as Res).status, 401);
  assertEquals(count(db), 0);
});

test("a spoofed host is rejected: a key only reports for its own host (issue #1833)", async () => {
  const db = hostMemoryDb(["worker-1", "worker-2"]);
  const key1 = await keyFor(db, "worker-1");
  const res = (await handler(withKey({ samples: [{ ...good(), host: "worker-2" }, good()] }, key1) as never, app(db))) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.accepted, 1);
  assertEquals(res.body.rejected?.map((r) => r.index), [0]);
  assertEquals(db.all<{ host: string }>("SELECT host FROM host_memory_samples").map((r) => r.host), ["worker-1"]);
});

test("issueHostKey: shared secret, enrolled host, trust on first claim", async () => {
  const db = hostMemoryDb(["worker-1"]);
  const status = async (body: unknown, secret?: string | null) => ((await issue(issueInput(body, secret) as never, app(db))) as Res).status;
  assertEquals(await status({ host: "worker-1" }, null), 401);
  assertEquals(await status({ host: "worker-1" }, "wrong"), 401);
  assertEquals(await status({ host: "bad host/x" }), 400);
  assertEquals(await status({}), 400);
  assertEquals(await status({ host: "intruder" }), 403);
  await keyFor(db, "worker-1");
  // A second worker holding the shared secret cannot claim worker-1's identity.
  assertEquals(await status({ host: "worker-1" }), 409);
});
