// Issue #1189 review: assessment acceptance is human-only — a verified machine client is refused
// BEFORE any side effect (the GitHub acceptance marker would otherwise stand as a human decision).
import { test } from "node:test";
import type { AppApi } from "@nanobpm/urban";
import { assertEquals } from "#test-assert";
import { noopLog } from "../test/log.ts";
import handler from "./acceptAssessment.ts";

test("a verified machine client is refused before any I/O", async () => {
  let touched = false;
  const trap = new Proxy({}, { get: () => { touched = true; throw new Error("no I/O expected"); } });
  // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
  const app = { log: noopLog(), data: trap, engine: trap } as any as AppApi;
  const caller = { kind: "client" as const, clientId: "ci-bot", roles: ["operator"], groups: [], claims: {} };
  // biome-ignore lint/suspicious/noExplicitAny: test harness cast, mirrors sibling op tests
  const res = (await handler({ req: { headers: new Headers() }, params: {}, query: {}, body: { userTaskKey: "ut-1", prKey: "acme/api#1" }, caller } as any, app)) as any;
  assertEquals(res.status, 403);
  assertEquals(touched, false);
});
