// nano-workforce — per-repo overlap-serialisation policy (issue #1279).
//
// Overlap detection (app/prOverlap.ts, #1134) serialises in-flight PRs that touch the same files.
// Under load it became the main brake on merges: shared test scenarios and docs serialised PRs that
// never collide in design, and a slow leader held every follower indefinitely. This module is the ONE
// source of the knobs that bound it, published per repo inside the merge-protocol descriptor
// (app/mergeProtocol.ts → `overlap`):
//
//   "overlap": { "ignore": ["tests/**", "**/*.md"], "maxLeaderRounds": 4, "maxLeaderEscalatedMinutes": 30 }
//
// `ignore` REPLACES the default ignored globs (lockfiles and CHANGELOG.md are always ignored).

/** Paths ignored by default: tests, scenario/docs Markdown and generated docs (#1279). */
export const DEFAULT_OVERLAP_IGNORE: readonly string[] = [
  "tests/**",
  "test/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.md",
  "docs/**",
];

export interface OverlapPolicy {
  /** Globs of changed files that never count toward an overlap. */
  ignore: readonly string[];
  /** Release a waiting follower once its leader has had MORE than this many convergence rounds. */
  maxLeaderRounds: number;
  /** Release a waiting follower once its leader has been `escalated` for more than this many minutes. */
  maxLeaderEscalatedMinutes: number;
}

export const DEFAULT_OVERLAP_POLICY: OverlapPolicy = {
  ignore: DEFAULT_OVERLAP_IGNORE,
  maxLeaderRounds: 4,
  maxLeaderEscalatedMinutes: 30,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 100_000 ? v : undefined;

/** Narrow an `overlap` descriptor block onto a policy, defaulting every missing/invalid field. Total. */
export function parseOverlapPolicy(raw: unknown): OverlapPolicy {
  if (!isRecord(raw)) return DEFAULT_OVERLAP_POLICY;
  const ignore = Array.isArray(raw.ignore)
    ? raw.ignore.filter((g): g is string => typeof g === "string" && g.trim() !== "").map((g) => g.trim())
    : undefined;
  return {
    ignore: ignore ?? DEFAULT_OVERLAP_IGNORE,
    maxLeaderRounds: positiveInt(raw.maxLeaderRounds) ?? DEFAULT_OVERLAP_POLICY.maxLeaderRounds,
    maxLeaderEscalatedMinutes: positiveInt(raw.maxLeaderEscalatedMinutes) ?? DEFAULT_OVERLAP_POLICY.maxLeaderEscalatedMinutes,
  };
}

const globCache = new Map<string, RegExp>();

/** Compile a path glob: `**` crosses directories (`a/**` matches everything under `a/`; a `**\/`
 * prefix matches zero or more directories), while `*` and `?` stay within one path segment. */
export function globToRegExp(glob: string): RegExp {
  const hit = globCache.get(glob);
  if (hit) return hit;
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const out = new RegExp(`^${re}$`);
  globCache.set(glob, out);
  return out;
}

/** Whether `path` matches any of `globs`. */
export function matchesAnyGlob(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}
