// Issue #891: the queue / progress / ceiling policy.
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { agentProgressLimit, agentQueueLimit, judgeAgentJob } from "./agentBudgets.ts";

const budgets = { queue: "PT1H", progress: "PT30M", ceiling: "PT6H" };
const at = (hhmm: string) => `2026-01-01T${hhmm}:00.000Z`;

test("#891 an unclaimed job only ever exhausts the queue budget", () => {
  const facts = { firstSeenAt: at("00:00"), activatedAt: null, progressAt: null };
  assertEquals(judgeAgentJob(facts, budgets, at("00:59")), null);
  assertEquals(judgeAgentJob(facts, budgets, at("01:00")), "queue");
  assertEquals(judgeAgentJob(facts, budgets, at("23:00")), "queue");
});

test("#891 a job that keeps progressing runs until the ceiling, and queue time never counts", () => {
  const facts = { firstSeenAt: at("00:00"), activatedAt: at("04:00"), progressAt: at("09:55") };
  assertEquals(judgeAgentJob(facts, budgets, at("09:59")), null);
  assertEquals(judgeAgentJob(facts, budgets, at("10:00")), "ceiling");
});

test("#891 silence since the last progress exhausts the progress budget; activation counts as progress", () => {
  const facts = { firstSeenAt: at("00:00"), activatedAt: at("01:00"), progressAt: at("02:00") };
  assertEquals(judgeAgentJob(facts, budgets, at("02:29")), null);
  assertEquals(judgeAgentJob(facts, budgets, at("02:30")), "progress");
  const stale = { ...facts, activatedAt: at("03:00") };
  assertEquals(judgeAgentJob(stale, budgets, at("03:29")), null);
  assertEquals(judgeAgentJob(stale, budgets, at("03:30")), "progress");
});

test("#891 unobservable progress is never judged as a stall", () => {
  assertEquals(judgeAgentJob({ firstSeenAt: at("00:00"), activatedAt: at("00:00"), progressAt: null }, budgets, at("05:59")), null);
});

test("#891 malformed and zero limits fall back to the defaults", () => {
  for (const raw of [undefined, "", "soon", "PT0S"]) {
    assertEquals(agentQueueLimit(raw), "PT1H");
    assertEquals(agentProgressLimit(raw), "PT30M");
  }
  assertEquals(agentProgressLimit("PT45M"), "PT45M");
});

test("#891 an open tool call extends the progress limit to PT2H from its start, bounded by the ceiling", () => {
  const facts = { firstSeenAt: at("00:00"), activatedAt: at("00:00"), progressAt: at("01:00"), openCall: { name: "bash", startedAt: at("01:00") } };
  assertEquals(judgeAgentJob(facts, budgets, at("01:45")), null);
  assertEquals(judgeAgentJob(facts, budgets, at("03:00")), "progress");
  assertEquals(judgeAgentJob({ ...facts, openCall: null }, budgets, at("01:30")), "progress");
  assertEquals(judgeAgentJob(facts, { ...budgets, ceiling: "PT1H30M" }, at("01:45")), "ceiling");
  // A call from an earlier attempt grants nothing.
  assertEquals(judgeAgentJob({ ...facts, activatedAt: at("01:10"), progressAt: at("01:10") }, budgets, at("01:40")), "progress");
});
