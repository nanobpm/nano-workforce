// Compute repository ownership (issue #1705): the ONE resolution of "which repository does this
// measured command belong to" for the compute-usage read (app/computeUsage.ts). It replaces the old
// feature_runs/plans-only root lookup, which left PR convergence, child processes and delivery units
// unattributed.
//
// Ownership is WORKFLOW ownership: the repository of the run (feature, plan/epic, delivery unit, PR
// convergence) whose process instance issued the command. It is not the checkout the command ran in
// — an agent may clone a sibling repo, but its cost is charged to the run that asked for it. The
// projection records no checkout, so that is the only honest attribution.
//
// Evidence comes from EXISTING linkage only (the same identifiers as app/computeAttribution.ts):
//   - `feature_runs.process_key`, `plans.process_key`, `delivery_units.process_key` (a plan-task owns
//     its own child process), `pull_requests.process_key` (a convergence run) and
//     `rounds.process_instance_key` → the round's PR → that PR's repo (or the `owner/repo` of its key).
// Resolution, per command:
//   1. the command's OWN process instance (exact evidence) — `process`;
//   2. else its ROOT process instance (fallback) — `root`;
//   3. a level whose evidence names MORE than one repository is `ambiguous`: it stays `unknown`, and
//      never falls through to the root (that would charge an arbitrary sibling repo);
//   4. no evidence at either level — `unlinked`, `unknown`.
// Repos are compared case-insensitively (GitHub repo names are) and reported lower-cased, so the
// summary filter, the breakdown groups and every consumer (e.g. computeGuidance) agree.
//
// The read is bounded: only the distinct process keys of the rows in the window are looked up, in
// chunked `IN (…)` queries over indexed columns (migration 256 adds the two missing indexes). No
// transcript rescans, no external calls.
import type { SqliteDb } from "@nanobpm/urban";

export const REPO_SOURCES = ["process", "root", "ambiguous", "unlinked"] as const;
export type RepoSource = (typeof REPO_SOURCES)[number];

export interface RepoResolution {
  repo: string | null;
  source: RepoSource;
}

/** The canonical repo spelling used for grouping and filtering. */
export function normalizeRepo(repo: string | null | undefined): string | null {
  const v = (repo ?? "").trim().toLowerCase();
  return v === "" ? null : v;
}

/** `owner/repo` of a PR key `owner/repo#N`, else null. */
export function repoOfPrKey(prKey: string | null | undefined): string | null {
  const m = /^([^/#\s]+\/[^/#\s]+)#\d+$/.exec((prKey ?? "").trim());
  return m ? normalizeRepo(m[1]) : null;
}

const CHUNK = 500;

/** Every repository named by any linkage for each of `keys` (process instance keys). */
export function repoEvidence(db: SqliteDb, keys: Iterable<string | null | undefined>): Map<string, Set<string>> {
  const want = [...new Set([...keys].filter((k): k is string => typeof k === "string" && k !== ""))];
  const out = new Map<string, Set<string>>();
  const add = (key: string, repo: string | null) => {
    if (!repo) return;
    const set = out.get(key) ?? new Set<string>();
    set.add(repo);
    out.set(key, set);
  };
  for (let i = 0; i < want.length; i += CHUNK) {
    const chunk = want.slice(i, i + CHUNK);
    const ph = chunk.map(() => "?").join(",");
    for (const table of ["feature_runs", "plans", "delivery_units", "pull_requests"])
      for (const r of db.all<{ k: string; repo: string | null }>(`SELECT process_key AS k, repo FROM ${table} WHERE process_key IN (${ph})`, chunk))
        add(r.k, normalizeRepo(r.repo));
    for (const r of db.all<{ k: string; pr_key: string; repo: string | null }>(
      `SELECT r.process_instance_key AS k, r.pr_key, p.repo FROM rounds r LEFT JOIN pull_requests p ON p.pr_key = r.pr_key
        WHERE r.process_instance_key IN (${ph}) GROUP BY r.process_instance_key, r.pr_key`,
      chunk,
    ))
      add(r.k, normalizeRepo(r.repo) ?? repoOfPrKey(r.pr_key));
  }
  return out;
}

/** The ONE ownership decision for a command, given the evidence map. */
export function resolveRepo(evidence: ReadonlyMap<string, ReadonlySet<string>>, processKey: string | null, rootKey: string | null): RepoResolution {
  const levels: [string | null, RepoSource][] = [
    [processKey, "process"],
    [rootKey, "root"],
  ];
  for (const [key, source] of levels) {
    const repos = key ? evidence.get(key) : undefined;
    if (!repos || repos.size === 0) continue;
    if (repos.size > 1) return { repo: null, source: "ambiguous" };
    return { repo: [...repos][0] ?? null, source };
  }
  return { repo: null, source: "unlinked" };
}
