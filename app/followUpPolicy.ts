// Per-run follow-up policy lookup + freeze (issue #1259). Dependency-free of followUps.ts so the
// feature re-seed (app/feature.ts) can freeze a previous run's policy onto its PR without an import cycle.
import type { DataLayer } from "@nanobpm/urban";

export const FOLLOWUP_POLICIES = ["task", "dispatch", "off"] as const;
export type FollowUpPolicy = (typeof FOLLOWUP_POLICIES)[number];

/** Pure: narrow a request/descriptor value onto a policy (`undefined` when absent or invalid). */
export function parseFollowUpPolicy(v: unknown): FollowUpPolicy | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  return FOLLOWUP_POLICIES.find((p) => p === s);
}

/** Stored on a PR key to freeze "this run had NO override" (the repo default applies), so a later
 *  run's issue-keyed override can never leak into an earlier run's unharvested PR. */
export const FOLLOW_UP_POLICY_INHERIT = "inherit";

/** The per-run override for the first subject key that has a row; a frozen
 *  {@link FOLLOW_UP_POLICY_INHERIT} row stops the lookup and yields null (repo default). */
export function readFollowUpPolicy(data: DataLayer, subjectKeys: readonly (string | null)[]): FollowUpPolicy | null {
  for (const key of subjectKeys) {
    if (!key) continue;
    const row = data.source().db.all<{ policy: string }>("SELECT policy FROM followup_policies WHERE subject_key = ? COLLATE NOCASE", [key])[0];
    if (row?.policy === FOLLOW_UP_POLICY_INHERIT) return null;
    const p = row ? parseFollowUpPolicy(row.policy) : undefined;
    if (p) return p;
  }
  return null;
}

/** Freeze an issue's CURRENT policy onto the PR its previous run produced but that is not yet
 *  harvested (issue #1259 review), so a restart's set/clear of the issue-keyed override can never
 *  re-policy an earlier run's PR (harvested or not). Called by the feature re-seed (`startFeature`) right before it nulls
 *  `pr_key` — the one point every restart door passes through — so callers set/clear the issue-keyed
 *  override only AFTER admission. An existing PR-keyed row (a convergence-loop override or an earlier
 *  freeze) is never overwritten. Uses the table API only (no raw datasource). */
export async function freezeFollowUpPolicyOntoPr(data: DataLayer, subjectKey: string, prKey: string | null | undefined): Promise<void> {
  if (!prKey || prKey.toLowerCase() === subjectKey.toLowerCase()) return;
  // A harvested PR is frozen too (PR #1820 review): its approved follow-ups may still be awaiting
  // dispatch, and the dispatch-time check reads this PR-keyed row before the parent's override.
  const policies = data.table("followup_policies", "subject_key");
  if (await policies.get(prKey)) return;
  const row = await policies.get(subjectKey);
  const policy = (row ? parseFollowUpPolicy(row.policy) : undefined) ?? FOLLOW_UP_POLICY_INHERIT;
  await policies.insert({ subject_key: prKey, policy, updated_at: new Date().toISOString() });
}

/** The re-seed's other half (issue #1259 review): record the previous run's PR + its parent settings
 *  before `pr_key` is nulled, so a raise-only PR (never enrolled in `pull_requests`) stays discoverable
 *  by the follow-up harvest and keeps its parent. Cleanly harvested PRs and existing rows are left alone; a skipped harvest is still recorded.
 *  Always bumps `feature_runs.restarts` (even with no PR), the PR-independent restart evidence. */
export async function recordPriorRunPr(
  data: DataLayer,
  run: { feature_key: string; pr_key?: string | null; base_branch: string; converge?: number | null; auto_merge?: number | null },
): Promise<void> {
  // Restart evidence first, independent of whether the replaced run had a PR or was harvested
  // (PR #1546 review): a branch-only follow-up from a PR-less run must still be seen as ambiguous.
  const runs = data.table("feature_runs", "feature_key");
  const live = await runs.get(run.feature_key);
  if (live) await runs.update(run.feature_key, { restarts: Number(live.restarts ?? 0) + 1 });
  const prKey = run.pr_key;
  if (!prKey || prKey.toLowerCase() === run.feature_key.toLowerCase()) return;
  // A cleanly harvested PR needs no prior-run row (its follow-ups carry `parent_ref`). A SKIPPED
  // (unparsed) harvest leaves no follow-up rows, so record it: split-parent settlement must see that
  // incarnation and block on its unknowable remainder (#1765 review).
  const harvest = await data.table("followup_harvests", "pr_key").get(prKey);
  if (harvest && (harvest.skipped === null || harvest.skipped === undefined)) return;
  const prior = data.table("followup_prior_runs", "pr_key");
  if (await prior.get(prKey)) return;
  await prior.insert({
    pr_key: prKey,
    feature_key: run.feature_key,
    base_branch: run.base_branch,
    converge: Number(run.converge ?? 0) === 1 ? 1 : 0,
    auto_merge: Number(run.auto_merge ?? 0) === 1 ? 1 : 0,
    recorded_at: new Date().toISOString(),
  });
}
