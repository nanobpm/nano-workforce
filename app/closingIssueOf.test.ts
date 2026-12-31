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

// Issue #2086: `it`/`them` is the issue only when an issue reference is its nearby antecedent.
const URL_484 = "https://github.com/nanobpm/nano-ide/issues/484";
const NOT_THE_ISSUE: Record<string, string> = {
  "the field case": `Build the detail view for ${URL_484}, presented full-screen with a back button that closes it and returns focus to the row.`,
  "the issue is named far away": `Work on ${URL_484}. ${"Rows render from cached data and keep keyboard order. ".repeat(6)}Pressing Escape closes it.`,
  "the issue is named only afterwards": `Present rows full-screen with a back button that closes it. Part of ${URL_484}.`,
  "a nearer noun": "Part of #12. Find the leak and fix it.",
  "a nearer noun, passive": "Part of #12. Reproduce the crash and check it is fixed.",
  "a plural noun": "Part of #12: collect the stale sockets and close them.",
  "a searched-for noun": "For #12, look for a race and fix it.",
  "another closer": "Part of #12. Escape closes it.",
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
  "Implement #12 and open a PR that closes it.": "closes it",
  "Implement criterion 1 of #12 and open a PR against main that closes it.": "closes it",
  "Implement part of #12 in the parser and close it.": "close it",
  "Implement part of\n#12 and\nclose\nit.": "close it",
  "Implement one criterion of #12. Add tests. Then close it.": "close it",
  "Implement one criterion of #12, update the docs and fix it.": "fix it",
  "Implement one criterion, then close it (#12).": "close it",
  "Implement part of #12 and #13 and close them.": "close them",
  "Implement part of #12; the PR lands and it is closed.": "it is closed",
  "Implement part of #12 and close the issue.": "close the issue",
  "Implement part of #12. Closes  #12": "Closes #12",
};
for (const [prompt, phrase] of Object.entries(THE_ISSUE)) {
  test(`#2086 still a partial-scope close, quoting ${JSON.stringify(phrase)}: ${JSON.stringify(prompt)}`, () => {
    assertEquals(partialScopeClosePhrase(prompt), phrase);
  });
}

test("#2086 an instruction not to use a closing keyword outweighs a pronoun match alone", () => {
  for (const instruction of [
    "Write `Part of #12` in the PR, with no closing keyword.",
    "Do not use a closing keyword.",
    "Don't write any closing keywords.",
    "Open the PR without a closing keyword for #12.",
  ]) {
    const prompt = `Implement part of #12 and close it. ${instruction}`;
    assertEquals(partialScopeClosePhrase(prompt), null, instruction);
    assertEquals(closingIssuesOf(prompt, "o/r"), [], instruction);
  }
  for (const instruction of [
    "Do not forget to use a closing keyword.",
    "Never open the PR without a closing keyword.",
    "Use no closing keyword for o/r#99.",
  ]) {
    assertEquals(partialScopeClosePhrase(`Implement part of #12 and close it. ${instruction}`), "close it", instruction);
  }
  assertEquals(partialScopeClosePhrase("Implement part of #12. Use no closing keyword. Closes #12."), "Closes #12", "a numbered close still counts");
});
