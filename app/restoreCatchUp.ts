// nano-workforce — catch-up after a restore (issue #2041).
//
// A restored database is OLDER than the engine: runs started since the backup have no row, live runs may
// have moved on, and runs that look active may have finished. This pass runs once, on the first boot after a
// restore, BEFORE the runtime hosts workers or the pollers start.
//
// It first suspends every live run on the engine. Then it rebuilds only what the engine states plainly:
//   1. live feature and PR runs: the row, its keys and its PR link;
//   2. open questions (answered ones are retired);
//   3. feature and PR runs that plainly completed.
//
// EVERY live run is held (app/restoreHolds.ts), and so is a run that ended without a known result, until the
// operator resumes or cancels it. Nothing decides here which run may go on. A PR whose run is lost goes to
// `restore_lost_prs`. The app stays restore-pending (app/restoreSwitch.ts) until the operator ends that.
//
// Nothing is marked orphaned here (that stays in `app/reconcile.ts`, which runs once the switch is cleared).
//
// The debt is a row in `app_restores` with no `caught_up_at`. An engine read that fails throws: the row
// stays owed and the app must not start on data it could not check. Every step is safe to repeat.
import type { DataLayer, EngineClient, HostContext, ProcessInstanceSnapshot, UserTaskSummary } from "@nanobpm/urban";
import { createUrbanApp } from "@nanobpm/urban/runtime";
import { resetAdjudications } from "./adjudications.ts";
import { recordAutoResolveEscalationsSource } from "./autoResolveEscalations.ts";
import { readCloserLook, retireAssessmentWait } from "./closerLook.ts";
import { featureEscalations, featureRuns, recordFeatureEscalation, snapshotPriorEpicMembership } from "./feature.ts";
import { freezeFollowUpPolicyOntoPr, recordPriorRunPr } from "./followUpPolicy.ts";
import { classifyPrLiveness, fetchPrState } from "./github.ts";
import { activeStatusesFor, baseStatusFieldFor, engineBackedBindings, keyFieldFor, trackingBindingFor } from "./instanceTracking.ts";
import { parseDependsOn, parsePr } from "./prParse.ts";
import { canonicalPrUrl, prs } from "./prSubmit.ts";
import { armReadinessWait } from "./readinessWait.ts";
import { isCoveredByFeatureLock, lockModeOf, lockRunKeyOf, normaliseRepo } from "./repoLockStore.ts";
import { deliveredPr, engineReadsCurrent, engineSuspension, processVariables, recordHold, rootsOf, type SetSuspension, searchInstances, suspendAll, treeOf } from "./restoreHolds.ts";
import { restorePending } from "./restoreSwitch.ts";
import { asSource, recordRunAgentSla } from "./runAgentSla.ts";
import { serialTx } from "./serialTx.ts";
import { MERGE_PROCESS_ID, PROCESS_ID } from "./serviceConfig.ts";

export interface CatchUpItem {
  table: string;
  key: string;
  /** What was done (`rebuilt`, `finished`), or why it was not (`held`, `notRecoverable`). */
  detail: string;
}

/** What one catch-up did, stored as JSON on the `app_restores` row and logged at boot. */
export interface CatchUpReport {
  backupAt: string;
  rebuilt: CatchUpItem[];
  finished: CatchUpItem[];
  /** The runs waiting for the operator to resume or cancel them; `key` is the process instance key. */
  held: CatchUpItem[];
  notRecoverable: CatchUpItem[];
}

export type PrLiveness = ReturnType<typeof classifyPrLiveness>;

export interface CatchUpDeps {
  data: DataLayer;
  engine: Pick<EngineClient, "searchProcessInstancesPage" | "searchElementInstances" | "searchVariablesPage" | "openUserTasks">;
  /** Suspends the runs that are held. */
  suspension?: SetSuspension;
  /** Waits until the engine's reads show everything that happened before. */
  readsCurrent?: () => Promise<void>;
  /** GitHub's view of a PR whose run ended while the app was away. */
  prLiveness?: (repo: string, number: number) => Promise<PrLiveness>;
  /** The full value of a variable the engine's search clipped. */
  fullVariable?: (variableKey: string) => Promise<string | undefined>;
  now?: () => Date;
}

