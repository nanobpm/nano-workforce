import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { newStartTimings, startTimingFields, timePhase } from "./startTimings.ts";

test("timePhase accumulates a phase entered twice and startTimingFields reports the total", async () => {
  let now = 1000;
  const clock = () => now;
  const t = newStartTimings(clock);
  await timePhase(t, "githubReads", async () => { now += 5; }, clock);
  await timePhase(t, "githubReads", async () => { now += 7; }, clock);
  await timePhase(t, "engineCreate", async () => { now += 3; }, clock);
  assertEquals(startTimingFields(t, clock), { githubReadsMs: 12, engineCreateMs: 3, totalMs: 15 });
});

test("timePhase records the phase even when fn throws, and is a no-op without timings", async () => {
  let now = 0;
  const clock = () => now;
  const t = newStartTimings(clock);
  await timePhase(t, "admission", async () => { now += 4; throw new Error("x"); }, clock).catch(() => {});
  assertEquals(t.phases.admission, 4);
  assertEquals(await timePhase(undefined, "admission", async () => 42), 42);
});

test("timePhase: an outer phase excludes nested phase time (PR #1732 review)", async () => {
  let now = 0;
  const clock = () => now;
  const timings = newStartTimings(clock);
  await timePhase(timings, "admission", async () => {
    now += 10;
    await timePhase(timings, "engineCreate", async () => { now += 60; }, clock);
    await timePhase(timings, "githubReads", async () => { now += 5; }, clock);
  }, clock);
  assertEquals(timings.phases, { engineCreate: 60, githubReads: 5, admission: 10 });
});
