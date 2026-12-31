// Issue #1668: the issue a delivery-graph agent step claims is derived from its prompt's closing
// keyword by the SAME parser the submit-time full-scope gate uses (`closingTargets`).
import { test } from "node:test";
import { assertEquals } from "#test-assert";
import { closingIssueOf, closingIssuesOf, partialScopeClosePhrase } from "./deliveryGraph.ts";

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

// Issue #2086: whether `it`/`them` is the issue is a deliberately small heuristic. These tests pin its
// rule, not English: don't add a case per wording.
const URL_484 = "https://github.com/nanobpm/nano-ide/issues/484";
const NOT_THE_ISSUE: Record<string, string> = {
  "the field case": `Build the detail view for ${URL_484}, presented full-screen with a back button that closes it and returns focus to the row.`,
  "the issue is two sentences back": `Work on ${URL_484}. Rows render from cached data. Open the panel, then close it.`,
  "the issue is named only in the next sentence": "Open the panel, then close it. Part of #12.",
  "another subject": "Part of #12. Escape closes it.",
  "another subject with an auxiliary": "Part of #12. Escape should close it.",
  "another subject after a PR in an earlier clause": "Implement the modal for #12 in a PR, so Escape closes it.",
  "a passive with another agent": "Part of #12. Check it is closed by Escape.",
  "another verb": "Part of #12; prefix it with the scope.",
};
for (const [name, prompt] of Object.entries(NOT_THE_ISSUE)) {
  test(`#2086 a pronoun about something else is not a close: ${name}`, () => {
    assertEquals(partialScopeClosePhrase(prompt), null);
    assertEquals(closingIssuesOf(prompt, "o/r"), [], "and claims nothing");
  });
}

const THE_ISSUE: Record<string, string> = {
  "Implement part of #12 and close it.": "close it",
  "Implement part of\n#12 and\nclose\nit.": "close it",
  "Implement part of #12. Then close it.": "close it",
  "Implement one criterion, then close it (#12).": "close it",
  "- Implement part of #12\n- Close it": "Close it",
  "Implement part of #12 and #13 and close them.": "close them",
  "Implement #12 and open a PR against main that closes it.": "closes it",
  "Implement part of #12. The PR should close it.": "close it",
  "Implement part of #12. The commit closes it.": "closes it",
  "Implement part of #12. Make sure it is closed by the PR.": "it is closed",
  "Implement part of #12 and close the issue.": "close the issue",
  "Implement part of #12. Closes  #12": "Closes #12",
  // No keyword-prohibition grammar: the planner gets this back and rewords it.
  "Implement part of #12 and close it. Use no closing keyword.": "close it",
};
for (const [prompt, phrase] of Object.entries(THE_ISSUE)) {
  test(`#2086 still a partial-scope close, quoting ${JSON.stringify(phrase)}: ${JSON.stringify(prompt)}`, () => {
    assertEquals(partialScopeClosePhrase(prompt), phrase);
  });
}
