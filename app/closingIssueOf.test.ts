// Issue #1668: the issue a delivery-graph agent step claims is derived from its prompt's closing
// keyword by the SAME parser the submit-time full-scope gate uses (`closingTargets`).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { closingIssueOf, closingIssuesOf } from "./deliveryGraph.ts";

test("closingIssueOf: a qualified closing ref names its own repo", () => {
  assertEquals(closingIssueOf("Deliver the full scope. Closes o/r#7.", "x/y"), { repo: "o/r", number: 7 });
});

test("closingIssueOf: a bare closing ref resolves against the graph's repository", () => {
  assertEquals(closingIssueOf("Fixes #12", "o/r"), { repo: "o/r", number: 12 });
  assertEquals(closingIssueOf("Fixes #12", null), null, "repoless: nothing to claim");
});

test("closingIssueOf: a non-closing reference claims nothing", () => {
  assertEquals(closingIssueOf("Part of o/r#7; refs #8", "o/r"), null);
});

test("closingIssueOf: a pronoun close resolves to the sole referenced issue (PR #1792 review)", () => {
  assertEquals(closingIssueOf("Deliver the whole issue #12 and close it.", "o/r"), { repo: "o/r", number: 12 });
  assertEquals(closingIssueOf("Deliver the whole of #12 and #13 and close it.", "o/r"), null, "ambiguous pronoun: no sole target");
});

test("closingIssuesOf: every distinct closing target, in prompt order (issue #1795)", () => {
  assertEquals(closingIssuesOf("Closes #12 and fixes o/r#13. Resolves #12.", "x/y"), [
    { repo: "x/y", number: 12 },
    { repo: "o/r", number: 13 },
  ]);
  assertEquals(closingIssueOf("Closes #12 and fixes o/r#13.", "x/y"), { repo: "x/y", number: 12 }, "the first target");
  assertEquals(closingIssuesOf("Refs #12", "x/y"), [], "no close: nothing to claim");
});

test("closingIssuesOf: a coordinated issue URL with trailing prose punctuation is still a target (PR #1844 review)", () => {
  for (const tail of [".", ",", ";", ":", "!", "?", "'s"]) {
    assertEquals(
      closingIssuesOf(`Closes #12 and https://github.com/o/r/issues/13${tail}`, "o/r"),
      [
        { repo: "o/r", number: 12 },
        { repo: "o/r", number: 13 },
      ],
      `trailing ${JSON.stringify(tail)}`,
    );
  }
  assertEquals(closingIssueOf("Deliver https://github.com/o/r/issues/13. Close it.", "x/y"), { repo: "o/r", number: 13 }, "pronoun close over a punctuated URL");
});
