import assert from "node:assert/strict";
import { test } from "node:test";
import { jobOpenFromSearchBody } from "../app/activationPasses.ts";

test("jobOpenFromSearchBody: only a valid empty items array confirms absence", () => {
  assert.equal(jobOpenFromSearchBody({ items: [] }, "7"), false);
  assert.equal(jobOpenFromSearchBody({ items: [{ jobKey: "7" }] }, "7"), true);
  assert.equal(jobOpenFromSearchBody({}, "7"), undefined);
  assert.equal(jobOpenFromSearchBody({ items: [{}] }, "7"), undefined);
  assert.equal(jobOpenFromSearchBody({ items: [{ jobKey: "8" }] }, "7"), undefined);
  assert.equal(jobOpenFromSearchBody({ items: "x" }, "7"), undefined);
  assert.equal(jobOpenFromSearchBody(null, "7"), undefined);
});
