// Review #1392: an epic slice (noPark) never parks, so its escalation must name the parent PR.
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { makeHandler } from "./worker.ts";

const log = { info: () => {}, warn: () => {}, error: () => {} };
const app = { log } as never;
const job = (variables: Record<string, unknown>) => ({ jobKey: "J", processInstanceKey: "PI", variables }) as never;
const detect = makeHandler(async () => ({ merged: false, state: "OPEN" }));

test("noPark: a waiting result escalates with a question naming the parent PR", async () => {
  const out = await detect(job({ status: "waiting", blockedOnPr: "o/r#7", summary: "The required parser has not landed yet.", noPark: true }), app);
  assertEquals(out.prerequisitePr, "o/r#7");
  assertEquals(out.status, "escalated");
  assert(typeof out.question === "string" && out.question.includes("o/r#7"), "question names the parent");
  assert(String(out.question).includes("parser has not landed"), "question carries the agent summary");
});

test("parkable cells get no synthesised question", async () => {
  const out = await detect(job({ status: "waiting", blockedOnPr: "o/r#7" }), app);
  assertEquals(out, { prerequisitePr: "o/r#7" });
});

test("noPark keeps the agent's own question", async () => {
  const out = await detect(job({ status: "escalated", blockedOnPr: "o/r#7", question: "Stack on o/r#7?", noPark: true }), app);
  assertEquals(out, { prerequisitePr: "o/r#7" });
});
