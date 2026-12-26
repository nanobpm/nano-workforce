import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { makeVerifyCheckpoint } from "./worker.ts";

const ref = "refs/nano/wip/42";
const run = async (exists: () => Promise<boolean>, checkpoint: string | null = ref) => {
  const app = { engine: {}, log: { info: () => {}, warn: () => {} } };
  const job = { processInstanceKey: "P1", variables: { checkpoint, watchedElement: "fix-ci" } };
  return await makeVerifyCheckpoint(exists)(job as never, app as never);
};

test("#2039 an existing checkpoint is handed over; a deleted one is dropped", async () => {
  assertEquals(await run(async () => true), { verifiedCheckpoint: ref });
  assertEquals(await run(async () => false), { verifiedCheckpoint: null });
  assertEquals(await run(async () => true, null), { verifiedCheckpoint: null });
});

test("#2039 a checkpoint that cannot be checked is kept", async () => {
  assertEquals(await run(async () => { throw new Error("HTTP 502"); }), { verifiedCheckpoint: ref });
});
