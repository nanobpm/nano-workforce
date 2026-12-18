/**
 * The ONE Conventional-Commits PR-title grammar (issue #363).
 *
 * PRs squash-merge onto `main`, so the PR title becomes the commit subject semantic-release
 * analyses. This module is the single source of truth for the allowed `type`s and the subject
 * rule. Both consumers derive from it — never restate the grammar elsewhere:
 *   • CI — `.github/workflows/pr-title-lint.yml` runs `scripts/check-pr-title.ts`, which imports
 *     `checkPrTitle` from here;
 *   • the runtime — `normalizePrTitle` heals a non-conventional title at the PR observe/birth
 *     seams (`submitPr`, `createPullRequest`) instead of letting it sit red until a human retitles.
 *
 * Dependency-free on purpose: the CI job runs it with bare `node` (no `npm ci`).
 */

/** Allowed Conventional-Commits types. Keep in lockstep with `.releaserc.json` (a test guards it). */
export const PR_TITLE_TYPES = [
  "feat",
  "fix",
  "perf",
  "build",
  "chore",
  "ci",
  "docs",
  "refactor",
  "revert",
  "style",
  "test",
] as const;

export type PrTitleType = (typeof PR_TITLE_TYPES)[number];

/** The subject must not start with an uppercase letter. */
export const PR_TITLE_SUBJECT_PATTERN = /^(?![A-Z]).+$/;

/** `type(scope)!: subject` — scope optional, `!` optional. */
const HEADER = /^([a-z]+)(\([^()\r\n]+\))?(!)?: (.+)$/;

export type PrTitleCheck = { ok: true } | { ok: false; reason: string };

function isType(t: string): t is PrTitleType {
  return PR_TITLE_TYPES.some((x) => x === t);
}

/** Validate a PR title against the grammar. */
export function checkPrTitle(title: string): PrTitleCheck {
  const m = HEADER.exec(title.trim());
  if (!m) return { ok: false, reason: `title "${title}" is not of the form "type(scope?): subject"` };
  const type = m[1] ?? "";
  if (!isType(type)) {
    return { ok: false, reason: `unknown type "${type}" — allowed: ${PR_TITLE_TYPES.join(", ")}` };
  }
  const subject = m[4] ?? "";
  if (!PR_TITLE_SUBJECT_PATTERN.test(subject)) {
    return { ok: false, reason: `the subject "${subject}" must start with a lowercase letter` };
  }
  return { ok: true };
}

export function isConventionalPrTitle(title: string): boolean {
  return checkPrTitle(title).ok;
}

/** A type-less slice/sequence prefix such as `S5 ·`, `S5:`, `[S5]`, `S5 -`, `#12 —`. */
const SLICE_PREFIX = /^\s*(?:\[([A-Za-z]{0,3}\d+[A-Za-z]?)\]|([A-Za-z]{0,3}\d+[A-Za-z]?)\s*[·:\-–—|])\s*/;
/** A near-miss type: wrong case or stray spacing, e.g. `Feat: x`, `FIX : x`, `feat(ui) : x`. */
const LOOSE_HEADER = /^([A-Za-z]+)(\([^()\r\n]+\))?(!)?\s*:\s*(.+)$/;

const TYPE_HINTS: ReadonlyArray<[RegExp, PrTitleType]> = [
  [/^(fix|fixes|fixed|bugfix|hotfix|repair|resolve|correct)\b/i, "fix"],
  [/^(docs?|document)\b/i, "docs"],
  [/^(tests?)\b/i, "test"],
  [/^(refactor|restructure|extract|rename)\b/i, "refactor"],
  [/^(perf|speed up|optimi[sz]e)\b/i, "perf"],
];

function lowerFirst(s: string): string {
  return s.length > 0 && /[A-Z]/.test(s.charAt(0)) && !/^[A-Z]{2,}/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s;
}

function fixSubject(subject: string): string {
  const s = lowerFirst(subject.trim());
  // An all-caps leading word (an acronym like `API`) can't be lowercased without changing meaning;
  // fall back to prefixing a neutral lowercase verb-free marker the grammar accepts.
  return PR_TITLE_SUBJECT_PATTERN.test(s) ? s : `update ${s}`;
}

/** GitHub rejects a PR title longer than this; a normalized title must never exceed it. */
export const PR_TITLE_MAX_LENGTH = 256;

/** Assemble `header + subject + suffix`, truncating only the subject so the whole fits the limit. */
function build(header: string, subject: string, suffix: string): string {
  const room = PR_TITLE_MAX_LENGTH - header.length - suffix.length;
  const chars = Array.from(subject);
  const s = chars.length > room ? `${chars.slice(0, Math.max(1, room - 1)).join("").trimEnd()}…` : subject;
  return `${header}${s}${suffix}`;
}

/**
 * Derive a conventional title from a free-form one. Returns the input unchanged when it already
 * conforms. The result never exceeds `PR_TITLE_MAX_LENGTH` (the subject is truncated). Never throws; always returns a title that passes `checkPrTitle` (for a non-blank input).
 *   `S5 · port nwf models to defineFlow` → `feat: port nwf models to defineFlow (S5)`
 *   `Feat: Add x`                         → `feat: add x`
 *   `Fix crash on boot`                   → `fix: crash on boot`… (type inferred from the lead verb)
 */
export function normalizePrTitle(title: string): string {
  const raw = title.trim().replace(/\s+/g, " ");
  if (raw === "" || isConventionalPrTitle(raw)) return raw;

  let rest = raw;
  let slice: string | null = null;
  const sp = SLICE_PREFIX.exec(rest);
  if (sp) {
    slice = sp[1] ?? sp[2] ?? null;
    rest = rest.slice(sp[0].length);
  }
  const suffix = slice ? ` (${slice})` : "";

  const loose = LOOSE_HEADER.exec(rest);
  if (loose) {
    const t = (loose[1] ?? "").toLowerCase();
    if (isType(t)) return build(`${t}${loose[2] ?? ""}${loose[3] ?? ""}: `, fixSubject(loose[4] ?? ""), suffix);
  }

  let type: PrTitleType = "feat";
  for (const [re, t] of TYPE_HINTS) {
    const m = re.exec(rest);
    if (m) {
      type = t;
      // Drop a lead word that merely restates the type (`Fix crash` → `fix: crash`).
      const remainder = rest.slice(m[0].length).replace(/^[\s:\-–—]+/, "");
      if (remainder) rest = remainder;
      break;
    }
  }
  return build(`${type}: `, fixSubject(rest), suffix);
}
