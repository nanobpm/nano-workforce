// Guard for issue #858: a planner must not scope an agent node to PART of an issue while still
// telling it to CLOSE that issue, and the scope gate + agent contract must cover COMMIT bodies.
//
// Field case (the engine host, delivery graph `5e36636255ab`): node `i12`'s prompt said "implement
// nano-supervisor#12 and open a PR … that closes it", but the body only described one of #12's
// three acceptance criteria. The agent did exactly that and wrote `Closes #12` in BOTH the PR body
// and the commit body. The convergence scope gate blocked, but a human still had to file the
// follow-up and rewrite the PR. The defect was in planning: a node scoped narrower than its issue
// must not be told to close it. The repo squash-merges with `COMMIT_MESSAGES`, so a `Closes #N` in a
// commit body closes the issue on merge even after the PR body is corrected — so the agent contract,
// the planner, and the scope gate must all reason about commit bodies, not just the PR body.
//
// These are prompt CONTRACTS (not code paths): the planner (`plan.md`), the implementation agent
// (`feature.md`), and the scope gate (`scope-classify.md`) are all prompt-driven. This test pins the
// guidance so a future prompt edit cannot silently drop the guard that closes this failure class.
import { test } from "node:test";
import { assert } from "#test-assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PROMPTS_DIR = join(import.meta.dirname, "..", "resources", "prompts");
const read = (name: string): string => readFileSync(join(PROMPTS_DIR, name), "utf8");

// The GitHub closing keywords, as the gate/agent must recognise them. A "closing keyword" in prose
// is any of these; a non-closing ref (`Part of`, `Refs`, `Follow-up`) is explicitly NOT.
const CLOSING_KEYWORDS = ["close", "fix", "resolve"];

// The closing-keyword SYNTAX each prompt must document for EVERY verb family — the canonical
// instruction triplet `Closes/Fixes/Resolves` (or the inflected `close/closes/closed …
// fix/fixes/fixed … resolve/resolves/resolved` listing). Asserting the syntax (not a bare
// `includes("fix")`, which passes for unrelated reasons) means dropping a family from a contract —
// e.g. removing `Fixes` — turns the test red instead of leaving it green.
const CLOSING_SYNTAX = [
  /closes?\/fixes?\/resolves?/i,
  /close\/closes\/closed[\s\S]*fix\/fixes\/fixed[\s\S]*resolve\/resolves\/resolved/i,
];

test("feature.md: the closing-keyword rule covers COMMIT MESSAGES, not just the PR body", () => {
  const feature = read("feature.md").toLowerCase();
  // The agent contract must tell the agent a closing keyword in a commit body closes the issue on
  // merge (the COMMIT_MESSAGES squash concern), so a partial slice must write `Part of #N` in both.
  assert(
    feature.includes("commit messages") || feature.includes("commit body") || feature.includes("commit bodies"),
    "feature.md must tie the closing-keyword rule to commit messages/bodies",
  );
  assert(feature.includes("commit_messages"), "feature.md must name the COMMIT_MESSAGES squash behaviour");
});

test("plan.md: a partial slice must not be told to close its broader-scoped parent issue", () => {
  const plan = read("plan.md");
  const lower = plan.toLowerCase();
  // The decomposition step must carry explicit closing-keyword guidance for split issues.
  assert(lower.includes("closing keyword"), "plan.md must discuss closing keywords for slices");
  // A full-scope requirement must gate a closing keyword, and a partial slice must use `Part of #N`.
  assert(lower.includes("full"), "plan.md must require FULL scope before a slice closes an issue");
  assert(plan.includes("Part of #N"), "plan.md must steer a partial slice to `Part of #N`");
  // The planner guidance must also reach commit messages (the COMMIT_MESSAGES squash concern).
  assert(lower.includes("commit_messages") || lower.includes("commit bod"), "plan.md must cover commit bodies");
});

