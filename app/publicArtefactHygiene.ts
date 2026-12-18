// The ONE shared "no internal infrastructure in public artefacts" prompt paragraph (issue #1347).
// Agents run by nwf write issues, PRs, comments, commits and docs in public repos; they kept naming
// the hosts, the private network and its provider. The hand-authored `resources/prompts/*.md` get
// this paragraph materialised between the PUBLIC_HYGIENE markers by `npm run sync:prompt-fragments`
// (drift-guarded by scripts/sync-prompt-fragments.test.ts), and compiled delivery-graph agent cells
// get it appended to their runtime `appendPrompt` via {@link renderPublicArtefactHygiene}, so EVERY
// agent prompt carries it. Edit it HERE only.

export const PUBLIC_HYGIENE_BEGIN = "<!-- public-artefact-hygiene:begin -->";
export const PUBLIC_HYGIENE_END = "<!-- public-artefact-hygiene:end -->";

/** The paragraph body (markdown), without markers. */
export const PUBLIC_HYGIENE_PROMPT = [
  "## Keep internal infrastructure out of public artefacts",
  "",
  "Never put internal infrastructure details in issues, PRs, comments, commit messages, code, tests or",
  "docs: host or machine names, network or VPN names and providers, IP addresses, ports, tunnels, URLs",
  "of private instances, or account names. This holds even when the detail is in your task, a log or a",
  "transcript you are quoting: rewrite it. Describe them by role (\"the engine host\", \"a worker host\",",
  "\"a production engine\", \"a reverse proxy in front of the engine\"). Use `example.com` / `localhost`",
  "in samples. Re-read every issue, PR body and comment for these before you post it.",
].join("\n");

/** The marked block as materialised into a prompt file. */
export function publicArtefactHygieneBlock(): string {
  return `${PUBLIC_HYGIENE_BEGIN}\n${PUBLIC_HYGIENE_PROMPT}\n${PUBLIC_HYGIENE_END}`;
}

/** Materialise the block into one prompt's text: replace an existing marked block in place, or append
 *  it at the end. Idempotent. */
export function withPublicArtefactHygiene(md: string): string {
  const block = publicArtefactHygieneBlock();
  const b = md.indexOf(PUBLIC_HYGIENE_BEGIN);
  const e = md.indexOf(PUBLIC_HYGIENE_END);
  if (b >= 0 && e > b) return md.slice(0, b) + block + md.slice(e + PUBLIC_HYGIENE_END.length);
  return `${md.replace(/\s*$/, "")}\n\n${block}\n`;
}

/** The paragraph as a trailing `appendPrompt` section for a compiled delivery-graph agent cell
 *  (prompt-less, so the runner appends it at seed time, like the friction notes). */
export function renderPublicArtefactHygiene(): string {
  return `\n\n---\n\n${PUBLIC_HYGIENE_PROMPT}\n`;
}
