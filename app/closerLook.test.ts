import assert from "node:assert/strict";
import { test } from "node:test";
import { nextCloserLookStep } from "./closerLook.ts";

const H = "68de21c0aaaabbbbccccddddeeeeffff00001111";

test("nextCloserLookStep: escalate once per head (issue #1176)", () => {
  assert.equal(nextCloserLookStep(null, H), "escalate");
  assert.equal(nextCloserLookStep({ phase: "escalated", head: H }, H), "already-escalated");
  assert.equal(nextCloserLookStep({ phase: "escalated", head: "68de21c" }, H), "already-escalated");
  assert.equal(nextCloserLookStep({ phase: "escalated", head: "1111111aaaa" }, H), "escalate");
  assert.equal(nextCloserLookStep({ phase: "awaiting", head: H }, H), "already-escalated");
  assert.equal(nextCloserLookStep({ phase: "awaiting", head: "1111111aaaa" }, H), "escalate");
});
