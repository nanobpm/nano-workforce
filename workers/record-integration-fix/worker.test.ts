import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "#test-assert";
import { noopLog } from "../../test/log.ts";
import { makeHandler } from "./worker.ts";

async function run(vars: Record<string, unknown>, branchHead: () => Promise<string | null> = async () => "new") {
  const rows: any[] = [{ id: 1, plan_key: "o/r#1", wave: 1, resolved: 0, summary: "suite red" }];
  const table = {
    find: async (q: Record<string, unknown>) => rows.filter((r) => Object.entries(q).every(([k, v]) => r[k] === v)),
    update: async (id: number, patch: Record<string, unknown>) => Object.assign(rows.find((r) => r.id === id), patch),
  };
  const job = {
    jobKey: "1",
    processInstanceKey: "2",
    variables: {
      planKey: "o/r#1", trialFixWave: 1, trialFixRepo: "o/r", trialFixClass: "build-order", trialFixTarget: "o/r#1",
      trialFixReady: true, trialFixBranch: "feat/t1", trialFixHeadBefore: "old", trialFixStatus: "fixed", ...vars,
    },
  };
  const handler = makeHandler(branchHead);
  const app = { data: { table: () => table }, log: noopLog() };
  const out = await handler(job as any, app as any);
  await handler(job as any, app as any); // at-least-once delivery must not repeat the note
  return { out, summary: String(rows[0].summary) };
}

test("a reported fix whose branch moved reruns the trial and leaves the audit alone", async () => {
  const { out, summary } = await run({});
  assertEquals(out.trialFixed, true);
  assertEquals(summary, "suite red");
});

for (const [name, vars, head, text] of [
  ["a branch that did not move", {}, async () => "old", "gained no commit"],
  ["an unreadable branch", {}, async () => { throw new Error("502"); }, "could not be read"],
  ["a blocked agent", { trialFixStatus: "blocked", trialFixQuestion: "Which API wins?" }, undefined, "Which API wins?"],
  ["a missing status", { trialFixStatus: null }, undefined, "could not fix it"],
  ["a refused branch", { trialFixReady: false, trialFixRefusal: "a fork" }, undefined, "a fork"],
] as [string, Record<string, unknown>, (() => Promise<string | null>) | undefined, string][]) {
  test(`${name} goes to the human, and the inbox question says so once`, async () => {
    const { out, summary } = await run(vars, head);
    assertEquals(out.trialFixed, false);
    assertStringIncludes(summary, text);
    assertEquals(summary.split("Automatic fix").length, 2);
  });
}