test("scope-classify.md: the scope gate scans COMMIT bodies for closing keywords too", () => {
  const gate = read("scope-classify.md");
  const lower = gate.toLowerCase();
  // The gate must read the PR's commits (not only its body) for closing keywords.
  assert(lower.includes("commit"), "scope-classify.md must mention commits");
  // It must name the commit body/message as the thing to scan…
  assert(
    lower.includes("commit bod") || lower.includes("commit message"),
    "scope-classify.md must instruct reading commit bodies/messages",
  );
  // …AND prescribe an actual FULL-HISTORY retrieval mechanism the contract permits (`git log` or an
  // explicitly `--paginate`d API call). Merely mentioning "commit bodies" — or the capped, explicitly
  // FORBIDDEN `--json commits` — is not enough: deleting the real retrieval instruction would leave a
  // substring-only check green while the gate silently loses its ability to see a `Closes #N` in a
  // later commit of a >100-commit PR (issue #858 round-5 review).
  assert(
    /git\s+log/.test(lower) || lower.includes("--paginate"),
    "scope-classify.md must prescribe a full-history commit retrieval (`git log` or a `--paginate`d " +
      "API call), not the capped `--json commits`",
  );
  // It must explain WHY: the COMMIT_MESSAGES squash carries a commit-body closing keyword to merge.
  assert(lower.includes("commit_messages"), "scope-classify.md must name the COMMIT_MESSAGES squash behaviour");
});

test("scope-classify.md: the scope gate scans the PR TITLE for closing keywords (squash subject)", () => {
  const gate = read("scope-classify.md");
  const lower = gate.toLowerCase();
  // A closing keyword in the PR title becomes the squash commit SUBJECT and closes the issue on merge,
  // so the gate must scan the title with the same closing-keyword rules as the body/commits — not only
  // fetch it (issue #858 round-16 review). Pin the instruction, not just the `--json body,title` fetch.
  assert(lower.includes("title"), "scope-classify.md must reference the PR title");
  assert(
    /scan\s+the\s+pr\s+title|title[\s\S]{0,80}closing[- ]keyword|closing[- ]keyword[\s\S]{0,80}title/.test(lower),
    "scope-classify.md must instruct scanning the PR TITLE with the closing-keyword rules",
  );
  // …and explain WHY the title matters: it becomes the squash commit subject.
  assert(
    /squash\s+(?:commit\s+)?subject|title\s+becomes\s+the\s+squash/.test(lower),
    "scope-classify.md must explain the title becomes the squash commit subject",
  );
});

test("feature.md: the no-close-on-partial rule also governs the PR TITLE (squash subject)", () => {
  const lower = read("feature.md").toLowerCase();
  // The agent authors the PR title, so its contract must warn that a closing keyword there closes the
  // issue on merge (title -> squash subject), not only the body/commit bodies (issue #858 round-16).
  assert(lower.includes("title"), "feature.md must reference the PR title in the closing-keyword rule");
  assert(
    /title\s+becomes\s+the\s+squash|squash\s+(?:commit\s+)?subject/.test(lower),
    "feature.md must tie the PR title to the squash commit subject",
  );
});

test("all three prompts recognise the full set of GitHub closing keywords", () => {
  for (const name of ["feature.md", "plan.md", "scope-classify.md"]) {
    const lower = read(name).toLowerCase();
    for (const kw of CLOSING_KEYWORDS) {
      assert(lower.includes(kw), `${name} must reference the closing keyword family "${kw}"`);
    }
  }
});

// Stronger than the substring check above: pin the closing-keyword SYNTAX in each prompt, so a future
// edit that drops a verb family from the contract (e.g. `Closes/Resolves` with `Fixes` removed) fails
// loudly instead of staying green because the word "fix" still appears somewhere unrelated.
test("all three prompts document the closing-keyword SYNTAX for every verb family (close/fix/resolve)", () => {
  for (const name of ["feature.md", "plan.md", "scope-classify.md"]) {
    const text = read(name);
    assert(
      CLOSING_SYNTAX.some((re) => re.test(text)),
      `${name} must document the Closes/Fixes/Resolves closing-keyword triplet (or the inflected ` +
        `close/closes/closed … listing), not merely the bare substrings`,
    );
    assert(
      /\bcloses?\s+#(?:n|\d)/i.test(text),
      `${name} must show the actionable \`Closes #N\` instruction form`,
    );
  }
});

