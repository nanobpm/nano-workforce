// nano-workforce — renumber a PR's own unmerged migration when the base brings a colliding prefix
// (issue #1909).
//
// Parallel PRs each take "the next free" migration prefix from the same `main`, so two open PRs can
// both add e.g. `287_*.sql`. The filenames don't textually conflict, so merging the base into the
// second PR is clean, yet `check:migrations` then fails on the shared prefix. The converge loop fixes
// this mechanically: when the base brings a migration with the same prefix as one this PR adds, the
// PR's OWN (not-yet-on-base) migration moves to the next free prefix and every reference to its old
// filename is updated. A migration already on the base is NEVER renumbered (it is immutable once
// merged, issue #357). Prefix blocks are not pre-assigned.
//
// This module is the pure planner; `scripts/renumber-migrations.ts` applies the plan to a checkout.

const PREFIX = /^(\d{3})_([^/]*\.sql)$/;

export interface MigrationRename {
  from: string;
  to: string;
}

function prefixOf(file: string): number | null {
  const m = PREFIX.exec(file);
  return m ? Number(m[1]) : null;
}

/**
 * Plan the renames for a branch whose migration listing is `branchFiles`, against the base whose
 * listing is `baseFiles` (both bare filenames). Only files the branch adds (absent from the base) are
 * ever renamed. From the FIRST branch-added file (in name order) whose prefix is already taken by a
 * base file or an earlier branch-added file, that file AND every later branch-added file move, in
 * order, to consecutive prefixes above every base AND branch prefix — so a later non-colliding migration
 * that depends on a renumbered one (e.g. an ALTER on its table) never ends up applying before it.
 * Pure; returns `[]` when nothing collides.
 */
export function planMigrationRenumber(baseFiles: readonly string[], branchFiles: readonly string[]): MigrationRename[] {
  const base = new Set(baseFiles);
  const used = new Set<number>();
  for (const f of baseFiles) {
    const p = prefixOf(f);
    if (p !== null) used.add(p);
  }
  const own = branchFiles.filter((f) => !base.has(f) && prefixOf(f) !== null).sort();
  let first = -1;
  for (let i = 0; i < own.length; i++) {
    const p = prefixOf(own[i] ?? "");
    if (p === null) continue;
    if (used.has(p)) {
      first = i;
      break;
    }
    used.add(p);
  }
  if (first < 0) return [];
  // Allocate above EVERY base and branch prefix (not just those seen before the collision): a
  // destination below a later branch file's prefix could already be occupied (sequential `git mv`
  // aborts) or equal its own source (a self-move), leaving a half-applied plan.
  for (const f of own) {
    const p = prefixOf(f);
    if (p !== null) used.add(p);
  }
  let next = Math.max(0, ...used) + 1;
  const renames: MigrationRename[] = [];
  for (const f of own.slice(first)) {
    if (next > 999) throw new Error(`no free 3-digit migration prefix left for ${f}`);
    const m = PREFIX.exec(f);
    if (!m) continue;
    renames.push({ from: f, to: `${String(next).padStart(3, "0")}_${m[2]}` });
    next += 1;
  }
  return renames;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite every reference to a renamed migration in `text`: the full filename and its stem (the name
 * without `.sql`). Only COMPLETE names match (not preceded/followed by a word character), so
 * `287_x` never rewrites inside `287_x_more`, and all renames apply in ONE pass, so a chained plan
 * (288→289 alongside 289→290) cannot re-rewrite an already-renamed reference. Returns the text
 * unchanged when it names none of them. */
export function rewriteMigrationReferences(text: string, renames: readonly MigrationRename[]): string {
  if (renames.length === 0) return text;
  const map = new Map<string, string>();
  for (const { from, to } of renames) map.set(from.slice(0, -".sql".length), to.slice(0, -".sql".length));
  const alts = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const re = new RegExp(`(?<![A-Za-z0-9_])(${alts.join("|")})(?![A-Za-z0-9_])`, "g");
  return text.replace(re, (stem: string) => map.get(stem) ?? stem);
}
