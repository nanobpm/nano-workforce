// The ONE shared "no workspace → fail fast" prompt paragraph (issue #1424). A PR-based round (review,
// fix-ci, rebase) must run in the isolated checkout of the PR head the harness provisions from the
// `io.nanobpm.agentTask.repository` envelope. When a worker host starts the job WITHOUT it (empty cwd,
// `AGENT_WORKSPACE` / `AGENT_REPO_URL` / `AGENT_REPO_BRANCH` unset), the agent cannot commit — and it used
// to escalate to the operator, three times in a row on one PR. A missing workspace is an infrastructure
// fault of that host, not a human decision: the agent exits non-zero WITHOUT a result, so the job fails
// and the engine re-offers it (any worker may take it), and an exhausted retry budget surfaces as an
// incident instead of an operator question. Materialised between the markers into
// PR_WORKSPACE_PROMPTS by `npm run sync:prompt-fragments` (drift-guarded by
// scripts/sync-prompt-fragments.test.ts). Edit it HERE only.

export const WORKSPACE_CONTRACT_BEGIN = "<!-- workspace-contract:begin -->";
export const WORKSPACE_CONTRACT_END = "<!-- workspace-contract:end -->";

/** The prompts whose round works on an EXISTING PR head checkout the harness must provision. */
export const PR_WORKSPACE_PROMPTS: readonly string[] = ["review-round.md", "fix-ci.md", "rebase.md"];

/** The host-mode confinement rules every harness-provisioned workspace shares (issue #1950: folded in
 *  from the hand-copied "Workspace (host mode)" sections). */
const CONFINEMENT = [
  "Your current directory is the isolated per-job clone the harness provisioned (`AGENT_WORKSPACE`,",
  "`AGENT_REPO_URL`, `AGENT_REPO_BRANCH`, `AGENT_REPO_REF`); the harness reaps it after the job. Other",
  "jobs on the same host get their own clones, so:",
  "",
  "- **Work only inside it.** Do not re-clone, `cd` elsewhere or add a `git worktree`; edits made",
  "  elsewhere are lost.",
  "- **Do not touch global or host state**: no `git config --global`, no shared temp paths.",
  "- Before you return, remove anything you created outside it.",
];

export const WORKSPACE_CONTRACT_PROMPT = [
  "## Workspace — the provisioned PR head; fail fast without it",
  "",
  ...CONFINEMENT,
  "",
  "Before anything else, check the workspace was provisioned on the PR head:",
  "",
  "```sh",
  'test -n "$AGENT_WORKSPACE" && test -n "$AGENT_REPO_URL" && test -n "$AGENT_REPO_BRANCH" && git rev-parse --is-inside-work-tree',
  "```",
  "",
  "If that fails, the worker host did not provision your workspace. That is an **infrastructure fault,",
  "not a human decision**:",
  "",
  "- **Do not escalate** and do not write a result (`needs_input` / `blocked` would page the operator).",
  "- **Do not** clone the repository yourself or `cd` anywhere else.",
  "- Print one line naming the fault (e.g. `no provisioned workspace: AGENT_WORKSPACE unset`) and **exit",
  "  with a non-zero status**. The job then fails and is retried, possibly on another worker.",
].join("\n");

/** The confinement-only form, for a round that starts from a fresh clone rather than a PR head. */
export const RUN_WORKSPACE_PROMPT = ["## Workspace — work only inside your run workspace", "", ...CONFINEMENT].join("\n");

/** The prompts that run in a provisioned workspace that is NOT an existing PR head. */
export const RUN_WORKSPACE_PROMPTS: readonly string[] = ["feature.md"];

/** The marked block as materialised into a prompt file. */
export function workspaceContractBlock(name = "review-round.md"): string {
  const body = RUN_WORKSPACE_PROMPTS.includes(name) ? RUN_WORKSPACE_PROMPT : WORKSPACE_CONTRACT_PROMPT;
  return `${WORKSPACE_CONTRACT_BEGIN}\n${body}\n${WORKSPACE_CONTRACT_END}`;
}

/** Materialise (or refresh in place) the block into a PR-workspace prompt (the confinement-only form into a
 *  RUN_WORKSPACE_PROMPTS one); strip it from any other. Idempotent.
 *  A new block is inserted before the first `## Job input` heading when present, else appended. */
export function applyWorkspaceContract(name: string, md: string): string {
  const b = md.indexOf(WORKSPACE_CONTRACT_BEGIN);
  const e = md.indexOf(WORKSPACE_CONTRACT_END);
  const has = b >= 0 && e > b;
  if (!PR_WORKSPACE_PROMPTS.includes(name) && !RUN_WORKSPACE_PROMPTS.includes(name)) {
    if (!has) return md;
    const before = md.slice(0, b).replace(/\s*$/, "");
    const after = md.slice(e + WORKSPACE_CONTRACT_END.length).replace(/^\s*/, "");
    return after === "" ? `${before}\n` : `${before}\n\n${after}`;
  }
  const block = workspaceContractBlock(name);
  if (has) return md.slice(0, b) + block + md.slice(e + WORKSPACE_CONTRACT_END.length);
  const anchor = md.indexOf("\n## Job input");
  if (anchor >= 0) return `${md.slice(0, anchor).replace(/\s*$/, "")}\n\n${block}\n${md.slice(anchor)}`;
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}
