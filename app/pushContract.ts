// The ONE shared "commit, don't push" prompt paragraph (issue #1193). nano-coder's sandbox hides host
// credentials from agent commands (nanobpm/nano-coder#339), so an agent's own `git push` / un-brokered
// `gh` fails — and agents escalated "restore GitHub auth" although the supervisor pushes their branch
// after the round. Every CODE-CHANGING round type (see CODE_CHANGING_PROMPTS; read-only roles excluded) states
// the contract explicitly: the hand-authored `resources/prompts/*.md` get it materialised between the
// PUSH_CONTRACT markers by `npm run sync:prompt-fragments` (drift-guarded by
// scripts/sync-prompt-fragments.test.ts), and compiled delivery-graph agent cells get it appended to
// their runtime `appendPrompt` via {@link renderPushContract}. Edit it HERE only.
//
// The escalation-side guard for the same failure mode is app/authFaultEscalation.ts.

export const PUSH_CONTRACT_BEGIN = "<!-- push-contract:begin -->";
export const PUSH_CONTRACT_END = "<!-- push-contract:end -->";

/** The paragraph body (markdown), without markers. */
export const PUSH_CONTRACT_PROMPT = [
  "## Git and GitHub access — commit, don't push (the supervisor pushes)",
  "",
  "Your commands run in a sandbox that does not expose GitHub credentials to you:",
  "",
  "- **Commit, don't push.** The supervisor commits nothing for you — `git commit -s` your work yourself —",
  "  but it **pushes your branch after the round**. Where these instructions say \"push\", a commit on your",
  "  branch is enough; if you do try `git push` and it fails with an auth error (`could not read Username`,",
  "  `Authentication failed`, …), that is expected — carry on, your commit will be pushed for you.",
  "- **GitHub access goes through the brokered `gh`.** Use `gh` normally; the supervisor brokers it. A",
  "  refused `gh` call is **policy, not an auth fault** — work around it or report it in your result.",
  "- **Never escalate to \"restore GitHub auth\" / \"fix credentials for this worker\".** A missing",
  "  credential is not a human decision: such an escalation is auto-resolved against the supervisor's push.",
].join("\n");

/** The ONLY hand-authored prompts that change code (and so commit). Read-only roles (adversarial-review,
 *  plan-review, triage, conformance, …) are told never to commit; giving them the "commit your work"
 *  contract would contradict that and invite commits the supervisor then pushes onto the PR branch. */
export const CODE_CHANGING_PROMPTS: readonly string[] = ["feature.md", "review-round.md", "fix-ci.md", "rebase.md", "trial-merge.md"];

/** Remove any marked block (and the blank line before it). Idempotent. */
export function withoutPushContract(md: string): string {
  const b = md.indexOf(PUSH_CONTRACT_BEGIN);
  const e = md.indexOf(PUSH_CONTRACT_END);
  if (b < 0 || e <= b) return md;
  const before = md.slice(0, b).replace(/\s*$/, "");
  const after = md.slice(e + PUSH_CONTRACT_END.length).replace(/^\s*/, "");
  return after === "" ? `${before}\n` : `${before}\n\n${after}`;
}

/** Apply the contract per the allow-list: materialise it into a code-changing prompt, strip it elsewhere. */
export function applyPushContract(name: string, md: string): string {
  return CODE_CHANGING_PROMPTS.includes(name) ? withPushContract(md) : withoutPushContract(md);
}

/** The marked block as materialised into a prompt file. */
export function pushContractBlock(): string {
  return `${PUSH_CONTRACT_BEGIN}\n${PUSH_CONTRACT_PROMPT}\n${PUSH_CONTRACT_END}`;
}

/** Materialise the block into one prompt's text: replace an existing marked block in place, or append it
 *  at the end. Idempotent. */
export function withPushContract(md: string): string {
  const block = pushContractBlock();
  const b = md.indexOf(PUSH_CONTRACT_BEGIN);
  const e = md.indexOf(PUSH_CONTRACT_END);
  if (b >= 0 && e > b) return md.slice(0, b) + block + md.slice(e + PUSH_CONTRACT_END.length);
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}

/** The paragraph as a trailing `appendPrompt` section for a compiled delivery-graph agent cell — the
 *  cell is prompt-less (no linkedResource), so the runner appends it at seed time. */
export function renderPushContract(): string {
  return `\n\n---\n\n${PUSH_CONTRACT_PROMPT}\n`;
}
