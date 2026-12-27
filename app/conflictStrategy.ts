// nano-workforce — per-repo conflict strategy: merge the base in, or rebase onto it (issue #1537).
//
// When a PR conflicts with (or falls behind) its base, the agent that brings it up to date — the
// merge loop's `senior:rebase`, plus `senior:fix-ci` and the convergence `senior:pr-review` round when
// they update the branch — follows ONE per-repo strategy, resolved here and never chosen by the agent:
//
//   - `merge` (default): merge `origin/<base>` into the branch, resolve conflicts once, push normally
//     (fast-forward, no force). Review threads and head-bound markers on earlier commits stay valid.
//   - `rebase`: rebase in place on the work branch and push with `--force-with-lease` — for repos that
//     forbid merge commits in PR history.
//
// Resolution order (`resolveConflictStrategy`):
//   1. the operator setting `NANO_CONFLICT_STRATEGY` (`owner/repo=merge;owner/other=rebase`);
//   2. the built-in seed (`DEFAULT_CONFLICT_STRATEGIES` — camunda/camunda forbids merge commits but has
//      no detectable `required_linear_history` rule, so it is seeded as `rebase`);
//   3. detection: `rebase` when the base branch's rules/protection include `required_linear_history`;
//   4. otherwise `merge`.

import { readEnv } from "./contracts.ts";

export type ConflictStrategy = "merge" | "rebase";

/** Where the resolved strategy came from (surfaced for logs/tests). */
export type ConflictStrategySource = "setting" | "seed" | "linear-history" | "default";

export interface ResolvedConflictStrategy {
  strategy: ConflictStrategy;
  source: ConflictStrategySource;
}

/** Built-in per-repo seed (lower-cased `owner/repo`). The operator setting overrides it. */
export const DEFAULT_CONFLICT_STRATEGIES: Readonly<Record<string, ConflictStrategy>> = {
  "camunda/camunda": "rebase",
};

function isStrategy(v: string): v is ConflictStrategy {
  return v === "merge" || v === "rebase";
}

/** Parse `NANO_CONFLICT_STRATEGY`: `owner/repo=merge;owner/other=rebase`. Repos are matched
 * case-insensitively; malformed entries are ignored. */
export function parseConflictStrategySetting(raw: string | undefined | null): Map<string, ConflictStrategy> {
  const out = new Map<string, ConflictStrategy>();
  for (const entry of (raw ?? "").split(/[;,\n]/)) {
    const eq = entry.indexOf("=");
    if (eq < 0) continue;
    const repo = entry.slice(0, eq).trim().toLowerCase();
    const value = entry.slice(eq + 1).trim().toLowerCase();
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo) || !isStrategy(value)) continue;
    out.set(repo, value);
  }
  return out;
}

/** The configured strategy for `repo` (setting, then seed), or null when none is configured. */
export function configuredConflictStrategy(
  repo: string,
  env: Record<string, string | undefined> = process.env,
): ResolvedConflictStrategy | null {
  const key = repo.trim().toLowerCase();
  const setting = parseConflictStrategySetting(readEnv("NANO_CONFLICT_STRATEGY", env)).get(key);
  if (setting) return { strategy: setting, source: "setting" };
  const seed = DEFAULT_CONFLICT_STRATEGIES[key];
  if (seed) return { strategy: seed, source: "seed" };
  return null;
}

export interface ConflictStrategyDeps {
  /** Does the base branch require linear history? `null` = unknown (treated as no). */
  requiresLinearHistory(repo: string, baseBranch: string): Promise<boolean | null>;
  env?: Record<string, string | undefined>;
}

/** Resolve the strategy for a PR's repo/base (see the module header for the order). Never throws: a
 * failed detection read falls back to `merge`. */
export async function resolveConflictStrategy(
  repo: string,
  baseBranch: string | null,
  deps: ConflictStrategyDeps,
): Promise<ResolvedConflictStrategy> {
  const configured = configuredConflictStrategy(repo, deps.env ?? process.env);
  if (configured) return configured;
  if (baseBranch) {
    try {
      if ((await deps.requiresLinearHistory(repo, baseBranch)) === true) {
        return { strategy: "rebase", source: "linear-history" };
      }
    } catch {
      // detection is best-effort — fall through to the default
    }
  }
  return { strategy: "merge", source: "default" };
}

