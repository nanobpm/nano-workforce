import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTimings, recordStep, timeStep, withSubmitTimer } from "./submitTimings.ts";

function capture() {
  const info: string[] = [];
  const warn: string[] = [];
  return { info, warn, log: { info: (m: string) => void info.push(m), warn: (m: string) => void warn.push(m) } };
}

test("a slow submit logs a warning with per-step durations", async () => {
  let clock = 0;
  const now = () => clock;
  const c = capture();
  await withSubmitTimer("submit o/r#1", async () => {
    await timeStep("fork-preflight", async () => void (clock += 1500), now);
    recordStep("lock-wait", 10);
    await timeStep("pr-meta", async () => void (clock += 900), now);
    await timeStep("engine-create", async () => void (clock += 100), now);
  }, c.log, { now });
  assert.equal(c.info.length, 0);
  assert.equal(c.warn.length, 1);
  assert.match(c.warn[0] ?? "", /submit o\/r#1 took 2500ms \(fork-preflight=1500ms, lock-wait=10ms, pr-meta=900ms, engine-create=100ms\) — slow submit/);
});

test("a fast submit logs at info; nested scopes join the outer one", async () => {
  const c = capture();
  await withSubmitTimer("outer", async () => {
    await withSubmitTimer("inner", async () => recordStep("pr-meta", 5), c.log);
  }, c.log);
  assert.equal(c.warn.length, 0);
  assert.equal(c.info.length, 1);
  assert.match(c.info[0] ?? "", /outer took \d+ms \(pr-meta=5ms\)/);
});

test("steps outside a scope are a passthrough; failures are still timed", async () => {
  assert.equal(await timeStep("x", async () => 42), 42);
  const c = capture();
  await assert.rejects(withSubmitTimer("f", () => timeStep("boom", async () => { throw new Error("no"); }), c.log));
  assert.match(c.info[0] ?? "", /boom=\d+ms/);
  assert.equal(formatTimings("l", 3, []), "l took 3ms");
});
