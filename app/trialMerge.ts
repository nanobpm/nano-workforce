// Trial-merge integration gate (D3, issue #69).
//
// D3 catches semantic conflicts between concurrently-open PR heads: if they merge cleanly but the
// target repo's combined suite fails, a human/agent design decision is required. Textual merge
// conflicts are explicitly pass-through because D2/D6 own merge-exclusion and merge-train ordering.
import type { DataLayer } from "@nanobpm/urban";
import { isEpicBranch } from "./github.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";
import { parsePr } from "./prParse.ts";

const now = () => new Date().toISOString();

/** A failed merge-group check to re-verify: its job name and the workflow it failed in (null: unknown). */
export interface TrialCheck {
  name: string;
  workflowId: string | null;
}

export type TrialMergeResult = "clean" | "merge-conflict" | "suite-failed";
export type TrialMergeDecision = "proceed" | "escalate";

export interface TrialMergeHead {
  repo: string;
  prNumber: number | string;
  headRef?: string;
  headSha?: string;
}

export interface TrialMergeAuditRow {
  id: number;
  plan_key: string;
  wave: number;
  result: TrialMergeResult;
  heads: string | null;
  conflicts: string | null;
  failing: string | null;
  summary: string | null;
  job_key: string | null;
  resolved: number;
  created_at: string;
  updated_at: string;
}

export const TRIAL_MERGE_TASK_PREFIX = "trial-merge-wave-";

/** Issue #129 (tier 2): the trial-merge agent's per-check baseline for a `suite-failed` result.
 *  `failing` lists every failing check; `regressed` lists checks green on every head alone but red
 *  combined (emergent: D3's real subject); `inherited` lists checks already red on at least one head
 *  alone (a per-PR defect the owning head's loop fixes), each spelled exactly as in `failing`, and
 *  `inheritedHeads[i]` names the owning head(s) of `inherited[i]`. Check and attribution travel in
 *  separate fields, so no check name (whatever separators it contains) can collide with them. */
export interface TrialBaseline {
  failing?: readonly unknown[] | null;
  regressed?: readonly unknown[] | null;
  inherited?: readonly unknown[] | null;
  inheritedHeads?: readonly unknown[] | null;
}

const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** True when a `suite-failed` trial is fully explained by inherited failures: the agent reported
 *  `regressed: []`, a non-empty `failing` list of check names, and for EVERY failing check an
 *  `inherited` entry equal to it (exact match, no parsing) with a non-blank owning-head attribution
 *  at the same index of `inheritedHeads`. Anything missing, malformed, misaligned or uncovered is
 *  not inherited-only, so the trial escalates (fail safe). */
export function trialInheritedOnly(result: TrialMergeResult, baseline?: TrialBaseline | null): boolean {
  if (result !== "suite-failed" || !baseline) return false;
  const { failing, regressed, inherited, inheritedHeads } = baseline;
  if (!Array.isArray(regressed) || regressed.length !== 0) return false;
  if (!Array.isArray(failing) || failing.length === 0) return false;
  if (!Array.isArray(inherited) || inherited.length === 0) return false;
  if (!Array.isArray(inheritedHeads) || inheritedHeads.length !== inherited.length) return false;
  if (!failing.every(nonBlank) || !inherited.every(nonBlank) || !inheritedHeads.every(nonBlank)) return false;
  const names = new Set(failing.map((f) => f.trim()));
  const covered = new Set<string>();
  for (const entry of inherited) {
    const check = entry.trim();
    if (!names.has(check)) return false;
    covered.add(check);
  }
  return [...names].every((f) => covered.has(f));
}

/** Only a `suite-failed` trial with a check that regresses under combination escalates; a failure
 *  inherited from an individually-red head proceeds (issue #129). */
export function trialMergeDecision(result: TrialMergeResult, baseline?: TrialBaseline | null): TrialMergeDecision {
  if (result !== "suite-failed") return "proceed";
  return trialInheritedOnly(result, baseline) ? "proceed" : "escalate";
}

/** The deterministic failure classes an agent may fix without a human (issue #1998). */
export const TRIAL_REMEDIATION_CLASSES = ["build-order", "lockfile-drift", "missing-script"] as const;
export type TrialRemediationClass = (typeof TRIAL_REMEDIATION_CLASSES)[number];

/** The `remediationTarget` that names the wave's epic base branch instead of an owning PR. */
export const EPIC_BASE_TARGET = "epic-base";

export interface TrialRemediation {
  class: TrialRemediationClass;
  /** {@link EPIC_BASE_TARGET}, or the owning PR as `owner/repo#N`. */
  target: string;
  repo: string;
}

