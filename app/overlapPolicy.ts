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
//
// Areas and edit-anywhere files (issue #1293) live at the TOP level of the descriptor:
//
//   "areas": { "commands/plugins": ["src/commands/plugins/**"] },
//   "editAnywhere": ["tests/scenarios/**/*.md", "docs/generated/**"]
//
// Overlap works on UNITS: a changed file maps to the first area whose globs match it (`area:<name>`),
// or to itself when it is in no area. `editAnywhere` files never form a unit (append-style files:
// a rebase keeps both sides). Without either key, units are files — unchanged behaviour.
//
// Automatic ordering is OFF by default (issue #1496): overlaps are still detected and shown as
// `informational`, but they add no `pr_dependencies` edge (so no `waiting_deps`). The merge queue and
// the rebase agent handle the conflicts. A repo opts back into the old serialisation with
//
//   "overlap": { "serialize": true, "minSharedFiles": 3 }
//
// `minSharedFiles` (default 1) is the fewest shared significant files a pair needs before it is
// ordered; a smaller overlap stays informational. Explicit `Depends-on:` / `--dependsOn` always block.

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
  /** Order overlapping PRs with an automatic dependency edge (issue #1496: default false). */
  serialize: boolean;
  /** With `serialize`, the fewest shared significant files that order a pair (default 1). */
  minSharedFiles: number;
  /** Globs of changed files that never count toward an overlap. */
  ignore: readonly string[];
  /** Release a waiting follower once its leader has had MORE than this many convergence rounds. */
  maxLeaderRounds: number;
  /** Release a waiting follower once its leader has been `escalated` for more than this many minutes. */
  maxLeaderEscalatedMinutes: number;
  /** Named groups of globs (#1293): files in one area overlap as one unit. Absent = none. */
  areas?: Readonly<Record<string, readonly string[]>>;
  /** Globs of append-style files that never create an overlap edge (#1293). Absent = none. */
  editAnywhere?: readonly string[];
  /** Descriptor problems (invalid globs, ignored) surfaced in `nwf status` (#1293). */
  warnings?: readonly string[];
}

export const DEFAULT_OVERLAP_POLICY: OverlapPolicy = {
  serialize: false,
  minSharedFiles: 1,
  ignore: DEFAULT_OVERLAP_IGNORE,
  maxLeaderRounds: 4,
  maxLeaderEscalatedMinutes: 30,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 100_000 ? v : undefined;

/** Why a glob is unusable, or null when it is valid. The matcher supports only `*`, `**` and `?`, so
 * brace/bracket classes, escapes, absolute paths and `..` segments would silently never match. */
export function invalidGlobReason(glob: unknown): string | null {
  if (typeof glob !== "string") return "not a string";
  const g = glob.trim();
  if (g === "") return "empty";
  if (g.startsWith("/")) return "absolute path";
  if (/[[\]{}\\]/.test(g)) return "unsupported glob syntax ([], {} or \\)";
  if (g.split("/").includes("..")) return "'..' segment";
  return null;
}

/** Keep the valid globs of `raw` (a list), recording a warning per invalid entry. */
function validGlobs(raw: unknown, where: string, warnings: string[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    warnings.push(`${where}: not a list of globs — ignored`);
    return undefined;
  }
  const out: string[] = [];
  for (const g of raw) {
    const why = invalidGlobReason(g);
    if (why === null) out.push(String(g).trim());
    else warnings.push(`${where}: invalid glob ${JSON.stringify(g)} (${why}) — ignored`);
  }
  return out;
}

/** Parse the top-level `areas` / `editAnywhere` descriptor keys (#1293). Total: invalid globs and
 * malformed entries are dropped with a warning, never thrown. */
export function parseAreas(raw: { areas?: unknown; editAnywhere?: unknown }): Pick<OverlapPolicy, "areas" | "editAnywhere" | "warnings"> {
  const warnings: string[] = [];
  const out: { areas?: Record<string, string[]>; editAnywhere?: string[]; warnings?: string[] } = {};
  if (raw.areas !== undefined) {
    if (!isRecord(raw.areas)) warnings.push("areas: not an object — ignored");
    else {
      const areas: Record<string, string[]> = {};
      for (const [name, globs] of Object.entries(raw.areas)) {
        if (name.trim() === "") {
          warnings.push("areas: empty area name — ignored");
          continue;
        }
        const valid = validGlobs(globs, `areas.${name}`, warnings);
        if (valid && valid.length > 0) areas[name] = valid;
      }
      if (Object.keys(areas).length > 0) out.areas = areas;
    }
  }
  const edit = validGlobs(raw.editAnywhere, "editAnywhere", warnings);
  if (edit && edit.length > 0) out.editAnywhere = edit;
  if (warnings.length > 0) out.warnings = warnings;
  return out;
}

/** The unit a changed file counts as for overlap (#1293): `area:<name>` for the first area whose globs
 * match, `null` for an edit-anywhere file (never overlaps), else the file itself. The ONE mapping
 * every overlap consumer uses. */
export function overlapUnitOf(path: string, policy: Pick<OverlapPolicy, "areas" | "editAnywhere">): string | null {
  if (policy.editAnywhere && matchesAnyGlob(path, policy.editAnywhere)) return null;
  for (const [name, globs] of Object.entries(policy.areas ?? {})) if (matchesAnyGlob(path, globs)) return `area:${name}`;
  return path;
}

/** Whether an overlap unit is a declared shared AREA (`area:<name>`), not a single file (#1293).
 * A clean git merge proves nothing about an area: different files in one area merge cleanly by
 * construction, yet the area exists precisely to serialise them. */
export function isAreaUnit(unit: string): boolean {
  return unit.startsWith("area:");
}

/** Whether `path` is an edit-anywhere (append-style) file under `policy` (#1293). */
export function isEditAnywhere(path: string, policy: Pick<OverlapPolicy, "editAnywhere">): boolean {
  return policy.editAnywhere !== undefined && matchesAnyGlob(path, policy.editAnywhere);
}

/** Narrow an `overlap` descriptor block onto a policy, defaulting every missing/invalid field. Total. */
export function parseOverlapPolicy(raw: unknown): OverlapPolicy {
  if (!isRecord(raw)) return DEFAULT_OVERLAP_POLICY;
  const ignore = Array.isArray(raw.ignore)
    ? raw.ignore.filter((g): g is string => typeof g === "string" && g.trim() !== "").map((g) => g.trim())
    : undefined;
  return {
    serialize: raw.serialize === true,
    minSharedFiles: positiveInt(raw.minSharedFiles) ?? DEFAULT_OVERLAP_POLICY.minSharedFiles,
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
