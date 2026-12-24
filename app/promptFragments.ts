// The ONE source of the shared agent-prompt blocks that are not owned by a more specific module
// (issue #1950): the result mechanism, comment attribution, follow-up provenance and the
// closing-keyword rules. Each was hand-copied into up to 18 `resources/prompts/*.md` and drifted.
//
// Linked prompts are standalone deployed resources: the harness reads only the `linkName="prompt"`
// link, so a fragment cannot be appended at runtime to a linked prompt. Each block is therefore
// materialised between its markers by `npm run sync:prompt-fragments` (drift-guarded by
// scripts/sync-prompt-fragments.test.ts), into exactly the prompts listed for it and stripped from
// every other. Edit the text HERE only; a prompt keeps only its own result-variable table.

/** One shared, marker-delimited prompt block and the prompts that carry it. */
export interface PromptFragment {
  /** Marker id: the block sits between `<!-- <id>:begin -->` and `<!-- <id>:end -->`. */
  readonly id: string;
  /** The markdown body, without markers. */
  readonly body: string;
  /** Prompt file names that carry it, or `"all"` for every `resources/prompts/*.md`. */
  readonly prompts: readonly string[] | "all";
}

export const beginMarker = (id: string): string => `<!-- ${id}:begin -->`;
export const endMarker = (id: string): string => `<!-- ${id}:end -->`;

/** The marked block as materialised into a prompt file. */
export function fragmentBlock(f: PromptFragment): string {
  return `${beginMarker(f.id)}\n${f.body}\n${endMarker(f.id)}`;
}

export function carriesFragment(f: PromptFragment, name: string): boolean {
  return f.prompts === "all" || f.prompts.includes(name);
}

/** Materialise one fragment into one prompt: refresh an existing marked block in place (or append
 *  it at the end) when the prompt carries it; strip it when it does not. Idempotent. */
export function applyFragment(f: PromptFragment, name: string, md: string): string {
  const begin = beginMarker(f.id);
  const end = endMarker(f.id);
  const b = md.indexOf(begin);
  const e = md.indexOf(end);
  const has = b >= 0 && e > b;
  if (!carriesFragment(f, name)) {
    if (!has) return md;
    const before = md.slice(0, b).replace(/\s*$/, "");
    const after = md.slice(e + end.length).replace(/^\s*/, "");
    return after === "" ? `${before}\n` : `${before}\n\n${after}`;
  }
  const block = fragmentBlock(f);
  if (has) return md.slice(0, b) + block + md.slice(e + end.length);
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}

/** How every agent returns its result: the channel, the quoted heredoc, the fallback, exit 0. */
export const RESULT_MECHANISM: PromptFragment = {
  id: "result-mechanism",
  prompts: "all",
  body: [
    "## How to return your result",
    "",
    "Only the harness's result channel reaches the process; prose in your output is not parsed.",
    "",
    "1. Write ONE top-level JSON object of the result variables described in this prompt to",
    "   `$AGENT_RESULT_FILE`, once, as your last step, keeping each field's type (arrays stay arrays,",
    "   objects stay objects; never stringify one), with a **quoted heredoc** (a single-quoted",
    "   `printf '…'` breaks on the first apostrophe in your free text). The keys are those of this",
    "   prompt's own result section only; this block deliberately names none:",
    "",
    "```sh",
    "cat > \"$AGENT_RESULT_FILE\" <<'EOF'",
    "{ …exactly the keys this prompt's result section defines, and no others… }",
    "EOF",
    "```",
    "",
    "2. Only if you cannot write the file, print one last stdout line `::nano:result:: {json}`.",
    "",
    "Never put the result file in the repo checkout or `git add` it. Writing a result is mandatory on",
    "every path out of the job, and you exit `0` whatever its status; a non-zero exit means a crash and",
    "the job is retried.",
  ].join("\n"),
};

/** Every prompt whose agent posts GitHub comments, reviews or issues. */
export const COMMENT_ATTRIBUTION: PromptFragment = {
  id: "comment-attribution",
  prompts: ["conformance.md", "escalation-steward.md", "feature.md", "fix-ci.md", "friction-analyst.md", "plan.md", "rebase.md", "retro.md", "review-round.md"],
  body: [
    "## Attribute every GitHub comment you post",
    "",
    "You post under the operator's own GitHub account. End **every** comment, in-thread reply, review",
    "body and issue body you post with this hidden marker on its own line (never add it to text a human",
    "wrote):",
    "",
    "```",
    "<!-- nano-agent -->",
    "```",
    "",
    "Without it your own text is mistaken for unacknowledged operator feedback and blocks convergence.",
  ].join("\n"),
};

/** Every prompt whose agent may file a follow-up issue the app must harvest on merge. */
export const FOLLOWUP_PROVENANCE: PromptFragment = {
  id: "followup-provenance",
  prompts: ["feature.md", "fix-ci.md", "plan.md"],
  body: [
    "## Follow-up provenance",
    "",
    "Every issue you file (a deferred remainder, a residual finding, an out-of-scope bug) ends its body",
    "with this hidden marker as its LAST line, so the app harvests it when the PR merges:",
    "",
    "```",
    "<!-- nwf:followup parent=<parent issue> branch=<PR head branch> run=<run id> -->",
    "```",
    "",
    "`parent` is the issue the work belongs to; `branch` is the PR's head branch (once the PR exists you",
    "may write `pr=owner/repo#<n>` instead); `run` names this run (a task id, `fix-ci` or `plan`). A run",
    "with no branch omits `branch`. Also link each one in the PR body with `Deferred-to:`, `Tracked-in:`",
    "or `Follow-up:` (the marker is the safety net). On merge the app opens a review task or dispatches",
    "them, per the run's `followUps` policy.",
  ].join("\n"),
};

/** Every prompt whose agent writes (or instructs) a closing keyword. */
export const CLOSING_KEYWORDS: PromptFragment = {
  id: "closing-keywords",
  prompts: ["feature.md", "plan.md"],
  body: [
    "## Closing keywords only on full delivery",
    "",
    "A scope-integrity gate blocks a PR that closes an issue it does not fully deliver, even when the",
    "remainder is tracked. GitHub's closing keywords are `close/closes/closed`, `fix/fixes/fixed` and",
    "`resolve/resolves/resolved` (an optional colon is allowed: `Closes: #N`).",
    "",
    "- **`Closes #N` means #N's FULL stated scope is delivered.** For a partial delivery, reference it",
    "  with `Part of #N` / `Refs #N` and leave #N open.",
    "- **This covers the PR title and every commit body, not just the PR body.** PRs squash-merge with",
    "  `COMMIT_MESSAGES`, so a closing keyword in any commit body, or in the title (the squash subject),",
    "  closes #N on merge. Reword such a commit before it is pushed.",
    "- **A deferred remainder is a filed issue, never prose.** File one issue per deferred item and link",
    "  it in the PR body with `Deferred-to: #N`, `Tracked-in: #N` or `Follow-up: #N`.",
    "- **Never link a parent issue with `Depends-on:`.** That keyword is a PR→PR merge barrier only.",
  ].join("\n"),
};

/** Every fragment this module owns, in materialisation order. */
export const PROMPT_FRAGMENTS: readonly PromptFragment[] = [CLOSING_KEYWORDS, FOLLOWUP_PROVENANCE, COMMENT_ATTRIBUTION, RESULT_MECHANISM];

/** Materialise every fragment this module owns into one prompt's text. Idempotent. */
export function applyPromptFragments(name: string, md: string): string {
  return PROMPT_FRAGMENTS.reduce((acc, f) => applyFragment(f, name, acc), md);
}
