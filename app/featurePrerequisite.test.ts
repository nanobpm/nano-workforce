import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { classifyParent, detectPrerequisite, serializeAfter, prerequisiteQuestion, prRefsIn } from "./featurePrerequisite.ts";

test("structured waiting + blockedOnPr is the prerequisite", () => {
  assertEquals(detectPrerequisite({ status: "waiting", blockedOnPr: "o/r#7" }), "o/r#7");
  assertEquals(detectPrerequisite({ status: "waiting", blockedOnPr: "https://github.com/o/r/pull/7" }), "o/r#7");
});

test("an escalation naming exactly one unmerged PR is detected", () => {
  assertEquals(
    detectPrerequisite({ status: "escalated", question: "The parser only exists on the unmerged PR o/r#3357. Wait or stack?" }),
    "o/r#3357",
  );
  assertEquals(
    detectPrerequisite({ status: "escalated", repo: "o/r", question: "This needs PR #12 which is not yet merged. Wait or stack?" }),
    "o/r#12",
  );
});

test("ambiguous or unrelated escalations are not parked", () => {
  assertEquals(detectPrerequisite({ status: "escalated", question: "Which API should I use?" }), null);
  assertEquals(detectPrerequisite({ status: "escalated", question: "Both o/r#1 and o/r#2 are unmerged." }), null);
  assertEquals(detectPrerequisite({ status: "escalated", question: "See o/r#1 for context." }), null);
  assertEquals(detectPrerequisite({ status: "opened", blockedOnPr: "o/r#1" }), null);
  assertEquals(detectPrerequisite({ status: "blocked", question: "o/r#1 is unmerged" }), null);
});

test("a qualified ref plus a bare ref stays ambiguous (bare refs are not dropped)", () => {
  assertEquals(prRefsIn("Both o/r#7 and #8 are unmerged", "o/r").sort(), ["o/r#7", "o/r#8"]);
  assertEquals(detectPrerequisite({ status: "escalated", repo: "o/r", question: "Both o/r#7 and #8 are unmerged." }), null);
  assertEquals(detectPrerequisite({ status: "escalated", repo: "o/r", question: "o/r#7 (#7) is unmerged." }), "o/r#7");
});

test("prRefsIn dedupes URL and shorthand forms", () => {
  assertEquals(prRefsIn("https://github.com/o/r/pull/5 and o/r#5"), ["o/r#5"]);
});

test("classifyParent maps GitHub state to the probe verdict", () => {
  assertEquals(classifyParent({ merged: true, state: "closed" }, false), "merged");
  assertEquals(classifyParent({ merged: false, state: "CLOSED" }, false), "closed");
  assertEquals(classifyParent({ merged: false, state: "open" }, false), "open");
  assertEquals(classifyParent(null, false), "open");
  assertEquals(classifyParent({ merged: false, state: "open" }, true), "timed_out");
  assertEquals(classifyParent({ merged: true, state: "merged" }, true), "merged");
});

test("the closed-parent question names the closed PR", () => {
  const q = prerequisiteQuestion("closed", "o/r#7", "o/r#100");
  assertEquals(q.includes("https://github.com/o/r/pull/7") && q.includes("CLOSED"), true);
});

test("review #1392: an unreadable parent at timeout is described as unconfirmed, never as not merged", () => {
  const q = prerequisiteQuestion("timed_out", "o/r#7", "o/r#100", true);
  assertEquals(q.includes("UNKNOWN") && q.includes("Check that PR"), true);
  assertEquals(q.includes("has not merged"), false);
  assertEquals(prerequisiteQuestion("timed_out", "o/r#7", "o/r#100").includes("has not merged"), true);
});

test("review #1392: the attempt's own draft PR is never its prerequisite", () => {
  const own = {
    status: "escalated",
    pr: "o/r#7",
    question: "Which API should I implement?",
    summary: "Work preserved in the unmerged draft PR o/r#7",
  };
  assertEquals(detectPrerequisite(own), null);
  assertEquals(detectPrerequisite({ status: "waiting", blockedOnPr: "o/r#7", pr: "https://github.com/o/r/pull/7" }), null);
  // A different parent is still detected alongside the attempt's own PR.
  assertEquals(detectPrerequisite({ status: "waiting", blockedOnPr: "o/r#3", pr: "o/r#7" }), "o/r#3");
});

test("stacking on a PR alone is not a prerequisite wait (a decision question still escalates)", () => {
  assertEquals(
    detectPrerequisite({
      status: "escalated",
      question: "I followed the operator instruction to stack on o/r#7, but need a decision: keep v1 or v2 of the API?",
    }),
    null,
  );
});

test("review #1392: a differently-cased spelling of the attempt's own PR is still itself", () => {
  // GitHub owner/repo names are case-insensitive: O/R#7 and o/r#7 are the same PR.
  assertEquals(detectPrerequisite({ status: "waiting", blockedOnPr: "O/R#7", pr: "o/r#7" }), null);
  assertEquals(
    detectPrerequisite({ status: "waiting", blockedOnPr: "o/r#7", pr: "https://github.com/O/R/pull/7" }),
    null,
  );
  assertEquals(
    detectPrerequisite({
      status: "escalated",
      pr: "Owner/Repo#7",
      question: "Which API should I implement?",
      summary: "Work preserved in the unmerged draft PR owner/repo#7",
    }),
    null,
  );
  // Two spellings of ONE parent are one ref (not ambiguous), and it still parks.
  assertEquals(prRefsIn("Blocked on unmerged O/R#3, see https://github.com/o/r/pull/3"), ["O/R#3"]);
  assertEquals(
    detectPrerequisite({ status: "escalated", question: "Wait for O/R#3 to merge? (https://github.com/o/r/pull/3)" }),
    "O/R#3",
  );
});

test("serializeAfter repairs dependents of an already-moved task on retry (review #1753)", () => {
  // b already persisted at wave 1 but its dependent c's update was lost (still wave 1).
  const waves = new Map([["a", 0], ["b", 1], ["c", 1]]);
  const deps = [{ task_id: "b", depends_on_task_id: "a" }, { task_id: "c", depends_on_task_id: "b" }];
  assertEquals([...(serializeAfter(waves, deps, "b", "a") ?? [])], [["c", 2]]);
});
