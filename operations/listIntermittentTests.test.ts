// GET /app/api/intermittent-tests (issue #1182): with no watched repos the list is empty, never a 500.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import type { AppApi } from "@nanobpm/urban";
import { noopLog } from "../test/log.ts";
import handler from "./listIntermittentTests.ts";

const app = { log: noopLog() } as any as AppApi;

test("no watched repos → 200 with an empty list", async () => {
  const prev = process.env.NANO_WORKFORCE_WATCHED_REPOS;
  delete process.env.NANO_WORKFORCE_WATCHED_REPOS;
  try {
    const res: any = await handler(
      {
        req: { method: "GET", path: "/app/api/intermittent-tests", query: new URLSearchParams(), headers: new Headers(), text: async () => "" } as any,
        params: {},
        query: {},
        body: undefined,
      } as any,
      app,
    );
    assertEquals(res.status, 200);
    assertEquals(res.body.items, []);
    assertEquals(res.body.page.totalItems, 0);
  } finally {
    if (prev !== undefined) process.env.NANO_WORKFORCE_WATCHED_REPOS = prev;
  }
});