test("scope-classify.md: commit bodies are scanned only when the repo's squash message carries them (issue #1425)", () => {
  const lower = read("scope-classify.md").toLowerCase();
  // The gate must read the repo's squash-merge message setting instead of assuming COMMIT_MESSAGES:
  // with PR_BODY, commit bodies never reach the default branch, so demanding a reword is a false block.
  assert(lower.includes("squash_merge_commit_message"), "scope-classify.md must read squash_merge_commit_message");
  assert(lower.includes("pr_body"), "scope-classify.md must name the PR_BODY setting that skips commit bodies");
  assert(
    /gh api\s+repos\/<?[a-z]*/.test(lower),
    "scope-classify.md must prescribe a `gh api repos/...` read of the repo merge settings",
  );
  assert(lower.includes("blank"), "scope-classify.md must cover the BLANK setting");
  // Pin the BEHAVIOUR, not just the names, so the always-scan regression can't return unnoticed.
  assert(
    /pr_body`? or `?blank`?[\s\S]{0,300}skip the commit-body scan/.test(lower),
    "PR_BODY/BLANK must instruct skipping the commit-body scan",
  );
  assert(
    /unless\s+`?allow_merge_commit`?\s+or\s+`?allow_rebase_merge`?\s+is true/.test(lower),
    "merge-commit / rebase-merge settings must re-enable the commit scan",
  );
  assert(
    /settings cannot be read\s*→\s*scan commit bodies/.test(lower),
    "unreadable settings must fall back to scanning commit bodies (fail safe)",
  );
  assert(!lower.includes("always perform the commit-body scan"), "must not regress to an unconditional scan");
  // Commit SUBJECTS survive a single-commit squash under COMMIT_OR_PR_TITLE even when bodies don't.
  assert(lower.includes("squash_merge_commit_title"), "must read squash_merge_commit_title");
  assert(
    /commit_or_pr_title[\s\S]{0,400}single-commit pr still check that commit \*\*subject\*\*/.test(lower),
    "a single-commit PR's subject must be checked independently of the body-scan skip",
  );
  // A multi-commit squash takes the PR title as its subject: commit subjects must NOT block.
  assert(
    /multi-commit\*\* pr's squash subject is the pr title[\s\S]{0,400}do \*\*not\*\* block/.test(lower),
    "multi-commit squash PRs must not be blocked on commit subjects",
  );
  assert(!lower.includes("still check every commit **subject**"), "must not regress to checking every subject");
  // …but that exemption is limited to PR_BODY/BLANK: under COMMIT_MESSAGES the squash BODY carries every
  // original subject, so a `Closes #N` in any subject closes #N (PR #1448 review).
  assert(
    /commit_messages` → scan every commit's \*\*full\s+message — subject and body\*\*/.test(lower),
    "COMMIT_MESSAGES must scan every commit subject as well as body",
  );
  assert(
    /exemption does \*\*not\*\* apply under `commit_messages`/.test(lower),
    "the multi-commit subject exemption must not apply under COMMIT_MESSAGES",
  );
  // The PR_TITLE exemption is limited the same way: subjects ride in a COMMIT_MESSAGES squash body.
  assert(
    /`pr_title`, commit subjects can be ignored \*\*only\*\* when `squash_merge_commit_message`\s+is also `pr_body` or `blank`/.test(lower),
    "the PR_TITLE subject exemption must be restricted to PR_BODY/BLANK",
  );
  assert(!/`pr_title` \(and no merge\/rebase merge is allowed\) commit subjects can be ignored/.test(lower), "must not regress to an unconditional PR_TITLE exemption");
});