type Vars = Record<string, unknown>;
/** A repo lock a held run must take before it goes on. */
interface NeededLock {
  runKey: string;
  exclusive: boolean;
}

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);
const repoOf = (v: unknown): string | null => (text(v)?.match(/^[^/\s#]+\/[^/\s#]+$/) ? text(v) : null);
const flag = (v: unknown): number => (v === true ? 1 : 0);
const record = (v: unknown): Vars => (typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : {});
/** The key a run takes its repo lock under. */
const lockKeyOf = (vars: Vars): string | null => lockRunKeyOf({ featureKey: text(vars.featureKey), planKey: text(vars.planKey), prKey: text(vars.prKey) });
/** The capability token in one of the URLs an agent was handed, so the rebuilt row keeps honouring it. */
function urlToken(v: unknown): string | null {
  const url = text(v);
  if (url === null || !URL.canParse(url)) return null;
  return text(new URL(url).searchParams.get("token"));
}

/** Pure: the `pull_requests.status` for a live loop, from the elements it is parked on. The pollers select
 *  their work by this status, so a parked loop with the wrong one would never be woken. */
export function livePrStatus(processId: string, parked: ReadonlySet<string>): string {
  if (processId === MERGE_PROCESS_ID) {
    if (parked.has("wait-merge-answer")) return "escalated";
    if (parked.has("gw-deps-wait")) return "waiting_deps";
    if (parked.has("gw-merge-wait")) return "waiting_merge";
    if (parked.has("eg-landed")) return "queued";
    return "merging";
  }
  if (parked.has("wait-answer")) return "escalated";
  // A review wait and an assessment wait are both woken by the review poller.
  if (["gw-review-wait", "wait-review", ...ASSESSMENT_WAIT].some((e) => parked.has(e))) return "waiting_review";
  return "converging";
}

/** Pure: the status of a live feature run whose outcome is settled, or about to be, in the app alone. Null when it
 *  is not that far, still asks the operator, or delivered a PR. Rebuilt as `running`, it would end as "nothing to do". */
export function endingFeatureStatus(vars: Vars, parked: ReadonlySet<string>, tasks: ReadonlySet<string | undefined>, knownPr: string | null): string | null {
  const last = parked.has("lock-release");
  if (vars.featureStatus === "blocked") {
    if (tasks.has("feature-blocked")) return null;
    // Before its last step it has yet to ask the operator, or to record the answer.
    return last ? "blocked" : "awaiting_operator";
  }
  if (!last || deliveredPr(vars) !== null || knownPr !== null) return null;
  return vars.featureStatus === "opened" ? "opened" : "running";
}

const ASSESSMENT_WAIT = ["gw-assessment-wait", "wait-assessment"];

/** The backups this database still has to catch up from, oldest first. */
async function owedRestores(data: DataLayer): Promise<{ id: number; backup_at: string }[]> {
  return await data.open().query<{ id: number; backup_at: string }>("SELECT id, backup_at FROM app_restores WHERE caught_up_at IS NULL ORDER BY backup_at, id");
}

/** Bring a restored database up to date with the engine. Null when no catch-up is owed. */
export async function catchUpAfterRestore(deps: CatchUpDeps): Promise<CatchUpReport | null> {
  const owed = await owedRestores(deps.data);
  if (owed.length === 0) return null;
  await (deps.readsCurrent ?? engineReadsCurrent)();
  const run = new CatchUp(deps, owed[0].backup_at);
  const report = await run.run();
  // In one step: a row that is closed here is not looked at again, so a catch-up cut short must not leave one closed
  // without its report and its place on the lost list. A PR missing there is started again once the switch is cleared.
  await serialTx(deps.data.open(), async (q) => {
    for (const { sql, params } of run.closures) await q.exec(sql, params);
    for (const item of report.notRecoverable.filter((i) => i.table === "pull_requests")) {
      await q.exec("INSERT OR IGNORE INTO restore_lost_prs (pr_key) VALUES (?)", [item.key]);
    }
    await q.exec("UPDATE app_restores SET caught_up_at = ?, report = ? WHERE caught_up_at IS NULL", [run.at(), JSON.stringify(report)]);
  });
  return report;
}

class CatchUp {
  private readonly report: CatchUpReport;
  /** Live instances by key, child processes included. */
  private live = new Map<string, ProcessInstanceSnapshot>();
  /** The live instances the backup cannot know. */
  private startedSince = new Set<string>();
  /** The rows without a run to close, written together with the report. */
  readonly closures: { sql: string; params: (string | number)[] }[] = [];

  private readonly deps: CatchUpDeps;
  private readonly backupAt: string;

  constructor(deps: CatchUpDeps, backupAt: string) {
    this.deps = deps;
    this.backupAt = backupAt;
    this.report = { backupAt, rebuilt: [], finished: [], held: [], notRecoverable: [] };
  }

  at(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /** The backup time is this app's clock, a start date the engine's: look back a little further. */
  private since(): string {
    return new Date(Date.parse(this.backupAt) - CLOCK_SKEW_MS).toISOString();
  }

  async run(): Promise<CatchUpReport> {
    // A decision made before the backup says nothing about the run now. An undecided hold stays: its run is suspended,
    // also when the search does not show it.
    await this.deps.data.open().exec("DELETE FROM restore_holds WHERE resolution IS NOT NULL");
    // The runs the backup knows are suspended by key, so none of them counts as over because a search missed it.
    const known = (await this.activeRows()).flatMap(({ keyField, rows }) => rows.map((r) => String(r[keyField] ?? "")).filter((k) => k !== ""));
    this.live = await suspendAll(this.deps.engine, this.deps.suspension ?? engineSuspension, known);
    for (const state of ["ACTIVE", "SUSPENDED"]) {
      for (const i of await searchInstances(this.deps.engine, { state, startDate: { $gte: this.since() } })) this.startedSince.add(i.processInstanceKey);
    }
    // Merge loops after convergence loops: a PR whose convergence loop is only just ending belongs to its merge
    // loop. Every other run last: whether a feature run's PR has a record is only known once the live PRs have theirs.
    const idOf = (key: string) => this.live.get(key)?.processDefinitionId ?? "";
    const rank = (key: string) => (idOf(key) === PROCESS_ID ? 0 : idOf(key) === MERGE_PROCESS_ID ? 1 : 2);
    for (const key of rootsOf(this.live).sort((a, b) => rank(a) - rank(b))) {
      const id = idOf(key);
      if (id === PROCESS_ID || id === MERGE_PROCESS_ID) await this.rebuildPr(id, key);
      else if (id === "feature") await this.rebuildFeature(key);
      else await this.holdOther(id, key);
    }
    await this.taskEscalations();
    await this.finishEndedRows();
    await this.endedSinceBackup();
    return this.report;
  }

  private async variables(key: string): Promise<Vars> {
    return await processVariables(this.deps.engine, key, this.deps.fullVariable);
  }

  private async parked(key: string): Promise<Set<string>> {
    return new Set((await this.deps.engine.searchElementInstances({ processInstanceKey: key, state: "ACTIVE" })).map((e) => e.elementId));
  }

  private note(kind: "rebuilt" | "finished" | "held" | "notRecoverable", table: string, key: string, detail: string): void {
    this.report[kind].push({ table, key, detail });
  }

  /** Insert the row, or correct it when it differs. `fresh` holds what the instance was started with: a row of
   *  this very instance has newer or better values. A row of an EARLIER run says nothing about this one, so it
   *  takes `fresh` too, and `reset` clears what else that run left behind. */
  private async upsert(table: string, pk: string, key: string, facts: Vars, fresh: Vars, reset: Vars): Promise<void> {
    const rows = this.deps.data.table<Vars>(table, pk);
    const existing = await rows.get(key);
    if (!existing) {
      const at = this.at();
      await rows.insert({ [pk]: key, ...fresh, ...facts, created_at: at, updated_at: at });
      this.note("rebuilt", table, key, "row recreated from its live process instance");
      return;
    }
    if (Object.entries(facts).every(([k, v]) => existing[k] === v)) return;
    const replaced = existing.process_key !== facts.process_key;
    await rows.update(key, { ...(replaced ? { ...reset, ...fresh } : {}), ...facts, updated_at: this.at() });
    this.note("rebuilt", table, key, `updated from its live process instance (${String(existing.status)} -> ${String(facts.status)})`);
  }

  /** The settings of a run the app has no record of, which are kept beside its row. */
  private async runSettings(subject: string, kind: "pr" | "feature", vars: Vars): Promise<void> {
    const sla = (timeout: string | null, source: unknown) => (timeout === null ? null : { timeout, source: asSource(text(source) ?? "default") });
    const run = sla(text(vars.agentSlaTimeout), vars.agentSlaSource);
    if (run !== null) await recordRunAgentSla(this.deps.data, subject, run, sla(text(vars.implementAgentSlaTimeout), vars.implementAgentSlaSource));
    // A merge loop does not carry the next one.
    if (typeof vars.autoResolveEscalations !== "boolean") return;
    // Without a source it counts as the operator's explicit choice, which nothing overrides.
    await recordAutoResolveEscalationsSource(this.deps.data, `${kind}:${subject}`, vars.autoResolveEscalationsSource === "default" ? "default" : "explicit");
  }

  /** Hold the suspended run `root`. */
  private async hold(
    root: string,
    of: { table: string; rowKey: string | null; repo: string | null; reasons: string[]; resumable: boolean; lock?: NeededLock | null; runKey?: string | null },
  ): Promise<void> {
    let { resumable } = of;
    const reasons = [...of.reasons];
    if (of.lock) reasons.push(LOCK_REASON);
    const tree = treeOf(this.live, root);
    for (const i of tree) {
      if (i.processDefinitionId !== "prerequisite-wait") continue;
      if ((await this.deps.data.table<Vars>("feature_prerequisites", "subject_key").find({ [keyFieldFor("feature_prerequisites")]: i.processInstanceKey })).length > 0) continue;
      // Nothing would ever wake it.
      reasons.push("the app has no record of the prerequisites it waits for, so it can only be cancelled");
      resumable = false;
    }
    const processId = this.live.get(root)?.processDefinitionId ?? "";
    const reason = reasons.join("; ");
    await recordHold(this.deps.data, {
      root_key: root,
      process_id: processId,
      table_name: of.table,
      row_key: of.rowKey,
      repo: of.repo,
      lock_run_key: of.lock?.runKey ?? null,
      run_key: of.runKey ?? null,
      exclusive: of.lock?.exclusive === true ? 1 : 0,
      reason,
      resumable: resumable ? 1 : 0,
      instances: JSON.stringify([...new Set([root, ...tree.map((i) => i.processInstanceKey)])]),
      held_at: this.at(),
    });
    this.note("held", of.table || processId, root, `${of.rowKey ?? processId}: ${reason}`);
  }

  /** The repo lock a run must have but which the database does not show it to have. Null when it is there, or
   *  when the lock of its feature run covers this one. The step a run is seen at proves nothing: the search may be out of date,
   *  and a run seen waiting for its lock may have got it and gone on. */
  private async missingLock(processId: string, key: string, vars: Vars, repo: string): Promise<NeededLock | null> {
    const runKey = lockKeyOf(vars);
    if (runKey === null) return null;
    const merging = processId === MERGE_PROCESS_ID;
    const [row] = await this.deps.data
      .open()
      .query<{ state: string; process_key: string | null }>("SELECT state, process_key FROM repo_locks WHERE repo = ? COLLATE NOCASE AND run_key = ?", [normaliseRepo(repo), runKey]);
    // A merge loop goes on under the lock of its convergence loop. A lock this very run gave up stays given up.
    if (row?.state === "held" && (merging || row.process_key === key)) return null;
    if (!merging && row?.state === "released" && row.process_key === key) return null;
    if (text(vars.prKey) !== null && (await isCoveredByFeatureLock(this.deps.data, repo, runKey))) return null;
    return { runKey, exclusive: lockModeOf(vars.lockMode) === "exclusive" };
  }

  private async rebuildPr(processId: string, key: string): Promise<void> {
    const { data } = this.deps;
    const merging = processId === MERGE_PROCESS_ID;
    const vars = await this.variables(key);
    const parked = await this.parked(key);
    const pr = parsePr(vars.prKey);
    if (!pr) return await this.hold(key, { table: "", rowKey: null, repo: null, reasons: ["the live instance carries no readable prKey, so it can only be cancelled"], resumable: false });
    const status = livePrStatus(processId, parked);
    const at = this.at();
    const before = await prs(data).get(pr.prKey);
    const same = before?.process_key === key;
    const round = int(vars.round) ?? (same ? before?.current_round : null) ?? 1;
    const facts: Vars = { status, process_key: key, current_round: round };
    if (before && (before.status !== status || !same)) facts.outcome = null;
    // A merge loop only starts for a converged PR whose merge was requested.
    if (merging) Object.assign(facts, { converged_at: (same ? before?.converged_at : null) ?? at, merge_requested: (same ? before?.merge_requested : null) ?? 1 });
    // A PR that no longer waits for an assessment must not be taken for one that does.
    if (!ASSESSMENT_WAIT.some((e) => parked.has(e)) && readCloserLook(data, pr.prKey)?.phase === "awaiting") retireAssessmentWait(data, pr.prKey, null);
    if (status === "waiting_review" && (!same || before?.status !== status)) facts.waiting_since = at;
    if (status === "waiting_deps" && (!same || before?.status !== status)) facts.waiting_deps_since = at;
    if (!same) {
      await resetAdjudications(data, pr.prKey);
      await this.runSettings(pr.prKey, "pr", vars);
    }
    const fresh: Vars = {
      repo: pr.repo,
      number: pr.number,
      url: text(vars.prUrl) ?? canonicalPrUrl(pr.repo, pr.number),
      title: text(vars.title) ?? before?.title ?? null,
      abandon_token: urlToken(vars.abandonUrl) ?? crypto.randomUUID(),
      root_request_key: text(vars.rootRequestKey),
      merge_requested: flag(vars.autoMerge),
      // The merge stage does not carry these. Its key is new whether the backup's run went on to it or a later
      // run did, so the backup's values stay, and the hold tells the operator to check them.
      ...(merging && before
        ? {}
        : {
            max_rounds: int(vars.maxRounds),
            merge_human_approval: flag(vars.humanApproval),
            human_approval_submitted: flag(vars.humanApproval),
            auto_resolve_escalations: flag(vars.autoResolveEscalations),
          }),
      custom_instructions: text(vars.customInstructions) === null ? 0 : 1,
      custom_instructions_text: text(vars.customInstructions),
    };
    await this.upsert("pull_requests", "pr_key", pr.prKey, facts, fresh, PRIOR_PR_RUN);
    const waitKey = text(vars.readinessWaitKey);
    if (status === "waiting_review" && waitKey !== null) await armReadinessWait(data, pr.prKey, waitKey);
    await this.declaredDependencies(pr.prKey, vars.dependsOn);
    await this.prEscalations(pr.prKey, round, status === "escalated", vars);
    const reasons = [merging ? `${PR_REASON}; check also its rounds, its human approval and the answers to its escalations` : PR_REASON];
    await this.hold(key, { table: "pull_requests", rowKey: pr.prKey, repo: pr.repo, reasons, resumable: true, lock: await this.missingLock(processId, key, vars, pr.repo), runKey: lockKeyOf(vars) });
  }

  /** The PRs this one was submitted to wait for travel with the instance. As in `unionDependencies`, a declared
   *  dependency is never left on an automatic edge, which the app may release before the prerequisite merges. */
  private async declaredDependencies(prKey: string, declared: unknown): Promise<void> {
    for (const dep of parseDependsOn(declared)) {
      if (dep === prKey) continue;
      const res = await this.deps.data.open().exec(
        `INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES (?, ?, ?, NULL)
         ON CONFLICT (pr_key, depends_on_key) DO UPDATE SET source = NULL WHERE source IS NOT NULL`,
        [prKey, dep, this.at()],
      );
      if (res.changed > 0) this.note("rebuilt", "pr_dependencies", prKey, `depends on ${dep}`);
    }
  }

  /** The question a parked loop asks lives in `escalations`; the answer names it by id. */
  private async prEscalations(prKey: string, round: number, parked: boolean, vars: Vars): Promise<void> {
    const db = this.deps.data.open();
    const table = this.deps.data.table<Vars>("escalations", "id");
    const id = int(vars.escalationId);
    const open = await db.query<{ id: number }>("SELECT id FROM escalations WHERE pr_key = ? AND status = 'open' ORDER BY id DESC", [prKey]);
    // Without an id (an older instance) the newest open question is the one being asked.
    const current = parked ? (id === null ? open[0]?.id : open.find((e) => e.id === id)?.id) : undefined;
    for (const e of open) {
      if (e.id === current) continue;
      await db.exec("UPDATE escalations SET status = 'stale' WHERE id = ? AND status = 'open'", [e.id]);
      this.note("finished", "escalations", String(e.id), `${prKey}: answered or superseded since the backup; the answer itself is lost`);
    }
    if (!parked || current !== undefined) return;
    const free = id !== null && !(await table.get(id));
    const question = text(vars.question);
    await table.insert({
      ...(free ? { id } : {}),
      pr_key: prKey,
      round_no: round,
      kind: "question",
      question: question ?? "The question was asked after the last backup and is lost. Check the PR, then answer to continue.",
      status: "open",
      asked_at: this.at(),
    });
    this.note("rebuilt", "escalations", prKey, "open question recreated");
    if (question === null) this.note("notRecoverable", "escalations", prKey, "the text of the open question");
  }

  /** The open user tasks of a run, its child processes included. */
  private async openTasksOf(root: string): Promise<UserTaskSummary[]> {
    const out: UserTaskSummary[] = [];
    for (const i of treeOf(this.live, root)) out.push(...(await this.deps.engine.openUserTasks({ processInstanceKey: i.processInstanceKey })));
    return out;
  }

  private async rebuildFeature(key: string): Promise<void> {
    const vars = await this.variables(key);
    const parked = await this.parked(key);
    const tasks = new Set((await this.openTasksOf(key)).map((t) => t.elementId));
    const issue = parsePr(vars.featureKey);
    if (!issue) return await this.hold(key, { table: "", rowKey: null, repo: null, reasons: ["the live instance carries no readable featureKey, so it can only be cancelled"], resumable: false });
    const parkedStatus = tasks.has("escalation")
      ? "escalated"
      : tasks.has("feature-blocked")
        ? "awaiting_operator"
        : parked.has("gw-wait-lock") || parked.has("lock-drain-escalation")
          ? "waiting_lock"
          : "running";
    const pr = deliveredPr(vars);
    const before = await featureRuns(this.deps.data).get(issue.prKey);
    const same = before?.process_key === key;
    const prKey = pr?.prKey ?? (same ? before?.pr_key : null) ?? null;
    const ending = endingFeatureStatus(vars, parked, tasks, prKey);
    // The run hands its PR over and stays on that status while its own instance winds down.
    const status = ending ?? (pr !== null && parkedStatus === "running" ? (vars.converge === true ? "converging" : "opened") : parkedStatus);
    if (!same) {
      // As a dispatch does before it reuses the row: keep what follow-ups of the earlier run's PR need.
      if (before) {
        await freezeFollowUpPolicyOntoPr(this.deps.data, issue.prKey, before.pr_key);
        await recordPriorRunPr(this.deps.data, { ...before, feature_key: issue.prKey });
        await snapshotPriorEpicMembership(this.deps.data, issue.prKey, before.pr_key, this.at());
        await this.deps.data.open().exec("DELETE FROM epic_member_runs WHERE feature_key = ?", [issue.prKey]);
      }
      await this.runSettings(issue.prKey, "feature", vars);
    }
    const facts: Vars = { status, process_key: key, pr_key: prKey };
    await this.upsert("feature_runs", "feature_key", issue.prKey, facts, {
      repo: issue.repo,
      issue_number: issue.number,
      issue_url: text(vars.issueUrl) ?? `https://github.com/${issue.repo}/issues/${issue.number}`,
      base_branch: text(vars.baseBranch) ?? "main",
      converge: flag(vars.converge),
      auto_merge: flag(vars.autoMerge),
      human_approval: flag(vars.humanApproval),
      auto_resolve_escalations: flag(vars.autoResolveEscalations),
      custom_instructions: text(vars.customInstructions),
      launched_at: text(vars.launchedAt),
    }, PRIOR_FEATURE_RUN);
    // Its hand-over would start that PR without its dependencies.
    const unlinked = vars.converge === true && prKey !== null && !(await prs(this.deps.data).get(prKey));
    const reasons = [unlinked ? `the database has no record of its PR ${prKey}, so it can only be cancelled: check the PR and submit it yourself` : FEATURE_REASON];
    await this.hold(key, { table: "feature_runs", rowKey: issue.prKey, repo: issue.repo, reasons, resumable: !unlinked, lock: await this.missingLock("feature", key, vars, issue.repo), runKey: lockKeyOf(vars) });
  }

  /** Every other kind of run keeps records only the app has (tasks, needs, steps, requests): held as it is. */
  private async holdOther(processId: string, key: string): Promise<void> {
    const vars = await this.variables(key);
    const table = tableOf(processId);
    const repo = table === "delivery_graph_runs" ? null : (repoOf(vars.repo) ?? parsePr(vars.planKey)?.repo ?? null);
    if (table === undefined) {
      const since = this.startedSince.has(key);
      const reasons = [since ? "it was started after the backup and what it recorded existed only in the app, so it can only be cancelled" : "what it did since the backup may be missing from the app"];
      return await this.hold(key, { table: "", rowKey: null, repo, reasons, resumable: !since });
    }
    const [row] = await this.deps.data.table<Vars>(table, keyColumn(table)).find({ [keyFieldFor(table)]: key });
    if (!row) {
      return await this.hold(key, { table: "", rowKey: null, repo, reasons: ["the app has no record of it, so it can only be cancelled"], resumable: false });
    }
    const reasons = ["what it recorded in the app since the backup is lost"];
    const parked = await this.parked(key);
    const status = await this.otherStatus(table, row, vars, parked);
    if (status === null) reasons.push("it needs those records to go on, so it can only be cancelled");
    else await this.deps.data.open().exec(`UPDATE "${table}" SET "${baseStatusFieldFor(table)}" = ? WHERE "${keyFieldFor(table)}" = ?`, [status, key]);
    const lock = table === "plans" && repo !== null ? await this.missingLock(processId, key, vars, repo) : null;
    await this.hold(key, { table, rowKey: text(row[keyColumn(table)]), repo, reasons, resumable: status !== null, lock, runKey: table === "plans" ? lockKeyOf(vars) : null });
  }

  /** The status a held run of another kind has when it goes on; null when the app lacks what it needs. */
  private async otherStatus(table: string, row: Vars, vars: Vars, parked: ReadonlySet<string>): Promise<string | null> {
    switch (table) {
      case "plans": {
        // `waveCount` is set by the step that records the plan: before it, the epic is still planning.
        if (int(vars.waveCount) === null) return "planning";
        return (await this.deps.data.table<Vars>("plan_tasks", "id").find({ plan_key: row.plan_key })).length > 0 ? "dispatched" : null;
      }
      case "delivery_graph_runs":
        // The locks of its steps would be missing too.
        return Object.values(record(vars.nodeInputs)).some((n) => text(record(record(n).lock).repo) !== null) ? null : "running";
      case "triage_runs":
        if (parked.has("triage-review")) return "awaiting_review";
        // Without the request, no reply can be matched to it.
        if (parked.has("gw-reply") || parked.has("wait-reply")) return text(row.info_requested_at) === null ? null : "awaiting_author";
        return ["record-video", "video", "mark-recording"].some((e) => parked.has(e)) ? "recording" : "triaging";
      case "release_gates":
        return parked.has("release-approval") ? "awaiting_approval" : "collecting";
      case "plan_conformance":
        // The record of an audit nobody has to answer for (any more) is already settled.
        return parked.has("conformance-escalation") || parked.has("record-conformance-ack") ? "reviewing" : "reviewed";
      default:
        return activeStatusesFor(table)[0];
    }
  }

  /** Task questions asked since the backup, for feature runs and epic tasks alike. */
  private async taskEscalations(): Promise<void> {
    for (const i of this.live.values()) {
      if (i.processDefinitionId !== "human-escalation") continue;
      const [task] = await this.deps.engine.openUserTasks({ processInstanceKey: i.processInstanceKey });
      if (!task) continue;
      const vars = await this.variables(i.processInstanceKey);
      const subject = text(vars.subjectKey);
      const question = text(vars.question);
      if (subject === null) continue;
      const newest = (await featureEscalations(this.deps.data).find({ feature_key: subject })).sort((a, b) => b.id - a.id)[0];
      if (newest !== undefined && (question === null || newest.question === question)) continue;
      if (question === null) {
        this.note("notRecoverable", "feature_escalations", subject, "the text of the open question");
        continue;
      }
      await recordFeatureEscalation(this.deps.data, { featureKey: subject, question, jobKey: `restore:${task.userTaskKey}` });
      this.note("rebuilt", "feature_escalations", subject, "open question recreated");
    }
  }

  /** The rows of each table that look active. */
  private async activeRows(): Promise<{ table: string; keyField: string; statusField: string; rows: Vars[] }[]> {
    const out: { table: string; keyField: string; statusField: string; rows: Vars[] }[] = [];
    for (const { table, keyField, activeStatuses } of engineBackedBindings()) {
      if (table === "delivery_units") continue; // a projection, kept by triggers on the other tables
      const statusField = baseStatusFieldFor(table);
      const active = activeStatuses ?? [];
      const rows = await this.deps.data
        .open()
        .query<Vars>(`SELECT rowid AS _row, * FROM "${table}" WHERE "${statusField}" IN (${active.map(() => "?").join(", ")})`, [...active]);
      out.push({ table, keyField, statusField, rows });
    }
    return out;
  }

  /** Settle EVERY row that still looks active although no live instance has it: finish what plainly completed, and
   *  hold the rest. No active row is skipped, because a poller would take it for a start to make up for. */
  private async finishEndedRows(): Promise<void> {
    const { data } = this.deps;
    for (const { statusField, rows, ...b } of await this.activeRows()) {
      const keyless = (r: Vars) => (r[b.keyField] ?? "") === "";
      for (const row of rows.filter(keyless)) this.settleKeyless(b.table, statusField, row);
      const ended = rows.filter((r) => !keyless(r) && !this.live.has(String(r[b.keyField])));
      for (let n = 0; n < ended.length; n += 100) {
        const chunk = ended.slice(n, n + 100);
        const states = await this.endStates(chunk.map((r) => String(r[b.keyField])));
        for (const row of chunk) {
          const state = states.get(String(row[b.keyField]));
          if (state !== "TERMINATED") await this.finish(b.table, statusField, row, state === "COMPLETED");
          // Instance tracking folds the row. Who ended it, and why, is lost.
          else this.note("notRecoverable", b.table, String(row[keyColumn(b.table)] ?? row._row), "its run was terminated: submit it again if you still want it");
        }
      }
    }
    // The delivery poller submits the PR of such a run when it has no row, and its run may have come and gone since.
    const lost = await data
      .open()
      .query<{ pr_key: string }>("SELECT DISTINCT pr_key FROM feature_runs f WHERE converge = 1 AND status IN ('running', 'converging') AND pr_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pull_requests p WHERE p.pr_key = f.pr_key COLLATE NOCASE)");
    for (const { pr_key: key } of lost) this.note("notRecoverable", "pull_requests", key, "a feature run opened it, and its own run is unknown: check it, then submit it if you still want it");
  }

  /** The backup caught this row between its insert and the start of its run. No live run has claimed it, and there
   *  is no instance to hold: it ends here, and only the operator starts it again. */
  private settleKeyless(table: string, statusField: string, row: Vars): void {
    const status = trackingBindingFor(table).onTerminated?.set?.[statusField] ?? "abandoned";
    this.closures.push({ sql: `UPDATE "${table}" SET "${statusField}" = ? WHERE rowid = ?`, params: [String(status), Number(row._row)] });
    this.note("notRecoverable", table, String(row[keyColumn(table)] ?? row._row), `${String(row[statusField])} -> ${status}: the backup was made while its run was being started, and no live run has it: submit it again if you still want it`);
  }

  /** Its instance is over, so there is nothing to suspend or resume: the operator closes it. */
  private async holdEnded(table: string, row: Vars, reason: string): Promise<void> {
    const process = String(row[keyFieldFor(table)]);
    const key = String(row[keyColumn(table)] ?? row._row);
    await recordHold(this.deps.data, { root_key: process, process_id: "", table_name: table, row_key: key, repo: null, lock_run_key: null, run_key: null, exclusive: 0, reason, resumable: 0, instances: "[]", held_at: this.at() });
    this.note("held", table, process, `${key}: ${reason}`);
  }

  /** How these instances, which no search for live runs showed, ended. None for one the engine does not say that of:
   *  its run is held. */
  private async endStates(keys: string[]): Promise<Map<string, string>> {
    return new Map((await searchInstances(this.deps.engine, { processInstanceKeys: keys })).map((i) => [i.processInstanceKey, i.state]));
  }

  private async finish(table: string, statusField: string, row: Vars, completed: boolean): Promise<void> {
    const { data } = this.deps;
    const process = String(row[keyFieldFor(table)]);
    const key = String(row[keyColumn(table)] ?? row._row);
    const at = this.at();
    const set = async (status: string, detail: string, extra: Vars = {}) => {
      const patch: Vars = { [statusField]: status, ...extra };
      const cols = Object.keys(patch);
      await data.open().exec(`UPDATE "${table}" SET ${cols.map((c) => `"${c}" = ?`).join(", ")} WHERE rowid = ?`, [...cols.map((c) => patch[c]), row._row]);
      this.note("finished", table, key, `${String(row[statusField])} -> ${status}: ${detail}`);
    };
    const hold = (reason: string) => this.holdEnded(table, row, reason);
    if (!completed) return await hold("the engine does not say how its run ended: check its result, then cancel it or submit it again");
    switch (table) {
      case "pull_requests": {
        const live = await (this.deps.prLiveness ?? githubLiveness)(String(row.repo), Number(row.number));
        if (live === "open" || live === "unknown") {
          if (live === "unknown") return await hold("its run ended, and GitHub could not be read: check whether the PR was merged");
          if (!(await this.reached(process, "End"))) return await hold("its run ended without converging, abandoned or replaced: check the PR, then cancel this run or submit the PR again");
          if (row.merge_requested === 1) return await hold("its run converged and its merge was still to come, but a dependency recorded since the backup would be missing: check the PR, cancel this run, then submit the PR again");
        }
        await data.open().exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [row.pr_key]);
        if (live === "merged") return await set("merged", "GitHub reports it merged", { merged_at: row.merged_at ?? at, updated_at: at });
        if (live === "closed") return await set("abandoned", "GitHub reports it closed", { updated_at: at });
        return await set("converged", "its run converged and the PR is still open", { converged_at: row.converged_at ?? at, updated_at: at });
      }
      case "feature_runs": {
        for (const end of FEATURE_ABANDON_ENDS) if (await this.reached(process, end)) return await hold("its run was cancelled or abandoned after the backup");
        // The poller folds a completed `running` row from its PR; give it both. It takes a run without one for
        // a run that had nothing to do, and one with a PR for a success: neither is known here.
        const vars = await this.variables(process);
        const pr = deliveredPr(vars);
        if (vars.featureStatus === "blocked" || (!pr && !row.pr_key)) return await hold("its run completed without a PR or was blocked, and how it ended was recorded only in the app: check the issue, then cancel this run or submit it again");
        if (row.status !== "running" || (pr && !row.pr_key)) await set("running", "its run completed; the delivery poller settles it", { pr_key: pr?.prKey ?? row.pr_key ?? null, updated_at: at });
        return;
      }
      default:
        return await hold("its run completed after the backup, and what it recorded is lost");
    }
  }

  private async reached(key: string, elementId: string): Promise<boolean> {
    return (await this.deps.engine.searchElementInstances({ processInstanceKey: key, elementId })).length > 0;
  }

  /** Runs that both started and ended after the backup need no row to go on: only reported. */
  private async endedSinceBackup(): Promise<void> {
    // Looking back further costs nothing here: a run from before the backup has its row and is skipped.
    const since = this.since();
    for (const state of ["COMPLETED", "TERMINATED"] as const) {
      for (const i of await searchInstances(this.deps.engine, { state, startDate: { $gte: since } })) {
        const table = tableOf(i.processDefinitionId ?? "");
        if (!table) continue;
        const key = i.processInstanceKey;
        if ((await this.deps.data.table<Vars>(table, keyColumn(table)).find({ process_key: key })).length > 0) continue;
        const vars = await this.variables(key);
        const pr = table === "feature_runs" && vars.converge === true ? deliveredPr(vars) : null;
        if (pr !== null && !(await prs(this.deps.data).get(pr.prKey))) this.note("notRecoverable", "pull_requests", pr.prKey, "a feature run opened it after the backup: check it, then submit it if you still want it");
        const subject = text(vars.prKey) ?? text(vars.featureKey) ?? text(vars.planKey) ?? text(vars.triageKey) ?? text(vars.gateKey);
        // Its row went to a later run, which goes on. A row of any other run says nothing about this one.
        const row = subject === null ? undefined : await this.deps.data.table<Vars>(table, keyColumn(table)).get(subject);
        if (row && this.startedSince.has(String(row.process_key))) continue;
        this.note("notRecoverable", table, subject ?? key, `started and ${state.toLowerCase()} after the backup: its history is lost`);
      }
    }
  }
}

const PR_REASON = "a dependency, an assessment or a readiness wait recorded since the backup would be missing: check the PR for prerequisites";
const FEATURE_REASON = "a prerequisite, or how it is ending, recorded since the backup would be missing: check the issue";
const LOCK_REASON = "the database does not show its repo lock: check what else runs in the repository";

/** What an earlier run left on its row, cleared as a dispatch (`startFeature`) and a reopen (`submitPr`) do. */
const PRIOR_FEATURE_RUN: Vars = { active_worker: null, lease_until: null, outcome: null, delivery_label: null, acknowledged_at: null, engine_completed_at: null };
const PRIOR_PR_RUN: Vars = {
  waiting_since: null,
  last_review_id: null,
  last_nudge_at: null,
  last_round_head: null,
  last_progress_agent_watermark: null,
  last_progress_job_key: null,
  last_progress_result: null,
  churn_escalated_round: null,
  termination_reason: null,
  termination_process_key: null,
  acknowledged_at: null,
  outcome: null,
  converged_at: null,
  merged_at: null,
};

/** The end events of a feature run that a human abandoned. */
export const FEATURE_ABANDON_ENDS = ["EndReadinessAbandoned", "EndClaimCancelled", "EndLockAbandoned"] as const;

const CLOCK_SKEW_MS = 5 * 60_000;

/** Process definition -> the table that tracks its runs. */
const TABLE_OF: Record<string, string> = {
  [PROCESS_ID]: "pull_requests",
  [MERGE_PROCESS_ID]: "pull_requests",
  feature: "feature_runs",
  "plan-fanout": "plans",
  "issue-triage": "triage_runs",
  "release-gate": "release_gates",
  "batch-plan": "batch_runs",
  retro: "plan_conformance",
};

/** The table that tracks the runs of a process. */
export const tableOf = (processId: string): string | undefined => (processId.startsWith("delivery-graph-") ? "delivery_graph_runs" : TABLE_OF[processId]);

const KEY_COLUMN: Record<string, string> = {
  pull_requests: "pr_key",
  feature_runs: "feature_key",
  plans: "plan_key",
  triage_runs: "triage_key",
  release_gates: "gate_key",
  batch_runs: "run_id",
  delivery_graph_runs: "run_key",
  delivery_units: "unit_id",
  plan_conformance: "plan_key",
};
const keyColumn = (table: string): string => KEY_COLUMN[table] ?? "id";

async function githubLiveness(repo: string, number: number): Promise<PrLiveness> {
  try {
    return classifyPrLiveness(await fetchPrState(repo, number, process.env.GITHUB_TOKEN ?? "", { fresh: true }));
  } catch {
    return "unknown";
  }
}

/** The engine client, except that closing it does nothing: stopping an app closes its engine, and the app
 *  that starts next still needs this one. */
export function keepOpen(engine: EngineClient): EngineClient {
  return new Proxy(engine, {
    get(target, prop) {
      if (prop === "close") return () => Promise.resolve();
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The boot step (`main.ts`): catch up on a data-only mount of the app, which migrates the database but
 *  deploys nothing, activates no job and serves nothing. */
export async function catchUpBeforeStart(opts: { host: HostContext; engine: EngineClient; dbPath: string; root?: string; suspension?: SetSuspension; readsCurrent?: () => Promise<void> }): Promise<CatchUpReport | null> {
  if (!restorePending(opts.dbPath)) return null;
  const app = await createUrbanApp({
    host: opts.host,
    engine: keepOpen(opts.engine),
    root: opts.root ?? ".",
    mount: { data: true, deploy: false, workers: false, surfaces: false, triggers: false, security: false, instanceTracking: false },
  });
  await app.start();
  try {
    if (!app.data) throw new Error("the catch-up after a restore needs the app database, but the app has none");
    return await catchUpAfterRestore({ data: app.data, engine: opts.engine, suspension: opts.suspension, readsCurrent: opts.readsCurrent });
  } finally {
    await app.stop();
  }
}

/** The report as log lines, one per thing the operator may have to act on. */
export function describeCatchUp(report: CatchUpReport): { summary: string; warnings: string[] } {
  return {
    summary: `caught up with the engine after a restore (backup of ${report.backupAt}): ${report.rebuilt.length} rebuilt, ${report.finished.length} finished, ${report.held.length} held, ${report.notRecoverable.length} not recoverable`,
    warnings: [
      ...report.held.map((i) => `held until an operator resumes or cancels it: ${i.table} ${i.key}: ${i.detail}`),
      ...report.notRecoverable.map((i) => `not recovered: ${i.table} ${i.key}: ${i.detail}`),
    ],
  };
}
