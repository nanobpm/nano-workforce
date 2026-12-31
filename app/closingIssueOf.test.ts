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
  "a second noun after a delivery noun": "Part of #12. Add a test and a modal, then close it.",
  "a button on a PR preview": "Part of #12. Add a PR preview with a button that closes it.",
  "a delivery noun used as a modifier": "Part of #12. Add an issue details panel, then close it.",
  "another closer after the word issue": "Implement the modal for issue #12 so Escape closes it.",
  "another closer after a colon": "Part of #12: Escape closes it.",
  "a relative clause on the thing built for the issue": "Implement the modal for issue #12 that closes it.",
  "undetermined closers": "Part of issue #12 with buttons that close it.",
  "another closer in parentheses": "Implement the modal for #12 in a PR (Escape closes it).",
  "another closer in brackets": "Implement the modal for #12 in a PR [Escape closes it].",
  "another closer after a dash": "Implement the modal for #12 in a PR — Escape closes it.",
  "another closer in quotes": 'Implement the modal for #12 in a PR with the hint "Escape closes it".',
  "a singular closer ending in s": "Part of #12. Losing focus closes it.",
  "a singular closer ending in s, with a determiner": "Part of #12. The canvas closes it.",
  "a plural closer": "Part of #12. Outside clicks closes it.",
  "a nearer singular noun ending in s": "Part of #12. Open the canvas and close it.",
  "another closer with an auxiliary": "Part of #12. Escape should close it.",
  "another closer with a phrasal auxiliary": "Part of #12. Escape needs to close it.",
  "another closer with an auxiliary and an adverb": "Part of #12. Escape must also close it.",
  "another closer in the past tense": "Part of #12. Escape closed it.",
  "another closer in the perfect": "Part of #12. Escape has closed it.",
  "another closer in a causative": "Part of #12. Let Escape close it.",
  "another closer in a relative clause with an auxiliary": "Implement the modal for issue #12 that could close it.",
  "another closer of a passive": "Part of #12. Check it is closed by Escape.",
  "a nearer noun after this": "Part of #12. Open this modal and close it.",
  "a nearer noun after this, modified by a plural": "Part of #12. Open this settings panel and close it.",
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
  "Implement part of #12 and open a PR with a test that closes it.": "closes it",
  "Implement part of #12 and open a PR for the parser that closes it.": "closes it",
  "Implement part of #12 so the PR against main closes it.": "closes it",
  "Implement part of #12. Merging the PR closes it.": "closes it",
  "Implement part of #12. The PR (against main) then closes it.": "closes it",
  "Implement part of #12. The PR (draft) against main closes it.": "closes it",
  "Implement part of #12. Merging the PRs closes it.": "closes it",
  "Implement part of #12 in the parser and close it.": "close it",
  "Implement part of\n#12 and\nclose\nit.": "close it",
  "Implement one criterion of #12. Add tests. Then close it.": "close it",
  "Implement one criterion of #12, update the docs and fix it.": "fix it",
  "Implement one criterion, then close it (#12).": "close it",
  "Implement part of #12 and #13 and close them.": "close them",
  "Implement part of #12; the PR lands and it is closed.": "it is closed",
  "Implement part of #12. Ensure this is covered and close it.": "close it",
  "Implement part of #12. Ensure this works and close it.": "close it",
  "Implement part of #12. Ensure this fully covers it, then close it.": "close it",
  "Implement part of #12. Get this done and close it.": "close it",
  "Implement part of #12. Check each has a test and close it.": "close it",
  "Implement part of #12. The PR should close it.": "close it",
  "Implement part of #12. The PR once merged should close it.": "close it",
  "Implement part of #12. The PR when it lands should close it.": "close it",
  "Implement part of #12. The PR closed it.": "closed it",
  "Implement part of #12. You should close it.": "close it",
  "Implement part of #12. The agent must close it.": "close it",
  "Implement part of #12. This should close it.": "close it",
  "Implement part of #12. Doing so should close it.": "close it",
  "Implement part of #12. Let the PR close it.": "close it",
  "Implement part of #12. Make sure it is closed by the PR.": "it is closed",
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
    "Do not edit README and use no closing keyword.",
    "Be careful not to use a closing keyword.",
    "Make sure the PR does not contain a closing keyword.",
    "For #12, use no closing keyword.",
    "The PR must have no closing keyword.",
    "The PR must not contain a closing keyword.",
    "The PR body and commits should omit any closing keyword.",
    "Have no closing keyword in the PR.",
    "Ensure the PR has no closing keyword.",
    "Add tests and use no closing keyword.",
    "Add tests and open the PR against main without a closing keyword.",
    "In the PR, **do not** use a GitHub closing keyword.",
    "PR body: Part of #12, no closing keyword.",
    "No closing keywords.",
    "Don't forget: use no closing keyword.",
    "Open a PR (use no closing keyword).",
    "Part of #12 (no closing keyword).",
    "In the PR, use no closing keyword.",
    "Use no closing keyword in the PR title, body, or commit messages.",
    "Use no closing keyword (Closes/Fixes/Resolves) for this issue.",
    "Use no closing keyword, because this is one slice.",
    "Open the PR with no closing keyword and leave the issue open.",
    "Do not use a closing keyword\nin the PR.\n\n## Tests\nAdd a fixture.",
    "\n## PR\n- Avoid using closing keywords.",
    "Don't edit the users' README. Use no closing keyword.",
    "Name the test 'closes panel'. Use no closing keyword.",
    'Support a 5" screen. Use no closing keyword.',
    "Run:\n```sh\necho 'it\n```\n\nUse no closing keyword.",
    "\n> Quoted text.\n\nUse no closing keyword.",
  ]) {
    const prompt = `Implement part of #12 and close it. ${instruction}`;
    assertEquals(partialScopeClosePhrase(prompt), null, instruction);
    assertEquals(closingIssuesOf(prompt, "o/r"), [], instruction);
  }
  for (const instruction of [
    "Do not forget to use a closing keyword.",
    "Never open the PR without a closing keyword.",
    "Never open and merge the PR without a closing keyword.",
    "Never open the PR\nwithout a closing keyword.",
    "Never open the PR and merge it without a closing keyword.",
    "Do not open the PR, or merge it, without a closing keyword.",
    // Ambiguous reach of the negator: fails closed.
    "Do not edit README and open the PR without a closing keyword.",
    "Add tests for a PR with no closing keyword.",
    "Add a fixture PR without a closing keyword.",
    "Write tests that open a PR with no closing keyword.",
    "Create a sample PR with no closing keyword.",
    "Open a PR with tests for a body with no closing keyword.",
    "Add a test: the PR must have no closing keyword.",
    "Use no closing keyword in the test fixture.",
    "Cover an empty body, no closing keyword, and two keywords.",
    "Handle PRs that do not use a closing keyword.",
    "Flag PRs that say Part of and use no closing keyword.",
    "Reject a PR without a closing keyword.",
    "Create a PR list with no closing keyword.",
    "Do not say: use no closing keyword.",
    "The PR has no closing keyword.",
    "Ensure the PR has a closing keyword.",
    "Make sure the PR body contains the closing keyword.",
    "The PR must have a closing keyword.",
    "The PR may omit a closing keyword.",
    "Do not add a closing keyword parser.",
    "Never open https://github.com/o/r/pull/5 without a closing keyword.",
    "Remember that 'Part of' is not a closing keyword.",
    "'Part of' isn't a closing keyword.",
    "'Part of' is no closing keyword.",
    "'Part of' does not use a closing keyword.",
    "Add a fixture (the PR must have no closing keyword).",
    "Add a fixture (note: the PR must have no closing keyword).",
    "Add a fixture (a short body. The PR must have no closing keyword).",
    "Add a fixture, the PR must have no closing keyword.",
    "Show a hint (use no closing keyword).",
    "Show the hint: use no closing keyword.",
    "Show the hint: note: use no closing keyword.",
    'Show the hint "WIP, use no closing keyword".',
    "Show the hint `WIP, use no closing keyword`.",
    "Show the hint 'WIP, use no closing keyword'.",
    "Show the hint 'Don't merge, use no closing keyword'.",
    "Show the hint ‘WIP, use no closing keyword’.",
    'Add a fixture "PR body. Use no closing keyword".',
    "Add a fixture 'PR body. Use no closing keyword'.",
    "Add a fixture 'The users' PR. Use no closing keyword'.",
    "Add a fixture “PR body. Use no closing keyword”.",
    "Add a fixture `PR body. Use no closing keyword`.",
    "Add a fixture:\n```\nPR body.\n\nUse no closing keyword.\n```\n",
    `Add a fixture "${"PR body. ".repeat(100)}Use no closing keyword".`,
    `Add a fixture (${"PR body. ".repeat(100)}Use no closing keyword).`,
    "Add this fixture:\n\n> PR body.\n> Text. Use no closing keyword.\n",
    "In the test fixture, use no closing keyword.",
    "When the preview renders, use no closing keyword.",
    "Do not use a closing keyword as the fixture title.",
    "Do not use a closing keyword as the heading.",
    "Do not add a closing keyword requirement.",
    "Do not use a closing keyword or PR link as the heading.",
    "Do not use a closing keyword unless the issue is done.",
    "Use no closing keyword in the PR list.",
    "Use no closing keyword in the body but use one in the title.",
    "Use no closing keyword for the PR in the fixture.",
    "Part of #12, no closing keyword requirement.",
    "Use no closing keyword for o/r#99.",
    "Use no closing keyword in the PR for o/r#99.",
    "For o/r#99, use no closing keyword.",
  ]) {
    assertEquals(partialScopeClosePhrase(`Implement part of #12 and close it. ${instruction}`), "close it", instruction);
  }
  assertEquals(partialScopeClosePhrase("Implement part of #12. Use no closing keyword. Closes #12."), "Closes #12", "a numbered close still counts");
});