/** Whether a red trial gets an automatic fix attempt before a human is asked (issue #1998), or `null`
 *  to escalate. The class must be a known one, the target must be a head of THIS trial or an `epic/*`
 *  base, and the wave must not have had its one attempt: a fix that did not turn the trial green goes
 *  to a human instead of looping. The caller passes only a result the agent itself reported. */
export function trialRemediation(input: {
  remediation: unknown;
  target: unknown;
  heads: readonly TrialMergeHead[];
  repo?: string | null;
  baseBranch?: string | null;
  wave: number;
  attemptedWave?: number | null;
}): TrialRemediation | null {
  if (input.attemptedWave === input.wave) return null;
  const cls = TRIAL_REMEDIATION_CLASSES.find((c) => c === input.remediation);
  if (cls === undefined || !nonBlank(input.target)) return null;
  const target = input.target.trim();
  if (target === EPIC_BASE_TARGET) {
    const repo = input.repo || input.heads[0]?.repo;
    if (!repo || !input.baseBranch || !isEpicBranch(input.baseBranch)) return null;
    return { class: cls, target, repo };
  }
  const pr = parsePr(target);
  if (pr === null) return null;
  const head = input.heads.find((h) => h.repo.toLowerCase() === pr.repo.toLowerCase() && Number(h.prNumber) === pr.number);
  return head ? { class: cls, target: `${head.repo}#${pr.number}`, repo: head.repo } : null;
}

export function shouldRunTrialMerge(headCount: number, protocol: Pick<MergeProtocol, "land">): boolean {
  return headCount >= 2 && protocol.land.method !== "mergify-queue";
}

export function trialMergeTaskId(wave: number): string {
  return `${TRIAL_MERGE_TASK_PREFIX}${Math.max(0, Math.trunc(wave))}`;
}

/** Inverse of {@link trialMergeTaskId}: the wave a trial-merge escalation
 * `task_id` refers to, or `null` when `taskId` is not a trial-merge escalation
 * (e.g. an ordinary feature escalation). */
export function trialMergeWaveFromTaskId(taskId: string): number | null {
  if (!taskId.startsWith(TRIAL_MERGE_TASK_PREFIX)) return null;
  const suffix = taskId.slice(TRIAL_MERGE_TASK_PREFIX.length);
  if (!/^\d+$/.test(suffix)) return null;
  const wave = Number(suffix);
  return Number.isInteger(wave) && wave >= 0 ? wave : null;
}

const auditTable = (data: DataLayer) => data.table<TrialMergeAuditRow>("plan_trial_merges", "id");

/** All trial-merge audit rows for a plan (append-only D3 gate log, 014/021). Display-only read used
 *  by `pollUserTasks` to enrich the open `trial-merge-decision` escalation with its red summary. */
export const trialMergeAudits = (data: DataLayer, planKey: string) =>
  auditTable(data).find({ plan_key: planKey });

function jsonOrNull(v: unknown): string | null {
  if (v == null) return null;
  try {
    return JSON.stringify(v);
  } catch {
    return JSON.stringify(String(v));
  }
}

export async function recordTrialMergeAudit(
  data: DataLayer,
  row: {
    planKey: string;
    wave: number;
    result: TrialMergeResult;
    heads?: unknown;
    conflicts?: unknown;
    failing?: unknown;
    summary?: string | null;
    jobKey?: string | null;
    /** Record the row already resolved (an inherited-only red that needs no attention, issue #129). */
    resolved?: boolean;
  },
): Promise<number> {
  const ts = now();
  const table = auditTable(data);
  const jobKey = row.jobKey ?? null;
  if (jobKey) {
    const existing = (await table.find({ plan_key: row.planKey, job_key: jobKey })).sort((a, b) => b.id - a.id)[0];
    if (existing) {
      // Same job re-reporting (a retry before its wait subscription opened):
      // update in place — it is the same logical attempt, not a supersede.
      await table.update(existing.id, {
        result: row.result,
        heads: jsonOrNull(row.heads),
        conflicts: jsonOrNull(row.conflicts),
        failing: jsonOrNull(row.failing),
        summary: row.summary ?? null,
        ...(row.resolved ? { resolved: 1 } : {}),
        updated_at: ts,
      });
      return existing.id;
    }
  }
  // A fresh audit row for this wave supersedes every prior row for the same
  // (plan_key, wave): those are now history, so mark them resolved. Without this
  // the append-only log leaves an old red row in the page's "Needs attention"
  // tab forever, even after the wave was re-run clean (issue: the tab never
  // cleared). The newly-inserted row defaults `resolved = 0`, so a still-red
  // latest attempt keeps showing until it too is superseded or answered.
  //
  // Insert the new (unresolved) row FIRST, then resolve the older rows — never
  // the reverse. Resolving priors before the insert would leave the wave with
  // zero unresolved rows if the insert (or the process) failed in between,
  // silently clearing the "Needs attention" tab. Insert-first guarantees the
  // wave always has at least one unresolved row through the transition.
  const id = Number(
    await table.insert({
      plan_key: row.planKey,
      wave: row.wave,
      result: row.result,
      heads: jsonOrNull(row.heads),
      conflicts: jsonOrNull(row.conflicts),
      failing: jsonOrNull(row.failing),
      summary: row.summary ?? null,
      job_key: jobKey,
      resolved: row.resolved ? 1 : 0,
      created_at: ts,
      updated_at: ts,
    }),
  );
  for (const prior of await table.find({ plan_key: row.planKey, wave: row.wave })) {
    if (prior.id !== id && prior.resolved !== 1) await table.update(prior.id, { resolved: 1, updated_at: ts });
  }
  return id;
}

