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
 * ever renamed, and only when their prefix is already taken by a base file or by an earlier
 * branch-added file. Each one moves to the next prefix above every prefix in use, in name order, so
 * the PR's own migrations keep their relative apply order after the base's. Pure; returns `[]` when
 * nothing collides.
 */
export function planMigrationRenumber(baseFiles: readonly string[], branchFiles: readonly string[]): MigrationRename[] {
  const base = new Set(baseFiles);
  const used = new Set<number>();
  for (const f of baseFiles) {
    const p = prefixOf(f);
    if (p !== null) used.add(p);
  }
  const own = branchFiles.filter((f) => !base.has(f) && prefixOf(f) !== null).sort();
  const colliding: string[] = [];
  for (const f of own) {
    const p = prefixOf(f);
    if (p === null) continue;
    if (used.has(p)) colliding.push(f);
    else used.add(p);
  }
  let next = Math.max(0, ...used) + 1;
  const renames: MigrationRename[] = [];
  for (const f of colliding) {
    if (next > 999) throw new Error(`no free 3-digit migration prefix left for ${f}`);
    const m = PREFIX.exec(f);
    if (!m) continue;
    renames.push({ from: f, to: `${String(next).padStart(3, "0")}_${m[2]}` });
    next += 1;
  }
  return renames;
}

/** Rewrite every reference to a renamed migration in `text`: the full filename and its stem (the name
 * without `.sql`). Returns the text unchanged when it names none of them. */
export function rewriteMigrationReferences(text: string, renames: readonly MigrationRename[]): string {
  let out = text;
  for (const { from, to } of renames) {
    const fromStem = from.slice(0, -".sql".length);
    const toStem = to.slice(0, -".sql".length);
    out = out.split(fromStem).join(toStem);
  }
  return out;
}
