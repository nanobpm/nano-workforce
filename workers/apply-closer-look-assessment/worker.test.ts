import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { makeHandler } from "./worker.ts";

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
  assertEquals(out.convergeBlocked, true);
  assertEquals(out.assessorDecision, "superseded");
});
