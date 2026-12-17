import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyGhMergeFailure } from "./github.ts";

test("gh preflight 'not mergeable' refusal is a definitive (certain) block", () => {
  for (const msg of [
    "Pull request #12 is not mergeable: the merge commit cannot be cleanly created.",
    "X Pull request owner/repo#3 is not mergeable: the base branch policy prohibits the merge.",
  ]) {
    const r = classifyGhMergeFailure(msg);
    assert.equal(r.outcome, "blocked");
    assert.equal(r.uncertain, undefined);
  }
});

test("an unrecognised gh failure stays uncertain", () => {
  const r = classifyGhMergeFailure("error connecting to api.github.com");
  assert.equal(r.outcome, "blocked");
  assert.equal(r.uncertain, true);
});
