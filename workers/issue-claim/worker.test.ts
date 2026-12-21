// PR #1792 review: a claim-gate job acts for its CALLER's instance, so the claim is fenced against the
// run's current instance and released by the caller — never left unbound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimInstanceOf } from "./worker.ts";

test("a plain claim job acts for its own instance", async () => {
  assert.equal(await claimInstanceOf({ processInstanceKey: "10", variables: {} }, async () => "1"), "10");
});

test("a claim-gate job acts for its caller (the gate's parent instance)", async () => {
  assert.equal(await claimInstanceOf({ processInstanceKey: "10", variables: { claimForCaller: true } }, async (k) => (k === "10" ? "7" : null)), "7");
});

test("a claim-gate job whose caller cannot be resolved fails instead of claiming unfenced", async () => {
  await assert.rejects(claimInstanceOf({ processInstanceKey: "10", variables: { claimForCaller: true } }, async () => null), /cannot resolve the caller/);
  await assert.rejects(claimInstanceOf({ processInstanceKey: "10", variables: { claimForCaller: true } }, undefined), /cannot resolve the caller/);
});
