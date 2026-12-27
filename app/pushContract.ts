// The ONE shared "commit, don't push" prompt paragraph (issue #1193). nano-coder's sandbox hides host
// credentials from agent commands (nanobpm/nano-coder#339), so an agent's own `git push` / un-brokered
// `gh` fails — and agents escalated "restore GitHub auth" although the supervisor pushes their branch
// after the round. Every CODE-CHANGING round type (see CODE_CHANGING_PROMPTS; read-only roles get a GitHub-access-only form) states
// the contract explicitly: the hand-authored `resources/prompts/*.md` get it materialised between the
// PUSH_CONTRACT markers by `npm run sync:prompt-fragments` (drift-guarded by
// scripts/sync-prompt-fragments.test.ts), and compiled delivery-graph agent cells get it appended to
// their runtime `appendPrompt` via {@link renderPushContract}. Edit it HERE only.
//
// The escalation-side guard for the same failure mode is app/authFaultEscalation.ts.

export const PUSH_CONTRACT_BEGIN = "<!-- push-contract:begin -->";
export const PUSH_CONTRACT_END = "<!-- push-contract:end -->";

const HEADING = "## Git and GitHub access — commit, don't push (the supervisor pushes)";
const SANDBOX = "Your commands run in a sandbox that does not expose GitHub credentials to you:";

/** The commit half — only for a role that changes code. */
const COMMIT_BULLET = [
  "- **Commit, don't push.** The supervisor commits nothing for you — `git commit -s` your work yourself —",
  "  but it **pushes your branch after the round**. Where these instructions say \"push\", a commit on your",
  "  branch is enough; if you do try `git push` and it fails with an auth error (`could not read Username`,",
  "  `Authentication failed`, …), that is expected — carry on, your commit will be pushed for you.",
];

/** The same commit half, CONDITIONAL — for a compiled delivery-graph cell whose role (code-changing or
 *  read-only) the runner cannot know: a read-only role's own "never commit" instruction wins. */
const CONDITIONAL_COMMIT_BULLET = [
  "- **If your task changes code: commit, don't push.** `git commit -s` your work yourself; the supervisor",
  "  **pushes your branch after the round**, so a failed `git push` auth error is expected — carry on. If",
  "  your instructions say not to commit (a read-only/review role), do NOT commit — they take precedence.",
];

/** The brokered-gh half — applies to EVERY role, read-only included. */
const GH_BULLETS = [
  "- **GitHub access goes through the brokered `gh`.** Use `gh` normally; the supervisor brokers it. A",
  "  refused `gh` call is **policy, not an auth fault** — work around it or report it in your result.",
  "- **Never escalate to \"restore GitHub auth\" / \"fix credentials for this worker\".** A missing",
  "  credential is not a human decision: such an escalation is auto-resolved against the supervisor's push.",
];

/** The no-commit half — for a READ-ONLY role, which still needs the brokered-gh guidance. */
const READ_ONLY_BULLET = [
  "- **Do not commit or push.** Your role is read-only; this section only describes GitHub access.",
];

/** The paragraph body (markdown), without markers — the code-changing form. */
export const PUSH_CONTRACT_PROMPT = [HEADING, "", SANDBOX, "", ...COMMIT_BULLET, ...GH_BULLETS].join("\n");

/** The read-only form: GitHub-access guidance only, no commit instruction (issue #1193 review). */
export const PUSH_CONTRACT_PROMPT_READ_ONLY = [
  "## Git and GitHub access (read-only role)",
  "",
  SANDBOX,
  "",
  ...READ_ONLY_BULLET,
  ...GH_BULLETS,
].join("\n");

/** The role-agnostic form appended to compiled delivery-graph agent cells. */
export const PUSH_CONTRACT_PROMPT_CONDITIONAL = [HEADING, "", SANDBOX, "", ...CONDITIONAL_COMMIT_BULLET, ...GH_BULLETS].join("\n");

/** The ONLY hand-authored prompts that change code (and so commit). Read-only roles (adversarial-review,
 *  plan-review, triage, conformance, …) are told never to commit; giving them the "commit your work"
 *  contract would contradict that and invite commits the supervisor then pushes onto the PR branch, so
 *  they get the GitHub-access-only {@link PUSH_CONTRACT_PROMPT_READ_ONLY} form instead.
 *  `trial-merge.md` is read-only too: it is a scratch-only integration check ("Never push").
 *  `retro.md` IS code-changing: it promotes lessons into docs/scripts/CI via a signed-off PR. */
export const CODE_CHANGING_PROMPTS: readonly string[] = ["feature.md", "review-round.md", "fix-ci.md", "rebase.md", "retro.md", "integration-fix.md"];

/** Remove any marked block (and the blank line before it). Idempotent. */
export function withoutPushContract(md: string): string {
  const b = md.indexOf(PUSH_CONTRACT_BEGIN);
  const e = md.indexOf(PUSH_CONTRACT_END);
  if (b < 0 || e <= b) return md;
  const before = md.slice(0, b).replace(/\s*$/, "");
  const after = md.slice(e + PUSH_CONTRACT_END.length).replace(/^\s*/, "");
  return after === "" ? `${before}\n` : `${before}\n\n${after}`;
}

/** Apply the contract per the allow-list: the full contract into a code-changing prompt, the
 *  GitHub-access-only form into every other (read-only) prompt. */
export function applyPushContract(name: string, md: string): string {
  return withPushContract(md, !CODE_CHANGING_PROMPTS.includes(name));
}

/** The marked block as materialised into a prompt file (`readOnly` → the GitHub-access-only form). */
export function pushContractBlock(readOnly = false): string {
  return `${PUSH_CONTRACT_BEGIN}\n${readOnly ? PUSH_CONTRACT_PROMPT_READ_ONLY : PUSH_CONTRACT_PROMPT}\n${PUSH_CONTRACT_END}`;
}

/** Materialise the block into one prompt's text: replace an existing marked block in place, or append it
 *  at the end. Idempotent. */
export function withPushContract(md: string, readOnly = false): string {
  const block = pushContractBlock(readOnly);
  const b = md.indexOf(PUSH_CONTRACT_BEGIN);
  const e = md.indexOf(PUSH_CONTRACT_END);
  if (b >= 0 && e > b) return md.slice(0, b) + block + md.slice(e + PUSH_CONTRACT_END.length);
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}

/** The paragraph as a trailing `appendPrompt` section for a compiled delivery-graph agent cell — the
 *  cell is prompt-less (no linkedResource), so the runner appends it at seed time. The runner cannot tell
 *  a read-only cell from a code-changing one, so it gets the CONDITIONAL commit bullet. */
export function renderPushContract(): string {
  return `\n\n---\n\n${PUSH_CONTRACT_PROMPT_CONDITIONAL}\n`;
}
