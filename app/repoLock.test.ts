import assert from "node:assert/strict";
import { test } from "node:test";
import { type LockEntry, planGrants, releaseLock, requestLock } from "./repoLock.ts";

const q = (runKey: string, mode: LockEntry["mode"], t: string, exempt = false): LockEntry => ({
  runKey,
  mode,
  state: "queued",
  requestedAt: t,
  exempt,
});
const h = (runKey: string, mode: LockEntry["mode"], t: string): LockEntry => ({ ...q(runKey, mode, t), state: "held" });

test("shared requests are concurrent", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("b", "shared", "2"), q("c", "shared", "3")]), ["b", "c"]);
});
test("an exclusive request waits for shared holders", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("x", "exclusive", "2")]), []);
  assert.deepEqual(planGrants([q("x", "exclusive", "2")]), ["x"]);
});
test("shared requests after a queued exclusive wait", () => {
  assert.deepEqual(planGrants([h("a", "shared", "1"), q("x", "exclusive", "2"), q("b", "shared", "3")]), []);
});
test("FIFO among exclusives", () => {
  assert.deepEqual(planGrants([q("y", "exclusive", "3"), q("x", "exclusive", "2")]), ["x"]);
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("y", "exclusive", "3")]), []);
});
test("an exempt dependency bypasses writer priority", () => {
  assert.deepEqual(planGrants([q("x", "exclusive", "2"), q("dep", "shared", "3", true), h("a", "shared", "1")]), ["dep"]);
});
test("on an idle repo a queued exempt dependency is granted before the exclusive", () => {
  assert.deepEqual(planGrants([q("x", "exclusive", "2"), q("dep", "shared", "3", true)]), ["dep"]);
  assert.deepEqual(planGrants([h("dep", "shared", "3"), q("x", "exclusive", "2")]), []);
  assert.deepEqual(planGrants([q("x", "exclusive", "2")]), ["x"]);
});
test("implicit legacy holders block an exclusive grant, counted once", () => {
  assert.deepEqual(planGrants([q("x", "exclusive", "2")], ["legacy-run"]), []);
  assert.deepEqual(planGrants([q("x", "exclusive", "2")], ["x"]), ["x"]);
});
test("acquire and release are idempotent", () => {
  const once = requestLock([], { runKey: "a", mode: "shared", requestedAt: "1" });
  assert.equal(requestLock(once, { runKey: "a", mode: "shared", requestedAt: "2" }).length, 1);
  assert.deepEqual(releaseLock(releaseLock(once, "a"), "a"), []);
});

test("an exempt dependency queued after its exclusive dependent is held is still granted", () => {
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("dep", "shared", "3", true)]), ["dep"]);
});

test("a non-exempt shared request stays queued while an exclusive is held", () => {
  assert.deepEqual(planGrants([h("x", "exclusive", "2"), q("s", "shared", "3")]), []);
});