test("#2086 a scoped prohibition covers only the issues it names, for every issue a pronoun close reaches", () => {
  const both = "Implement criterion 1 of #12 and #13 and close them.";
  const apart = "Implement criterion 1 of #12 and criterion 2 of #13 and close them.";
  for (const prompt of [both, apart]) {
    for (const [forbidden, open] of [["#13", 12], ["#12", 13]] as const) {
      const scoped = `${prompt} Use no closing keyword for ${forbidden}.`;
      assertEquals(partialScopeClosePhrase(scoped), "close them", scoped);
      assertEquals(closingIssuesOf(scoped, "o/r"), [{ repo: "o/r", number: open }], scoped);
    }
    assertEquals(partialScopeClosePhrase(`${prompt} Use no closing keyword for #12 or #13.`), null, prompt);
  }
  assertEquals(partialScopeClosePhrase("Implement criterion 1 of #12 and #13 and close it. Use no closing keyword for #13."), "close it");
  const following = "Implement one criterion, then close it (#12). Use no closing keyword for #12.";
  assertEquals(partialScopeClosePhrase(following), null);
  assertEquals(closingIssuesOf(following, "o/r"), []);
  assertEquals(partialScopeClosePhrase("Part of #11. Then close it (#12). Use no closing keyword for #11."), "close it");
  assertEquals(
    partialScopeClosePhrase("Deliver the full scope of #12. Part of #13. Close them. Use no closing keyword for #13."),
    null,
    "the forbidden issue needs no acknowledgement",
  );
});
