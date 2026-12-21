// Tests for GET /app/api/capacity/host-memory → `getHostMemory` (issue #1824).
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { ingestHostMemorySamples } from "../app/hostMemory.ts";
import { hostMemoryDb } from "../test/hostMemoryDb.ts";
import { noopLog } from "../test/log.ts";
import handler from "./getHostMemory.ts";

function app(): AppApi {
  const db = hostMemoryDb(["worker-1"]);
  const now = Date.now();
  ingestHostMemorySamples(
    db,
    [
      {
        version: 1,
        host: "worker-1",
        sampledAt: new Date(now - 60_000).toISOString(),
        source: "c8ctl-plugin-nano",
        totalBytes: 16_000,
        availableBytes: 4_000,
        workerTreeRssBytes: 6_000,
        workerCount: 2,
        missingWorkerCount: 0,
        swapUsedBytes: 0,
        swapInBytesPerSec: 0,
        swapOutBytesPerSec: 0,
        pressure: "normal",
        pressureSource: "linux-psi",
      },
    ],
    now,
  );
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(query: Record<string, string>) {
  return {
    req: { method: "GET", path: "/app/api/capacity/host-memory", query: new URLSearchParams(query), headers: new Headers(), text: async () => "" } as never,
    params: {},
    query,
    body: undefined,
  };
}

type Res = { status: number; body: { since: string; hosts: { host: string; status: string; currentWorkerTreeRssBytes: number | null }[] } };

test("getHostMemory returns the 24h per-host summary by default", async () => {
  const res = (await handler(input({}) as never, app())) as Res;
  assertEquals(res.status, 200);
  assertEquals(res.body.since, "24h");
  assertEquals(res.body.hosts.map((h) => [h.host, h.status, h.currentWorkerTreeRssBytes]), [["worker-1", "live", 6_000]]);
});

test("getHostMemory filters by host", async () => {
  const res = (await handler(input({ host: "other" }) as never, app())) as Res;
  assertEquals(res.body.hosts, []);
});

test("getHostMemory rejects an unknown range", async () => {
  assertEquals(((await handler(input({ since: "90d" }) as never, app())) as Res).status, 400);
});
