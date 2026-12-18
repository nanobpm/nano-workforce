import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { makeHandler, retryBudgetExhausted } from "./worker.ts";

test("a superseded run applies nothing: no GitHub write, no durable record", async () => {
  let ghCalls = 0;
  const github = () => {
    ghCalls++;
    throw new Error("must not build a GitHub client for a superseded run");
  };
  let seenPik: string | null = "unset";
  const handler = makeHandler(github, async (_app, _prKey, pik) => {
    seenPik = pik;
    return false;
  });
  const job = { processInstanceKey: "42", variables: { prKey: "o/r#7", repo: "o/r", prNumber: 7, assessorHead: "abc", closerLookDecision: "accept" } };
  const app = { log: { info: () => {} }, data: { source: () => { throw new Error("no durable write"); } } };
  // biome-ignore lint/suspicious/noExplicitAny: minimal job/app stubs for the fence
  const out = await (handler as any)(job, app);
  assertEquals(seenPik, "42");
  assertEquals(ghCalls, 0);
  assertEquals(out.convergeBlocked, false);
  assertEquals(out.assessorDecision, "superseded");
});

test("retryBudgetExhausted mirrors gw-ack-retry: the next ack-only block must keep ackRetryRound + 1 <= ackRetryMax", () => {
  assertEquals(retryBudgetExhausted(0, 2), false);
  assertEquals(retryBudgetExhausted(1, 2), false);
  assertEquals(retryBudgetExhausted(2, 2), true);
  assertEquals(retryBudgetExhausted(0, 0), true);
  assertEquals(retryBudgetExhausted(null, 0), true);
  assertEquals(retryBudgetExhausted(3, null), false);
});
