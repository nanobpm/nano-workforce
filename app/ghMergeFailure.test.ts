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

test("a known non-CI refusal (conflict, draft) is flagged so it never routes to fix-ci", () => {
  for (const msg of [
    "Pull request #12 is not mergeable: the merge commit cannot be cleanly created.",
    "Pull request #12 is not mergeable: it has merge conflicts.",
    "Pull request #12 is not mergeable: the pull request is in draft mode.",
  ]) assert.equal(classifyGhMergeFailure(msg).nonCiRefusal, true, msg);
  assert.equal(
    classifyGhMergeFailure("Pull request #3 is not mergeable: the base branch policy prohibits the merge.").nonCiRefusal,
    undefined,
  );
});
