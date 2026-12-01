import { test } from "node:test";
import { strict as assert } from "node:assert";
import { CLOSER_LOOK_BRIEF, nextCloserLookStep } from "./closerLook.ts";

const H = "68de21c0aaaabbbbccccddddeeeeffff00001111";

test("nextCloserLookStep: agent round, then one re-review on the same head, then a human", () => {
  assert.equal(nextCloserLookStep(null, H), "agent-round");
  assert.equal(nextCloserLookStep({ phase: "agent-round", head: H }, H), "re-review");
  assert.equal(nextCloserLookStep({ phase: "agent-round", head: "68de21c" }, H), "re-review");
  assert.equal(nextCloserLookStep({ phase: "re-review", head: H }, H), "escalate");
});

test("nextCloserLookStep: an agent push (new head) makes the new verdict the re-review → escalate", () => {
  assert.equal(nextCloserLookStep({ phase: "agent-round", head: H }, "1111111aaaa"), "escalate");
});

test("CLOSER_LOOK_BRIEF tells the agent to read the review body and answer with evidence, not re-request", () => {
  assert.match(CLOSER_LOOK_BRIEF, /review BODY/);
  assert.match(CLOSER_LOOK_BRIEF, /evidence/);
  assert.match(CLOSER_LOOK_BRIEF, /Do NOT request a Copilot review yourself/);
});
