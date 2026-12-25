// Guard for issue #214: an epic closed with every slice green on unit CI while nothing worked live,
// because no test drove the real entrypoint. The acceptance kind is prompt guidance only (no
// plan_tasks field), so these prompt contracts are the whole mechanism and are pinned here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { assert } from "#test-assert";

const PROMPTS_DIR = join(import.meta.dirname, "..", "resources", "prompts");
// Collapse whitespace so rewrapping a paragraph does not fail the guard.
const read = (name: string): string => readFileSync(join(PROMPTS_DIR, name), "utf8").replace(/\s+/g, " ");

test("plan.md: every task states a unit or integration acceptance kind", () => {
  const plan = read("plan.md");
  assert(plan.includes("End every task's `prompt`"), "the kind must be required on every task");
  assert(plan.includes("`Acceptance kind: unit`"), "plan.md must define the unit kind");
  assert(plan.includes("`Acceptance kind: integration`"), "plan.md must define the integration kind");
  assert(plan.includes("**real entrypoint**"), "an integration task must name the real entrypoint");
  assert(plan.includes("Live acceptance = live test; synthetic clients don't count."), "plan.md must state the rule");
});

for (const name of ["plan-review.md", "feature.md", "conformance.md"]) {
  test(`${name}: integration acceptance needs a real-entrypoint test, not a synthetic client`, () => {
    const prompt = read(name);
    assert(prompt.includes("`Acceptance kind: integration`"), `${name} must recognise the planner's line`);
    assert(/real entrypoint/.test(prompt), `${name} must require the real entrypoint`);
    assert(/synthetic or injected client/.test(prompt), `${name} must rule out synthetic clients`);
  });
}

test("adopted sub-issues: Step 0 and the discovery brief both allow first-pass acceptance text", async () => {
  const plan = read("plan.md");
  assert(plan.includes("On the first pass, append each adopted task's acceptance-kind text"), "Step 0 must allow it");
  const { subIssueBrief } = await import("../app/subIssueDiscovery.ts");
  const brief = subIssueBrief([{ id: "issue-1", title: "t", prompt: "p", dependsOn: [] }], 1);
  assert(brief.includes("acceptance-kind text"), "the discovery brief must not forbid acceptance text on the first pass");
});