/** The prompt section appended to every branch-updating agent job (rebase, fix-ci, review round). It
 * names the strategy so the agent never chooses it itself. */
export function renderConflictStrategyBrief(strategy: ConflictStrategy): string {
  return renderStrategyBody(strategy) + MIGRATION_RENUMBER_BRIEF;
}

/** Migration-prefix collisions across simultaneously open PRs (issue #1909): bringing the branch up to
 * date can pull in a base migration sharing a prefix with one this PR adds. The PR's own migration is
 * renumbered; a migration already on the base never is. */
export const MIGRATION_RENUMBER_BRIEF =
  "\n**Migration-prefix collisions — renumber your own migration.** If updating the branch brings in a base migration with the same numeric prefix as a migration this PR adds (the filenames differ, so git reports no conflict, but the repo's migration check fails), renumber **this PR's own, not-yet-merged** migration to the next free prefix above every prefix on the base, and update every reference to its old filename. **Never renumber a migration that is already on the base** — merged migrations are immutable. If the repo ships a helper for this (e.g. `npm run renumber:migrations -- <base ref>`), use it. Commit the renumber with the update.\n";

function renderStrategyBody(strategy: ConflictStrategy): string {
  const head =
    "\n\n---\n\n## Conflict strategy (authoritative): `" + strategy + "`\n\n" +
    "When you bring this branch up to date with its base or resolve a conflict with it, use this strategy — it is a per-repo setting, do not choose another.\n\n" +
    "**Base = the PR's BASE repository, never `origin`** (in a fork PR `origin` is the contributor's fork): fetch the base through a named remote — `git remote add nano-base https://github.com/<repo>.git 2>/dev/null || git remote set-url nano-base https://github.com/<repo>.git; git fetch nano-base <base>` — and integrate `FETCH_HEAD`. Pass `--repo <repo>` to every `gh` call. Pushes still go to `origin` (the PR head).\n\n";
  if (strategy === "merge") {
    return head +
      "- **Merge, never rebase.** GitHub's update-branch is allowed ONLY when your checkout has no unpushed commits or changes and `HEAD` equals the PR's remote head: `gh api -X PUT repos/<repo>/pulls/<n>/update-branch -f expected_head_sha=<head sha>`. It is asynchronous (202): poll `gh pr view <n> --repo <repo> --json headRefOid` until the head changes (for at most 5 minutes), then `git fetch origin <branch> && git merge --ff-only FETCH_HEAD` before continuing. If you have pending local fixes, or the head has not changed within those 5 minutes, merge the base locally instead (next bullet).\n" +
      "- With a conflict: `git fetch nano-base <base> && git merge FETCH_HEAD` on the work branch you are on, resolve the conflicts once, run the affected tests, commit the merge (`git commit -s`).\n" +
      "- Push normally (a fast-forward). **Never force-push** (`--force` / `--force-with-lease`) and never rebase or rewrite existing commits.\n";
  }
  return head +
    "- **Rebase in place** on the work branch you are on (`git fetch nano-base <base> && git rebase FETCH_HEAD`) — never on a scratch branch or a detached HEAD.\n" +
    "- Resolve conflicts, run the affected tests, and push with `git push --force-with-lease`. This repo forbids merge commits in PR history: never `git merge` the base into the branch.\n";
}

/** The strategy only when it is KNOWN (issue #1537 review): a configured strategy, or a linear-history
 * read that actually answered. `null` when detection could not answer (transport/read failure) — a
 * caller taking an irreversible merge-mode action (the behind-base update-branch remedy) must treat
 * `null` as "not merge", so a transient read failure never downgrades a rebase-only repo to merge. */
export async function resolveKnownConflictStrategy(
  repo: string,
  baseBranch: string,
  deps: ConflictStrategyDeps,
): Promise<ConflictStrategy | null> {
  const configured = configuredConflictStrategy(repo, deps.env ?? process.env);
  if (configured) return configured.strategy;
  try {
    const linear = await deps.requiresLinearHistory(repo, baseBranch);
    if (linear === true) return "rebase";
    if (linear === false) return "merge";
  } catch {
    // unknown — fall through
  }
  return null;
}
