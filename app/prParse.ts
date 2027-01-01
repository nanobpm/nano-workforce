// Canonical PR-key parser (extracted from app/service.ts so leaf modules can reuse the ONE
// implementation of the `owner/repo#N` shape without importing the heavy service module — which
// imports them, so a back-import would cycle). `app/service.ts` re-exports `parsePr`/`ParsedPr`
// from here, so every existing `import { parsePr } from "./service.ts"` keeps resolving. This is
// the single source of truth for "is this string a PR key?" — do not add a second shape regex.
export interface ParsedPr {
  repo: string;
  number: number;
  url: string;
  prKey: string;
}

/** The ONE GitHub issue/PR URL shape: exact host, captures owner, repo and number, and may carry a deeper path,
 *  query or fragment. A browser rewrites a path before it requests it: `issues/20/../21` is issue 21, as are its
 *  `%2e%2e`, `\` and `&#46;` spellings. So the path holds plain name characters only and no `.` or `..` segment:
 *  a URL that could resolve to another number than the one written names nothing. ASCII whitespace around the URL
 *  is ignored; any other (a no-break space) is part of it, so a URL that starts or ends with one names nothing:
 *  match the input as it is, never after `trim()`, which strips both. */
export function githubRefUrl(kind: "issues" | "pull"): RegExp {
  const space = "[\\t\\n\\v\\f\\r ]*";
  const name = "(?!\\.{1,2}/)([\\w.-]+)";
  return new RegExp(`^${space}(?:https?://)?(?:www\\.)?github\\.com/${name}/${name}/${kind}/(\\d+)(?:/(?!\\.{1,2}(?:[/?#]|$))[\\w.-]*)*(?:[?#].*)?(?<!\\s)${space}$`, "i");
}
const PR_URL = githubRefUrl("pull");

/** Parse "owner/repo#123" or a canonical PR URL into its parts, or `null` when the input is not a
 *  PR key/URL. */
export function parsePr(input: unknown): ParsedPr | null {
  // Total on any input: a process-variable regression (or an older in-flight instance) can carry a
  // non-string prKey, and `.trim()` on a non-string throws — turning a should-fail-open caller into
  // a retrying job. Fail closed to `null` here so every caller resolves safely instead of throwing.
  if (typeof input !== "string") return null;
  const s = input.trim();
  // ANCHORED to the whole string with an exact `github.com` host (optional scheme + `www.`): an
  // unanchored `github\.com/…` matched `github.com` as a SUBSTRING — a spoofed host suffix
  // (`notgithub.com`), a userinfo trick (`github.com@evil.com`), or any prose-wrapped occurrence —
  // and the pr/epic probe would then silently poll the embedded `owner/repo` (a DIFFERENT target
  // than the submitted value) or time out (#857). Supported URL suffixes (`/files`, `?query`,
  // `#fragment`) are preserved via the trailing group. This is the ONE PR-URL grammar; every
  // downstream (`parsePrTarget`/`parsePlanKey` in readiness.ts, etc.) inherits the anchoring.
  let m = input.match(PR_URL);
  if (m) {
    const repo = `${m[1]}/${m[2]}`;
    const number = Number(m[3]);
    return { repo, number, url: `https://github.com/${repo}/pull/${number}`, prKey: `${repo}#${number}` };
  }
  // The shorthand is EXACTLY `owner/repo#N` — precisely one `/`. The old capture (`[^/]+/[^#]+`)
  // admitted EXTRA slashes, so a URL-shaped value (`https://example.com/o/r#7`, `//host/o/r#7`) or a
  // multi-slash path (`a/b/c#9`) parsed to a "PR" whose repo is the whole multi-slash string, and a
  // canonical-grammar caller (readiness `parsePrTarget`, the workers) then polled that wrong target
  // via `gh` (#857 review). Fail closed on every extra-slash impersonator: a repo segment carries no
  // `/`, so the only slash in a valid shorthand is the owner/repo separator.
  m = s.match(/^([^/#]+\/[^/#]+)#(\d+)$/);
  if (m) {
    const repo = m[1];
    const number = Number(m[2]);
    return { repo, number, url: `https://github.com/${repo}/pull/${number}`, prKey: `${repo}#${number}` };
  }
  return null;
}

/** Normalize the agent's `dependsOn` into a de-duplicated list of `owner/repo#N` keys.
 * Accepts a string (split on commas/whitespace/newlines) or an array of such tokens; unparseable
 * tokens are ignored, mirroring the tolerance for the `Depends-on:` PR-body line. */
export function parseDependsOn(raw: unknown): string[] {
  const tokens: string[] = [];
  if (typeof raw === "string") {
    tokens.push(...raw.split(/[,\s]+/));
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") tokens.push(...item.split(/[,\s]+/));
    }
  }
  const out = new Set<string>();
  for (const tok of tokens) {
    const parsed = parsePr(tok);
    if (parsed) out.add(parsed.prKey);
  }
  return [...out];
}
