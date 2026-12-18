import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import handler from "./worker.ts";

test("retro-promote-pr: a reported PR passes through without touching GitHub", async () => {
  const res = await handler(
    { variables: { status: "filed", pr: "o/r#9", repo: "o/r", branch: "retro/x" } } as any,
    { log: noopLog() } as any,
  );
  assertEquals(res, { pr: "o/r#9", retroBranch: "retro/x", retroPromotion: "passthrough" });
});

test("retro-promote-pr: a skipped retro is a passthrough", async () => {
  const res = await handler({ variables: { status: "skipped" } } as any, { log: noopLog() } as any);
  assertEquals(res.retroPromotion, "passthrough");
  assertEquals(res.pr, null);
});
