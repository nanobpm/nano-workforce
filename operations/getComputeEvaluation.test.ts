// Tests for the guidance cohort evaluation door (issue #1563) — a thin wrapper over
// app/computeEvaluation.ts.
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { computeDb } from "../test/computeDb.ts";
import { noopLog } from "../test/log.ts";
import getComputeEvaluation from "./getComputeEvaluation.ts";

function app(): AppApi {
  return { log: noopLog(), data: { source: () => ({ db: computeDb() }) } } as unknown as AppApi;
}

function input(query: Record<string, string>) {
  return { req: { method: "GET", path: "/app/api/compute/evaluation", query: new URLSearchParams(query), headers: new Headers(), text: async () => "" } as never, params: {}, query, body: undefined };
}

type Res = { status: number; body: Record<string, unknown> };

test("getComputeEvaluation defaults to a 30d window and rejects bad parameters", async () => {
  const ok = (await getComputeEvaluation(input({}) as never, app())) as Res;
  assertEquals(ok.status, 200);
  assertEquals(ok.body.since, "30d");
  assertEquals(ok.body.minSample, 10);
  assertEquals(((await getComputeEvaluation(input({ minSample: "3" }) as never, app())) as Res).body.minSample, 3);
  assertEquals(((await getComputeEvaluation(input({ since: "1y" }) as never, app())) as Res).status, 400);
  assertEquals(((await getComputeEvaluation(input({ minSample: "0" }) as never, app())) as Res).status, 400);
  assertEquals(((await getComputeEvaluation(input({ minSample: "x" }) as never, app())) as Res).status, 400);
});
