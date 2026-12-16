import assert from "node:assert/strict";
import { test } from "node:test";
import { ownsRunIncarnation } from "./worker.ts";

test("delivery-precheck: only the job's own run incarnation may be settled skipped (#1254 review)", () => {
  assert.equal(ownsRunIncarnation("42", "42"), true);
  assert.equal(ownsRunIncarnation(42, "42"), true);
  assert.equal(ownsRunIncarnation("43", "42"), false, "a replacement run (new instance) is not touched");
  assert.equal(ownsRunIncarnation(null, "42"), false, "a replacement still in its launch window is not touched");
  assert.equal(ownsRunIncarnation(undefined, "42"), false);
  assert.equal(ownsRunIncarnation("42", ""), false, "an unknown job instance fails closed");
});
