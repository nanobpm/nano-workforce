// Issue #1668: the issue a delivery-graph agent step claims is derived from its prompt's closing
// keyword by the SAME parser the submit-time full-scope gate uses (`closingTargets`).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { closingIssueOf } from "./deliveryGraph.ts";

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