/** Append the outcome of a failed automatic fix to the wave's open red row, so the question the Tasks
 *  inbox shows (the newest unresolved row's summary) says what was tried (issue #1998). Idempotent. */
export async function noteTrialFixOutcome(data: DataLayer, planKey: string, wave: number, note: string): Promise<void> {
  const table = auditTable(data);
  const open = (await table.find({ plan_key: planKey, wave })).filter((r) => r.resolved !== 1).sort((a, b) => b.id - a.id)[0];
  if (!open || (open.summary ?? "").includes(note)) return;
  await table.update(open.id, { summary: [open.summary, note].filter(Boolean).join("\n\n"), updated_at: now() });
}

/** Mark every trial-merge audit row for `(planKey, wave)` resolved, so the epic
 * page's "Needs attention" tab stops surfacing it. Called when the wave's trial
 * escalation is answered — including a "proceed" override that records no
 * re-run row and so would otherwise leave the old red row pinned forever.
 * Returns the number of rows newly resolved. */
export async function resolveTrialMergeAttention(
  data: DataLayer,
  planKey: string,
  wave: number,
): Promise<number> {
  const table = auditTable(data);
  const ts = now();
  let resolved = 0;
  for (const r of await table.find({ plan_key: planKey, wave })) {
    if (r.resolved !== 1) {
      await table.update(r.id, { resolved: 1, updated_at: ts });
      resolved++;
    }
  }
  return resolved;
}

/** One CI job observed on a PR's own `pull_request` runs (which GitHub executes on the PR's TEST
 *  MERGE ref — the head merged with its base at trigger time). */
export interface PrRunJob {
  name: string;
  /** The owning run's workflow id: same-named jobs in DIFFERENT workflows are distinct gates. */
  workflowId: string;
  /** `completed` once finished; anything else is still running. */
  status: string | null;
  conclusion: string | null;
  /** When the owning workflow run was created (ISO). */
  runCreatedAt: string;
}

/** Pure (issue #1474): the trial-merge result of a PR's head merged with the CURRENT base ALONE,
 *  for the merge-group-eviction disambiguation (`EvictionPorts.trialMergeAlone`). The evidence is the
 *  PR's own `pull_request` CI, which runs on GitHub's test merge of head ⊕ base — so a run created
 *  after the base tip was committed exercised exactly "this PR alone with the current base", with no
 *  batch-mate in the tree.
 *   • `merge-conflict` — GitHub reports the PR unmergeable with its base.
 *   • `suite-failed`   — a named check failed (or timed out) on a run fresher than the base tip.
 *   • `clean`          — every named check passed on such a fresh run.
 *   • null             — no verdict: unknown base tip, no checks, a check without a fresh completed
 *                        run (stale evidence never decides — the eviction stays counted).
 *  Each check names its failing workflow: only that workflow's same-named jobs are evidence (a green
 *  `test` of an unrelated workflow never clears a failed one); a check with no workflow id → null.
 *  The latest fresh run of that workflow wins; every such gate must pass for `clean`. */
