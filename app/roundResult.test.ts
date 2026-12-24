import assert from "node:assert/strict";
import { test } from "node:test";
import { InvalidRoundResultError, validateRoundResult } from "./roundResult.ts";

test("accepts addressed and waiting", () => {
  assert.equal(validateRoundResult({ status: "addressed" }), "addressed");
  assert.equal(validateRoundResult({ status: "waiting" }), "waiting");
});

test("fails closed on a padded status token (gateways compare exactly)", () => {
  assert.throws(() => validateRoundResult({ status: " waiting " }), /padded status/);
  assert.throws(() => validateRoundResult({ status: "addressed\n" }), /padded status/);
});

test("an absent status is a husk, recorded as addressed for progress-check's bounded retry", () => {
  assert.equal(validateRoundResult({}), "addressed");
  assert.equal(validateRoundResult({ status: null }), "addressed");
});

test("fails closed on a non-string status", () => {
  assert.throws(() => validateRoundResult({ status: 3 }), InvalidRoundResultError);
});

test("fails closed on an off-vocabulary status", () => {
  assert.throws(() => validateRoundResult({ status: "done" }), /unknown status `done`/);
});

test("fails closed on a partial escalation (needs_input without question)", () => {
  assert.throws(() => validateRoundResult({ status: "needs_input" }), /without a `question`/);
  assert.throws(() => validateRoundResult({ status: "blocked", question: "  " }), /without a `question`/);
});

test("accepts the process-generated review-stale status", () => {
  assert.equal(validateRoundResult({ status: "review-stale" }), "review-stale");
});
