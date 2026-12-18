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

export const WORKSPACE_CONTRACT_PROMPT = [
  "## No provisioned workspace — fail fast, never escalate",
  "",
  "This round needs the checkout of the PR head the harness provisions. Before anything else, check it:",
  "",
  "```sh",
  'test -n "$AGENT_WORKSPACE" && test -n "$AGENT_REPO_URL" && test -n "$AGENT_REPO_BRANCH" && git rev-parse --is-inside-work-tree',
  "```",
  "",
  "If that fails (the variables are unset, or your current directory is not a git checkout), the worker",
  "host did not provision your workspace. That is an **infrastructure fault, not a human decision**:",
  "",
  "- **Do not escalate** and do not write a result (`needs_input` / `blocked` would page the operator).",
  "- **Do not** clone the repository yourself or `cd` anywhere else.",
  "- Print one line naming the fault (e.g. `no provisioned workspace: AGENT_WORKSPACE unset`) and **exit",
  "  with a non-zero status**. The job then fails and is retried, possibly on another worker.",
].join("\n");

/** The marked block as materialised into a prompt file. */
export function workspaceContractBlock(): string {
  return `${WORKSPACE_CONTRACT_BEGIN}\n${WORKSPACE_CONTRACT_PROMPT}\n${WORKSPACE_CONTRACT_END}`;
}

/** Materialise (or refresh in place) the block into a PR-workspace prompt; strip it from any other. Idempotent.
 *  A new block is inserted before the first `## Job input` heading when present, else appended. */
export function applyWorkspaceContract(name: string, md: string): string {
  const b = md.indexOf(WORKSPACE_CONTRACT_BEGIN);
  const e = md.indexOf(WORKSPACE_CONTRACT_END);
  const has = b >= 0 && e > b;
  if (!PR_WORKSPACE_PROMPTS.includes(name)) {
    if (!has) return md;
    const before = md.slice(0, b).replace(/\s*$/, "");
    const after = md.slice(e + WORKSPACE_CONTRACT_END.length).replace(/^\s*/, "");
    return after === "" ? `${before}\n` : `${before}\n\n${after}`;
  }
  const block = workspaceContractBlock();
  if (has) return md.slice(0, b) + block + md.slice(e + WORKSPACE_CONTRACT_END.length);
  const anchor = md.indexOf("\n## Job input");
  if (anchor >= 0) return `${md.slice(0, anchor).replace(/\s*$/, "")}\n\n${block}\n${md.slice(anchor)}`;
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}