export function trialMergeFromPrRuns(input: {
  checks: readonly TrialCheck[];
  mergeable: boolean | null;
  baseTipAt: string | null;
  jobs: readonly PrRunJob[];
  /** Selected evidence runs that have not completed yet (e.g. still queued with no jobs listed). Any
   *  such run may hold a gate whose jobs are not visible yet, so it withholds a verdict. */
  incompleteRuns?: number;
}): TrialMergeResult | null {
  if (input.mergeable === false) return "merge-conflict";
  const tipMs = Date.parse(input.baseTipAt ?? "");
  if (!Number.isFinite(tipMs) || input.checks.length === 0) return null;
  if ((input.incompleteRuns ?? 0) > 0) return null;
  let failed = false;
  for (const check of input.checks) {
    if (check.workflowId === null || check.workflowId === "") return null;
    // Only the failing workflow's own jobs count; within it the latest fresh run wins.
    // Keep EVERY matching job of the latest run: jobs of one run share its timestamp, so two
    // same-named jobs in one run are both gates (a green first job never masks a red second one).
    const latest = new Map<string, { at: number; jobs: PrRunJob[] }>();
    for (const j of input.jobs) {
      if (j.name !== check.name || j.workflowId !== check.workflowId) continue;
      const at = Date.parse(j.runCreatedAt);
      if (!Number.isFinite(at) || at < tipMs) continue;
      const cur = latest.get(j.workflowId);
      if (cur === undefined || at > cur.at) latest.set(j.workflowId, { at, jobs: [j] });
      else if (at === cur.at) cur.jobs.push(j);
    }
    if (latest.size === 0) return null;
    // Every retained gate must be decided; any failure fails, any undecided gate gives no verdict.
    for (const j of [...latest.values()].flatMap((g) => g.jobs)) {
      if (j.status !== "completed") return null;
      if (j.conclusion === "failure" || j.conclusion === "timed_out") failed = true;
      else if (j.conclusion !== "success") return null;
    }
  }
  return failed ? "suite-failed" : "clean";
}

/** Pure (issue #1474 review): only the selected runs of a workflow a check names are evidence. An
 *  unrelated workflow still queued/unfinished must never withhold the verdict (its jobs can't decide
 *  any named gate), so the unfinished-run count and job fetch both scope to these runs. */
export function runsForChecks(runs: readonly PrWorkflowRun[], checks: readonly TrialCheck[]): PrWorkflowRun[] {
  const ids = new Set(checks.map((c) => c.workflowId).filter((id): id is string => id !== null && id !== ""));
  return runs.filter((r) => ids.has(r.workflowId));
}

/** A workflow run as listed by the Actions API, narrowed to the identity fields the trial runner needs. */
export interface PrWorkflowRun {
  id: string;
  workflowId: string;
  createdAt: string;
  /** The run's status (`completed` once finished); absent when unknown. */
  status?: string | null;
  /** The run's associated PRs, with the head/base SHAs GitHub recorded for each. */
  pullRequests: readonly { number: number; headSha: string | null; baseSha: string | null }[];
}

/** Pure (issue #1474): the runs that may serve as trial-merge evidence for `prNumber` at the current
 *  `headSha` ⊕ `baseSha` pair — only runs ASSOCIATED with this PR (a same-SHA run for another PR is no
 *  evidence) whose recorded head AND base match the current pair (a run against an older base is
 *  stale, however its timestamps look). Of those, only the LATEST run per workflow is kept, so a newer
 *  run still queued/unfinished (no completed jobs yet) yields no verdict instead of letting an older
 *  green run of the same workflow decide. Null base sha → nothing is evidence. */
export function selectTrialRuns(runs: readonly PrWorkflowRun[], prNumber: number, headSha: string, baseSha: string | null): PrWorkflowRun[] {
  if (baseSha === null) return [];
  const latest = new Map<string, PrWorkflowRun>();
  for (const run of runs) {
    const pr = run.pullRequests.find((p) => p.number === prNumber);
    if (pr === undefined || pr.headSha !== headSha || pr.baseSha !== baseSha) continue;
    const at = Date.parse(run.createdAt);
    if (!Number.isFinite(at)) continue;
    const cur = latest.get(run.workflowId);
    if (cur === undefined || at > Date.parse(cur.createdAt)) latest.set(run.workflowId, run);
  }
  return [...latest.values()];
}

/** Issue #1474: a paged GitHub listing (`{ total_count, <key>: [...] }`) is complete evidence only
 * when every reported entry was retrieved. A truncated (or count-less) page could hide a failing
 * gate, so callers must treat it as unreadable — no verdict — rather than as the full set. */
export function listingIncomplete(body: Record<string, unknown>, key: string): boolean {
  const items = body[key];
  if (!Array.isArray(items)) return true;
  const total = body.total_count;
  return typeof total !== "number" || total > items.length;
}

/** Split a wave's open heads into the trial set and the red-required-check heads it excludes.
 *  `isRed` resolves one head; a head whose state cannot be read (`null`) stays in the trial — the
 *  trial is the conservative gate, and dropping an unreadable head would skip D3 for it entirely. */
export async function partitionTrialHeads<H extends TrialMergeHead>(
  heads: readonly H[],
  isRed: (head: H) => Promise<boolean | null>,
): Promise<{ trial: H[]; red: H[] }> {
  const verdicts = await Promise.all(heads.map((h) => isRed(h).catch(() => null)));
  const trial: H[] = [];
  const red: H[] = [];
  for (const [i, h] of heads.entries()) {
    if (verdicts[i] === true) red.push(h);
    else trial.push(h);
  }
  return { trial, red };
}
