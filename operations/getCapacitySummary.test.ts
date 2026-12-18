// Tests for GET /app/api/capacity → operation `getCapacitySummary` (issue #1262): the scriptable
// capacity read returns the canonical summary for a range and rejects an unknown range.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { noopLog } from "../test/log.ts";
import handler from "./getCapacitySummary.ts";

function app(): AppApi {
  const raw = new DatabaseSync(":memory:");
  raw.exec(readFileSync(new URL("../db/migrations/173_capacity_samples.sql", import.meta.url), "utf8"));
  raw.exec(readFileSync(new URL("../db/migrations/177_capacity_hourly_fleet_max_queued.sql", import.meta.url), "utf8"));
  raw.exec(readFileSync(new URL("../db/migrations/202_capacity_hourly_all.sql", import.meta.url), "utf8"));
  raw.exec(readFileSync(new URL("../db/migrations/203_capacity_hourly_wait_hist.sql", import.meta.url), "utf8"));
  const db = {
    exec: (sql: string) => raw.exec(sql),
    run: (sql: string, p: unknown[] = []) => raw.prepare(sql).run(...(p as string[])),
    all: (sql: string, p: unknown[] = []) => raw.prepare(sql).all(...(p as string[])),
  };
  db.run("INSERT INTO capacity_samples (job_type, sampled_at, queued, oldest_queued_age_s, running, capable_slots, idle_slots) VALUES (?, ?, 4, 0, 1, 2, 1)", [
    "senior:feature",
    new Date(Date.now() - 2 * 3_600_000).toISOString(),
  ]);
  return { log: noopLog(), data: { source: () => ({ db }) } } as unknown as AppApi;
}

function input(query: Record<string, string>) {
  return {
    req: { method: "GET", path: "/app/api/capacity", query: new URLSearchParams(query), headers: new Headers(), text: async () => "" } as never,
    params: {},
    query,
    body: undefined,
  };
}

test("getCapacitySummary returns the 24h summary by default", async () => {
  const res = (await handler(input({}) as never, app())) as { status: number; body: { since: string; source: string; tiles: { deepestQueue: number } } };
  assertEquals(res.status, 200);
  assertEquals(res.body.since, "24h");
  assertEquals(res.body.source, "raw");
  assertEquals(res.body.tiles.deepestQueue, 4);
});

test("getCapacitySummary reads the hourly rollup for 7d", async () => {
  const res = (await handler(input({ since: "7d" }) as never, app())) as { status: number; body: { source: string } };
  assertEquals(res.status, 200);
  assertEquals(res.body.source, "hourly");
});

test("getCapacitySummary rejects an unknown range", async () => {
  const res = (await handler(input({ since: "1y" }) as never, app())) as { status: number };
  assertEquals(res.status, 400);
});
