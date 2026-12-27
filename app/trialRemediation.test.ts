import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { trialRemediation } from "./trialRemediation.ts";

const heads = [{ repo: "o/r", prNumber: 1 }, { repo: "o/r", prNumber: 2 }];
const base = { remediation: "lockfile-drift", target: "o/r#2", heads, repo: "o/r", baseBranch: "epic/x", wave: 1, attemptedWave: null };

test("a diagnosed class with an owning PR of the trial is remediated", () => {
  assertEquals(trialRemediation(base), { class: "lockfile-drift", target: "o/r#2", repo: "o/r" });
});

test("the epic base is a target only on an epic/* branch", () => {
  assertEquals(trialRemediation({ ...base, target: "epic-base" }), { class: "lockfile-drift", target: "epic-base", repo: "o/r" });
  assertEquals(trialRemediation({ ...base, target: "epic-base", baseBranch: "main" }), null);
  assertEquals(trialRemediation({ ...base, target: "epic-base", baseBranch: null }), null);
});

for (const [name, over] of [
  ["no class", { remediation: null }],
  ["an unknown class", { remediation: "design-conflict" }],
  ["no target", { target: undefined }],
  ["a PR outside the trial", { target: "o/r#9" }],
  ["the same PR number in another repo", { target: "x/r#2" }],
  ["a wave that already had its attempt", { attemptedWave: 1 }],
] as const) {
  test(`${name} escalates`, () => assertEquals(trialRemediation({ ...base, ...over }), null));
}

test("an attempt on an earlier wave does not use up this wave's", () => {
  assertEquals(trialRemediation({ ...base, wave: 2, attemptedWave: 1 })?.target, "o/r#2");
});
