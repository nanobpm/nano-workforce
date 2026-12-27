// nano-workforce — catch-up after a restore (issue #2041).
//
// A restored database is OLDER than the engine: runs started since the backup have no row, live runs may
// have moved to another stage, and runs that look active may have finished. The engine is the truth for all
// of them. This pass runs once, on the first boot after a restore, BEFORE the runtime hosts workers or the
// pollers start, so nothing acts on the outdated rows:
//
//   1. every run still live on the engine gets its row back, from the instance's own variables, with the
//      status the pollers need for the element it is parked on (they select their work by status);
//   2. open escalations get their question back, answered ones are retired;
//   3. rows still active whose instance has COMPLETED are finished (instance tracking and the poller only
//      reconcile TERMINATED instances and some of the tables);
//   4. the per-repo locks are set to what each run's lock steps on the engine say, so work that was running
//      exclusively still is;
//   5. whatever the engine no longer knows is reported, never guessed.
//
// Rows are only ever inserted or corrected here; nothing is marked orphaned (that stays in
// `app/reconcile.ts`, which runs afterwards and checks engine truth itself).
//
// The debt is a row in `app_restores` with no `caught_up_at`. An engine read that fails throws: the row
// stays owed and the app must not start on data it could not check. Every step is safe to repeat.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { DataLayer, EngineClient, HostContext, ProcessInstanceSnapshot, UserTaskSummary } from "@nanobpm/urban";
import { createUrbanApp, paginate } from "@nanobpm/urban/runtime";
import { abandonedLabelFor } from "../workers/record-feature-abandoned/worker.ts";
import { PR_CLAIM_CANCELLED_OUTCOME, PR_LOCK_ABANDONED_OUTCOME, recordPrAbandoned } from "../workers/record-pr-abandoned/worker.ts";
import { parseCapabilityNeeds } from "./capabilityNeed.ts";
import { ownedAssessmentWait, readCloserLook, retireAssessmentWait, writeCloserLook } from "./closerLook.ts";
import { fetchFullVariableValue } from "./engineVariable.ts";
import { featureEscalations, featureRuns, recordFeatureEscalation } from "./feature.ts";
import { classifyPrLiveness, fetchPrState, listBranchPrs } from "./github.ts";
import { baseStatusFieldFor, engineBackedBindings } from "./instanceTracking.ts";
import { foldAbandonedPlan, PLAN_CLAIM_CANCELLED_OUTCOME, PLAN_LOCK_ABANDONED_OUTCOME, PLAN_READINESS_ABANDONED_OUTCOME, type PlanTaskStatus, plans, planTaskDeps, planTaskNeeds, planTasks } from "./plan.ts";
import { parseDependsOn, parsePr } from "./prParse.ts";
import { canonicalPrUrl, prs } from "./prSubmit.ts";
import { armReadinessWait, parkingJobOf } from "./readinessWait.ts";
import { sliceBranchCreate } from "./repoEnvelope.ts";
import { coveringRunFor, lockModeOf, lockRunKeyOf, prInRepo, type RecoveredRepoLock, recoverRepoLock } from "./repoLockStore.ts";
import { MERGE_PROCESS_ID, PROCESS_ID } from "./serviceConfig.ts";
import { computeWaves, WaveError } from "./waves.ts";

export interface CatchUpItem {
  table: string;
  key: string;
  /** What was done (`rebuilt`, `finished`) or why it could not be (`notRecoverable`). */
  detail: string;
}

/** What one catch-up did, stored as JSON on the `app_restores` row and logged at boot. */
export interface CatchUpReport {
  backupAt: string;
  rebuilt: CatchUpItem[];
  finished: CatchUpItem[];
  notRecoverable: CatchUpItem[];
}

export type PrLiveness = ReturnType<typeof classifyPrLiveness>;

export interface CatchUpDeps {
  data: DataLayer;
  engine: Pick<EngineClient, "searchProcessInstancesPage" | "searchElementInstances" | "searchVariablesPage" | "openUserTasks">;
  /** GitHub's view of a PR whose run ended while the app was away. */
  prLiveness?: (repo: string, number: number) => Promise<PrLiveness>;
  /** Numbers of the PRs opened from a branch, closed-unmerged ones excluded. */
  branchPrs?: (repo: string, branch: string, base: string | null) => Promise<number[]>;
  /** The full value of a variable the engine's search clipped. */
  fullVariable?: (variableKey: string) => Promise<string | undefined>;
  now?: () => Date;
}

type Vars = Record<string, unknown>;

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) ? v : null);
const flag = (v: unknown): number => (v === true ? 1 : 0);
const record = (v: unknown): Vars => (typeof v === "object" && v !== null && !Array.isArray(v) ? { ...v } : {});
const list = (v: unknown): Vars[] => (Array.isArray(v) ? v.map(record) : []);

/** The PR a feature run delivered. `record-feature` returns a PR it recovered itself as `prKey`. */
const deliveredPr = (vars: Vars): ReturnType<typeof parsePr> => parsePr(vars.prKey) ?? parsePr(vars.pr);
/** A need's identity, as in the table's unique key (migration 049). */
const needKey = (taskId: string, capabilityRef: string, pkg: string | null | undefined): string => JSON.stringify([taskId, capabilityRef, pkg ?? null]);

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

const ASSESSMENT_WAIT = ["gw-assessment-wait", "wait-assessment"];

/** The backups this database still has to catch up from, oldest first. */
async function owedRestores(data: DataLayer): Promise<{ id: number; backup_at: string }[]> {
  return await data.open().query<{ id: number; backup_at: string }>("SELECT id, backup_at FROM app_restores WHERE caught_up_at IS NULL ORDER BY backup_at, id");
}

/** Bring a restored database up to date with the engine. Null when no catch-up is owed. */
export async function catchUpAfterRestore(deps: CatchUpDeps): Promise<CatchUpReport | null> {
  const owed = await owedRestores(deps.data);
  if (owed.length === 0) return null;
  const run = new CatchUp(deps, owed[0].backup_at);
  const report = await run.run();
  await deps.data
    .open()
    .exec("UPDATE app_restores SET caught_up_at = ?, report = ? WHERE caught_up_at IS NULL", [run.at(), JSON.stringify(report)]);
  return report;
}

class CatchUp {
  private readonly report: CatchUpReport;
  /** Live instances by key, child processes included. */
  private readonly live = new Map<string, ProcessInstanceSnapshot>();

  private readonly deps: CatchUpDeps;
  private readonly backupAt: string;

  constructor(deps: CatchUpDeps, backupAt: string) {
    this.deps = deps;
    this.backupAt = backupAt;
    this.report = { backupAt, rebuilt: [], finished: [], notRecoverable: [] };
  }

  at(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  async run(): Promise<CatchUpReport> {
    for (const state of ["ACTIVE", "SUSPENDED"] as const) {
      for (const i of await this.instances({ state })) this.live.set(i.processInstanceKey, i);
    }
    // Merge loops last: a PR whose convergence loop is only just ending belongs to its merge loop.
    const ordered = [...this.live.values()].sort((a, b) => Number(a.processDefinitionId === MERGE_PROCESS_ID) - Number(b.processDefinitionId === MERGE_PROCESS_ID));
    for (const i of ordered) await this.rebuild(i);
    await this.taskEscalations();
    await this.finishEndedRows();
    await this.repoLocks();
    await this.endedSinceBackup();
    return this.report;
  }

  private async instances(filter: Vars): Promise<ProcessInstanceSnapshot[]> {
    const out: ProcessInstanceSnapshot[] = [];
    for await (const i of paginate((page) => this.deps.engine.searchProcessInstancesPage({ filter, ...(page ? { page } : {}) }))) out.push(i);
    return out;
  }

  /** The instance's own (process-scope) variables, with clipped values read in full. */
  private async variables(key: string): Promise<Vars> {
    const out: Vars = {};
    const filter = { processInstanceKey: key, scopeKey: key };
    for await (const v of paginate((page) => this.deps.engine.searchVariablesPage({ filter, ...(page ? { page } : {}) }))) {
      const raw = v.isTruncated ? await (this.deps.fullVariable ?? fetchFullVariableValue)(v.variableKey) : v.value;
      // Rebuilding from half a plan would be worse than not starting: the catch-up stays owed.
      if (raw === undefined) throw new Error(`could not read the variable ${v.name} of process instance ${key}`);
      try {
        out[v.name] = JSON.parse(raw);
      } catch {
        out[v.name] = raw;
      }
    }
    return out;
  }

  private async parked(key: string): Promise<Set<string>> {
    return new Set((await this.deps.engine.searchElementInstances({ processInstanceKey: key, state: "ACTIVE" })).map((e) => e.elementId));
  }

  private note(kind: "rebuilt" | "finished" | "notRecoverable", table: string, key: string, detail: string): void {
    this.report[kind].push({ table, key, detail });
  }

  /** Insert the row, or correct it when it differs. `fresh` holds what only an insert may set: an existing
   *  row's own values are newer or better than what the instance was started with. */
  private async upsert(table: string, pk: string, key: string, facts: Vars, fresh: Vars): Promise<void> {
    const rows = this.deps.data.table<Vars>(table, pk);
    const existing = await rows.get(key);
    if (!existing) {
      const at = this.at();
      await rows.insert({ [pk]: key, ...fresh, ...facts, created_at: at, updated_at: at });
      this.note("rebuilt", table, key, "row recreated from its live process instance");
      return;
    }
    if (Object.entries(facts).every(([k, v]) => existing[k] === v)) return;
    await rows.update(key, { ...facts, updated_at: this.at() });
    this.note("rebuilt", table, key, `updated from its live process instance (${String(existing.status)} -> ${String(facts.status)})`);
  }

  private async rebuild(i: ProcessInstanceSnapshot): Promise<void> {
    const id = i.processDefinitionId ?? "";
    const key = i.processInstanceKey;
    if (id === PROCESS_ID || id === MERGE_PROCESS_ID) return await this.rebuildPr(id, key);
    if (id === "feature") return await this.rebuildFeature(key);
    if (id === "plan-fanout") return await this.rebuildPlan(key);
    if (id === "issue-triage") return await this.rebuildTriage(key);
    if (id === "release-gate") return await this.rebuildReleaseGate(key);
    const table = tableOf(id);
    if (table !== undefined) await this.requireRow(table, key);
  }

  /** Runs whose defining inputs live only in the app: a missing row cannot be rebuilt, only reported. */
  private async requireRow(table: string, key: string): Promise<void> {
    if ((await this.deps.data.table<Vars>(table, keyColumn(table)).find({ process_key: key })).length > 0) return;
    this.note("notRecoverable", table, key, "the run is live on the engine, but its row was stored only in the app after the backup: follow it on the engine, or cancel and start it again");
  }

  private async rebuildPr(processId: string, key: string): Promise<void> {
    const vars = await this.variables(key);
    const pr = parsePr(vars.prKey);
    if (!pr) return this.note("notRecoverable", "pull_requests", key, "the live instance carries no readable prKey");
    const parked = await this.parked(key);
    const status = livePrStatus(processId, parked);
    const merging = processId === MERGE_PROCESS_ID;
    const at = this.at();
    const before = await prs(this.deps.data).get(pr.prKey);
    const round = int(vars.round) ?? before?.current_round ?? 1;
    const facts: Vars = { status, process_key: key, current_round: round };
    if (before && (before.status !== status || before.process_key !== key)) facts.outcome = null;
    // A merge loop only starts for a converged PR whose merge was requested.
    if (merging) Object.assign(facts, { converged_at: before?.converged_at ?? at, merge_requested: before?.merge_requested ?? 1 });
    const newAssessment = await this.assessmentWait(pr.prKey, key, !merging && ASSESSMENT_WAIT.some((e) => parked.has(e)), vars);
    if (status === "waiting_review" && (before?.status !== status || newAssessment)) facts.waiting_since = at;
    if (status === "waiting_deps" && before?.status !== status) facts.waiting_deps_since = at;
    await this.upsert("pull_requests", "pr_key", pr.prKey, facts, {
      repo: pr.repo,
      number: pr.number,
      url: text(vars.prUrl) ?? canonicalPrUrl(pr.repo, pr.number),
      title: text(vars.title),
      abandon_token: urlToken(vars.abandonUrl) ?? crypto.randomUUID(),
      root_request_key: text(vars.rootRequestKey),
      max_rounds: int(vars.maxRounds),
      merge_requested: flag(vars.autoMerge),
      merge_human_approval: flag(vars.humanApproval),
      auto_resolve_escalations: flag(vars.autoResolveEscalations),
      custom_instructions: text(vars.customInstructions) === null ? 0 : 1,
      custom_instructions_text: text(vars.customInstructions),
    });
    const waitKey = text(vars.readinessWaitKey);
    if (status === "waiting_review" && waitKey !== null) await armReadinessWait(this.deps.data, pr.prKey, waitKey);
    await this.prDependencies(pr.prKey, before === undefined, vars.dependsOn);
    await this.prEscalations(pr.prKey, round, status === "escalated", vars);
  }

  /** Whether a PR waits for a human assessment is a `closer_look_rounds` record: without it the poller takes the
   *  wait for an ordinary review wait, and with an outdated one the reverse. True when it was recorded anew. */
  private async assessmentWait(prKey: string, key: string, waiting: boolean, vars: Vars): Promise<boolean> {
    const { data } = this.deps;
    const known = readCloserLook(data, prKey);
    if (!waiting) {
      if (known?.phase === "awaiting") retireAssessmentWait(data, prKey, null);
      return false;
    }
    const waitKey = text(vars.readinessWaitKey);
    const jobKey = waitKey === null ? undefined : parkingJobOf(prKey, waitKey);
    if (ownedAssessmentWait(known, key) !== null && known?.jobKey === jobKey) return false;
    writeCloserLook(data, prKey, {
      phase: "awaiting",
      // The assessed head is not in the instance. It is the round's entry head unless the round pushed; any
      // other head makes the poller send the run straight back to the gate, which reads the real one.
      head: text(vars.roundEntryHead) ?? "unknown",
      owner: key,
      ...(jobKey === undefined ? {} : { jobKey, result: JSON.stringify({ convergeBlocked: false, assessmentPending: true, readinessWaitKey: waitKey }) }),
    });
    this.note("rebuilt", "closer_look_rounds", prKey, "waits for a human assessment");
    return true;
  }

  /** The PRs this one's merge waits on: the declared ones travel with the instance. An edge an agent
   *  recorded since the backup does not, and a merge must never land ahead of it, so it is reported. */
  private async prDependencies(prKey: string, recreated: boolean, declared: unknown): Promise<void> {
    const db = this.deps.data.open();
    for (const dep of parseDependsOn(declared)) {
      if (dep === prKey) continue;
      const [known] = await db.query<{ source: string | null }>("SELECT source FROM pr_dependencies WHERE pr_key = ? AND depends_on_key = ?", [prKey, dep]);
      if (known && known.source === null) continue;
      // As in `unionDependencies`: a declared dependency is never left on an automatic edge, which the app
      // may release before the prerequisite merges.
      await db.exec(
        `INSERT INTO pr_dependencies (pr_key, depends_on_key, created_at, source) VALUES (?, ?, ?, NULL)
         ON CONFLICT (pr_key, depends_on_key) DO UPDATE SET source = NULL`,
        [prKey, dep, this.at()],
      );
      this.note("rebuilt", "pr_dependencies", prKey, `depends on ${dep}`);
    }
    if (recreated) {
      this.note("notRecoverable", "pr_dependencies", prKey, "dependencies recorded by an agent since the backup: check the PR for prerequisites before it merges");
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
    for (const i of this.live.values()) {
      if (this.rootOf(i.processInstanceKey) !== root) continue;
      out.push(...(await this.deps.engine.openUserTasks({ processInstanceKey: i.processInstanceKey })));
    }
    return out;
  }

  private rootOf(key: string): string {
    let at = key;
    for (let hops = 0; hops < 50; hops++) {
      const parent = this.live.get(at)?.parentProcessInstanceKey;
      if (!parent || !this.live.has(parent)) return at;
      at = parent;
    }
    return at;
  }

  private async rebuildFeature(key: string): Promise<void> {
    const vars = await this.variables(key);
    const issue = parsePr(vars.featureKey);
    if (!issue) return this.note("notRecoverable", "feature_runs", key, "the live instance carries no readable featureKey");
    const tasks = new Set((await this.openTasksOf(key)).map((t) => t.elementId));
    const parked = await this.parked(key);
    const status = tasks.has("escalation")
      ? "escalated"
      : tasks.has("feature-blocked")
        ? "awaiting_operator"
        : parked.has("gw-wait-lock") || parked.has("lock-drain-escalation")
          ? "waiting_lock"
          : "running";
    const pr = deliveredPr(vars);
    // The run hands its PR over and stays on that status while its own instance winds down.
    const before = await featureRuns(this.deps.data).get(issue.prKey);
    const handedOver = pr !== null && status === "running";
    const facts: Vars = {
      status: handedOver ? (vars.converge === true ? "converging" : "opened") : status,
      process_key: key,
      pr_key: pr?.prKey ?? before?.pr_key ?? null,
    };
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
    });
  }

  private async rebuildPlan(key: string): Promise<void> {
    const vars = await this.variables(key);
    const issue = parsePr(vars.planKey);
    if (!issue) return this.note("notRecoverable", "plans", key, "the live instance carries no readable planKey");
    const planKey = issue.prKey;
    const planned = list(vars.tasks);
    // `waveCount` is set by the step that records the plan: before it, the epic is still planning.
    const recorded = int(vars.waveCount) !== null && planned.length > 0;
    const before = await plans(this.deps.data).get(planKey);
    const keep = before?.process_key === key && before.status === "dispatched";
    // `record-wave` arms the wave-merge barrier with the wave it just recorded while more waves follow.
    const gate: Vars = recorded && typeof vars.hasMoreWaves === "boolean" ? { gate_wave: vars.hasMoreWaves ? (int(vars.trialMergeWave) ?? null) : null } : {};
    await this.upsert(
      "plans",
      "plan_key",
      planKey,
      { status: recorded || keep ? "dispatched" : "planning", process_key: key, task_count: recorded ? Math.max(planned.length, before?.task_count ?? 0) : (before?.task_count ?? 0), ...gate },
      {
        repo: issue.repo,
        issue_number: issue.number,
        issue_url: text(vars.issueUrl) ?? `https://github.com/${issue.repo}/issues/${issue.number}`,
        base_branch: text(vars.baseBranch),
        blackboard_token: urlToken(vars.blackboardUrl),
        auto_resolve_escalations: flag(vars.autoResolveEscalations),
        auto_merge: vars.autoMerge === false ? 0 : 1,
      },
    );
    if (recorded) await this.planTasksOf(planKey, planned, vars);
  }

  /** The epic's tasks, from the plan the instance carries, and the outcome of its current wave. */
  private async planTasksOf(planKey: string, planned: Vars[], vars: Vars, allEnded = false): Promise<void> {
    const { data } = this.deps;
    const table = planTasks(data);
    const known = new Map((await table.find({ plan_key: planKey })).map((t) => [t.task_id, t]));
    const at = this.at();
    {
      const tasks = planned.map((t, i) => ({
        id: text(t.id) ?? `t${i + 1}`,
        title: text(t.title),
        prompt: typeof t.prompt === "string" ? t.prompt : "",
        dependsOn: [...new Set((Array.isArray(t.dependsOn) ? t.dependsOn : []).map(text).filter((d) => d !== null))],
        needs: parseCapabilityNeeds(t.needs),
      }));
      let waveOf = new Map<string, number>();
      try {
        waveOf = computeWaves(tasks).waveOf;
      } catch (err) {
        if (!(err instanceof WaveError)) throw err;
        // The same fallback as `pr.record-plan`: positional ids, one flat wave, no dependencies.
        tasks.forEach((t, i) => {
          t.id = `t${i + 1}`;
          t.dependsOn = [];
        });
      }
      // Every task, edge and need is reconciled on its own, so a catch-up cut short is completed by the next
      // one; an existing task keeps its outcome.
      const deps = new Set((await planTaskDeps(data).find({ plan_key: planKey })).map((d) => `${d.task_id}\n${d.depends_on_task_id}`));
      const needs = new Set((await planTaskNeeds(data).find({ plan_key: planKey })).map((n) => needKey(n.task_id, n.capability_ref, n.package)));
      let added = 0;
      for (const [i, t] of tasks.entries()) {
        if (!known.has(t.id)) {
          await table.insert({ plan_key: planKey, task_index: i, task_id: t.id, title: t.title ?? t.id, prompt: t.prompt, status: "pending", wave: waveOf.get(t.id) ?? 0, created_at: at, updated_at: at });
          added++;
        }
        for (const d of t.dependsOn) {
          if (!deps.has(`${t.id}\n${d}`)) await planTaskDeps(data).insert({ plan_key: planKey, task_id: t.id, depends_on_task_id: d });
        }
        for (const n of t.needs) {
          if (needs.has(needKey(t.id, n.capabilityRef, n.package))) continue;
          await planTaskNeeds(data).insert({ plan_key: planKey, task_id: t.id, capability_ref: n.capabilityRef, package: n.package, verify_command: n.verifyCommand ?? null });
        }
      }
      if (added > 0) this.note("rebuilt", "plan_tasks", planKey, `${added} task(s) recreated from the plan`);
    }
    // `record-wave` moves `currentWave` on, so a task still pending in an EARLIER wave has ended. (The tasks
    // of the current wave are recorded by the epic itself.) The instance keeps the results of the last
    // recorded wave only until the next one is selected.
    const wave = allEnded ? Number.POSITIVE_INFINITY : (int(vars.currentWave) ?? 0);
    const results = list(vars.waveResults);
    const ended = new Map<string, Vars>();
    list(vars.waveTasks).forEach((t, i) => {
      const id = text(t.id);
      if (id !== null && results[i]) ended.set(id, results[i]);
    });
    for (const t of await table.find({ plan_key: planKey })) {
      if (t.status !== "pending" || (t.wave ?? 0) >= wave) continue;
      const res = ended.get(t.task_id);
      // The same reading as `record-wave`: only a reported `opened` hands a PR off; any other PR it names is
      // kept as a draft. Without a result, a PR on the task's branch is the evidence.
      const pr = res ? parsePr(res.pr) : await this.taskPr(planKey, t.task_id);
      const reported = text(res?.status);
      const status: PlanTaskStatus = reported === "skipped" ? "skipped" : pr && (res ? reported === "opened" : true) ? "opened" : "blocked";
      await table.update(t.id, {
        status,
        pr_key: status === "opened" ? (pr?.prKey ?? null) : null,
        ...(status !== "opened" && pr ? { draft_pr_key: pr.prKey } : {}),
        summary: text(res?.summary) ?? "ended after the last backup; its result was not recovered",
        updated_at: at,
      });
      if (res || pr) this.note("rebuilt", "plan_tasks", `${planKey}/${t.task_id}`, `outcome ${status}${pr ? ` (${pr.prKey})` : ""}`);
      else this.note("notRecoverable", "plan_tasks", `${planKey}/${t.task_id}`, "ended after the backup and no PR was found on its branch: marked blocked, so tasks that depend on it are skipped");
    }
  }

  /** The PR on a task's own branch. Task ids repeat across epics, so only a PR into this epic's base branch
   *  that is newer than the epic's issue counts (issues and PRs share one number sequence). */
  private async taskPr(planKey: string, taskId: string): Promise<ReturnType<typeof parsePr>> {
    const epic = parsePr(planKey);
    const branch = sliceBranchCreate(taskId);
    if (!epic || branch === null) return null;
    const base = (await plans(this.deps.data).get(planKey))?.base_branch ?? null;
    const numbers = (await (this.deps.branchPrs ?? githubBranchPrs)(epic.repo, branch, base)).filter((n) => n > epic.number);
    return numbers.length === 0 ? null : parsePr(`${epic.repo}#${Math.max(...numbers)}`);
  }

  private async rebuildTriage(key: string): Promise<void> {
    const vars = await this.variables(key);
    const issue = parsePr(vars.triageKey);
    if (!issue) return this.note("notRecoverable", "triage_runs", key, "the live instance carries no readable triageKey");
    const parked = await this.parked(key);
    const status = parked.has("triage-review")
      ? "awaiting_review"
      : parked.has("gw-reply") || parked.has("wait-reply")
        ? "awaiting_author"
        : parked.has("record-video") || parked.has("video") || parked.has("mark-recording")
          ? "recording"
          : "triaging";
    const triageKey = String(vars.triageKey);
    const before = await this.deps.data.table<Vars>("triage_runs", "triage_key").get(triageKey);
    // Which request the author is answering is not on the instance. Only a comment by the issue's author
    // posted after the catch-up resumes the run, so an older comment or an earlier answer is never taken
    // for the reply. Without a known author no comment may resume it: the wait's own timer ends it.
    const asked: Vars = {};
    if (status === "awaiting_author") {
      const author = text(before?.issue_author);
      Object.assign(asked, { info_requested_at: author === null ? null : this.at(), request_comment_id: null });
      this.note(
        "notRecoverable",
        "triage_runs",
        triageKey,
        author === null
          ? "the request for information and the issue author: a reply cannot resume the run, which ends at its timeout unless restarted"
          : "the request for information: only a reply posted after the restore resumes the run",
      );
    }
    // A run awaiting review shows the video the engine recorded last.
    const video: Vars = { video_url: text(vars.videoUrl), video_summary: text(vars.videoSummary) };
    await this.upsert("triage_runs", "triage_key", triageKey, { status, process_key: key, run_id: text(vars.triageRunId), ...asked, ...(status === "awaiting_review" ? video : {}) }, {
      repo: issue.repo,
      issue_number: issue.number,
      issue_url: text(vars.issueUrl) ?? `https://github.com/${issue.repo}/issues/${issue.number}`,
      ...video,
    });
  }

  private async rebuildReleaseGate(key: string): Promise<void> {
    const vars = await this.variables(key);
    const gateKey = text(vars.gateKey);
    const repo = text(vars.repo);
    if (gateKey === null || repo === null) return this.note("notRecoverable", "release_gates", key, "the live instance carries no readable gateKey");
    const status = (await this.parked(key)).has("release-approval") ? "awaiting_approval" : "collecting";
    const facts: Vars = { status, process_key: key };
    if (status === "awaiting_approval") Object.assign(facts, { item_count: int(vars.deferredCount), listing: text(vars.deferredListing), known_limitations: text(vars.knownLimitations) });
    await this.upsert("release_gates", "gate_key", gateKey, facts, { repo, mode: text(vars.releaseMode) ?? "approval" });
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

  /** Finish the rows that still look active although their instance has COMPLETED. */
  private async finishEndedRows(): Promise<void> {
    const { data } = this.deps;
    for (const b of engineBackedBindings()) {
      const statusField = baseStatusFieldFor(b.table);
      const active = b.activeStatuses ?? [];
      const rows = await data
        .open()
        .query<Vars>(`SELECT rowid AS _row, * FROM "${b.table}" WHERE "${statusField}" IN (${active.map(() => "?").join(", ")}) AND "${b.keyField}" IS NOT NULL`, [...active]);
      const ended = rows.filter((r) => !this.live.has(String(r[b.keyField])));
      for (let n = 0; n < ended.length; n += 100) {
        const chunk = ended.slice(n, n + 100);
        const states = new Map((await this.instances({ processInstanceKeys: chunk.map((r) => String(r[b.keyField])) })).map((i) => [i.processInstanceKey, i.state]));
        for (const row of chunk) {
          // TERMINATED is folded by instance tracking; an unknown instance is app/reconcile.ts's to judge.
          if (states.get(String(row[b.keyField])) === "COMPLETED") await this.finish(b.table, statusField, row);
        }
      }
    }
  }

  private async finish(table: string, statusField: string, row: Vars): Promise<void> {
    const key = String(row[keyColumn(table)] ?? row._row);
    const set = async (status: string, detail: string, extra: Vars = {}) => {
      const patch: Vars = { [statusField]: status, ...extra };
      const cols = Object.keys(patch);
      await this.deps.data.open().exec(`UPDATE "${table}" SET ${cols.map((c) => `"${c}" = ?`).join(", ")} WHERE rowid = ?`, [...cols.map((c) => patch[c]), row._row]);
      this.note("finished", table, key, `${String(row[statusField])} -> ${status}: ${detail}`);
    };
    const at = this.at();
    switch (table) {
      case "pull_requests": {
        // An operator abandon completes the loop and leaves the PR open: it is no convergence.
        const abandoned = (await this.reached(String(row.process_key), "EndPrClaimCancelled"))
          ? PR_CLAIM_CANCELLED_OUTCOME
          : (await this.reached(String(row.process_key), "EndLockAbandoned"))
            ? PR_LOCK_ABANDONED_OUTCOME
            : null;
        if (abandoned !== null) {
          await this.deps.data.open().exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [row.pr_key]);
          await recordPrAbandoned(this.deps.data, { prKey: String(row.pr_key), processKey: String(row.process_key), claim: abandoned === PR_CLAIM_CANCELLED_OUTCOME, at });
          return this.note("finished", table, key, `${String(row.status)} -> abandoned: its run was abandoned`);
        }
        const live = await (this.deps.prLiveness ?? githubLiveness)(String(row.repo), Number(row.number));
        await this.deps.data.open().exec("UPDATE escalations SET status = 'stale' WHERE pr_key = ? AND status = 'open'", [row.pr_key]);
        if (live === "merged") return await set("merged", "GitHub reports it merged", { merged_at: row.merged_at ?? at, updated_at: at });
        if (live === "closed") return await set("abandoned", "GitHub reports it closed", { updated_at: at });
        await set("converged", live === "open" ? "its run ended and the PR is still open" : "its run ended", { converged_at: row.converged_at ?? at, updated_at: at });
        if (live === "unknown") this.note("notRecoverable", table, key, "GitHub could not be read: check whether the PR was merged");
        return;
      }
      case "plans": {
        const pk = String(row.process_key);
        const abandoned = (await this.reached(pk, "EndPlanClaimCancelled"))
          ? PLAN_CLAIM_CANCELLED_OUTCOME
          : (await this.reached(pk, "EndReadinessAbandoned"))
            ? PLAN_READINESS_ABANDONED_OUTCOME
            : (await this.reached(pk, "EndLockAbandoned"))
              ? PLAN_LOCK_ABANDONED_OUTCOME
              : null;
        if (abandoned !== null) {
          await foldAbandonedPlan(this.deps.data, String(row.plan_key), pk, abandoned);
          return this.note("finished", table, key, `${String(row.status)} -> abandoned: its run was abandoned`);
        }
        if (!(await this.reached(pk, "End")) && !(await this.reached(pk, "EndTasklessDone"))) {
          return this.note("notRecoverable", table, key, "its run completed, but the engine does not tell how: check the epic");
        }
        // Every wave has ended: settle the tasks the backup still has pending from the plan's last results.
        const vars = await this.variables(pk);
        const planned = list(vars.tasks);
        if (planned.length > 0) await this.planTasksOf(String(row.plan_key), planned, vars, true);
        return await set("done", "its run completed", { outcome: row.outcome ?? "finished after the last backup", updated_at: at });
      }
      case "feature_runs": {
        for (const [end, reason] of Object.entries(FEATURE_ABANDON_ENDS)) {
          if (!(await this.reached(String(row.process_key), end))) continue;
          const label = abandonedLabelFor(reason);
          return await set("abandoned", label, { delivery_label: label, updated_at: at });
        }
        // The poller folds a completed `running` row from its PR; give it both.
        const pr = deliveredPr(await this.variables(String(row.process_key)));
        if (row.status !== "running" || (pr && !row.pr_key)) await set("running", "its run completed; the delivery poller settles it", { pr_key: pr?.prKey ?? row.pr_key ?? null, updated_at: at });
        if (!pr && !row.pr_key) this.note("notRecoverable", table, key, "whether the completed run opened a PR");
        return;
      }
      case "delivery_graph_runs": // the phase poller folds a completed graph
      case "delivery_units": // a projection, kept by triggers on the tables above
        return;
      case "triage_runs":
      case "batch_runs":
      case "release_gates": {
        const status = await this.endStatus(row);
        await set(status ?? "failed", status === null ? "its run completed, but the outcome is unknown" : "its run completed", { updated_at: at });
        this.note("notRecoverable", table, key, "what the completed run recorded after the backup");
        return;
      }
      case "plan_conformance":
        await set("reviewed", "its run completed");
        return this.note("notRecoverable", table, key, "the findings of the completed review");
      case "feature_prerequisites":
        return await set("cancelled", "its wait ended");
      default:
        this.note("notRecoverable", table, key, "its run completed, but this kind of row has no catch-up rule");
    }
  }

  /** The outcome of a completed run, from the end event it reached (null: the engine cannot tell). */
  private async endStatus(row: Vars): Promise<string | null> {
    const key = String(row.process_key);
    const reached = (elementId: string) => this.reached(key, elementId);
    if (await reached("end-failed")) return "failed";
    if (await reached("end-stale")) return "stale";
    if (await reached("end-posted")) return "posted";
    if (await reached("end-planned")) return row.plan_only === 1 ? "planned" : "staged";
    if (await reached("cleared")) return row.mode === "notes" ? "noted" : "clear";
    if (await reached("decided")) {
      const decision = (await this.variables(key)).releaseDecision;
      return decision === "approve" ? "approved" : decision === "block" ? "blocked" : null;
    }
    return null;
  }

  private async reached(key: string, elementId: string): Promise<boolean> {
    return (await this.deps.engine.searchElementInstances({ processInstanceKey: key, elementId })).length > 0;
  }

  /** Where a run stands with a lock: its newest lock element instance decides (engine keys only grow). */
  private async lockStage(key: string, elements: LockElements): Promise<LockStage | null> {
    let newest: LockStage | null = null;
    for (const [elementId, stage] of Object.entries(elements)) {
      for (const e of await this.deps.engine.searchElementInstances({ processInstanceKey: key, elementId })) {
        const state = e.state === "COMPLETED" ? stage.completed : stage.open;
        const seq = BigInt(e.elementInstanceKey);
        if (state !== undefined && (newest === null || seq > newest.seq)) newest = { state, seq, elementId };
      }
    }
    return newest;
  }

  /** Give every live run its repo lock back. Without its row an exclusive run would count as a shared one, and
   *  other work could start beside it. */
  private async repoLocks(): Promise<void> {
    const found: (Omit<RecoveredRepoLock, "now"> & { seq: bigint; prKey?: string; ownerLost?: boolean })[] = [];
    // First, and the sort below is stable: a PR's retained hold must win over the plain one of its merge loop.
    for (const lock of await this.retainedLocks()) found.push({ ...lock, seq: 0n });
    for (const i of this.live.values()) {
      const id = i.processDefinitionId ?? "";
      const processKey = i.processInstanceKey;
      const graph = tableOf(id) === "delivery_graph_runs";
      if (!graph && LOCK_ELEMENTS[id] === undefined && id !== MERGE_PROCESS_ID) continue;
      const vars = await this.variables(processKey);
      if (graph) {
        const ownerLost = (await this.deps.data.table<Vars>("delivery_graph_runs", "run_key").find({ process_key: processKey })).length === 0;
        for (const lock of await this.graphLocks(processKey, vars)) found.push({ ...lock, ownerLost });
        continue;
      }
      const runKey = lockRunKeyOf({ featureKey: text(vars.featureKey), planKey: text(vars.planKey), prKey: text(vars.prKey) });
      const repo = text(vars.repo) ?? parsePr(vars.featureKey ?? vars.planKey ?? vars.prKey)?.repo;
      // An unreadable run key was reported when its row was rebuilt.
      if (runKey === null || !repo) continue;
      const mode = lockModeOf(vars.lockMode);
      if (id === MERGE_PROCESS_ID) {
        // The hold follows the PR from its convergence loop; the poller parks it again when the PR waits.
        if (await this.releasedBeforeMerge(repo, runKey)) continue;
        found.push({ repo, runKey, mode, state: "held", processKey, seq: 0n, prKey: runKey });
        continue;
      }
      const stage = await this.lockStage(processKey, LOCK_ELEMENTS[id]);
      // Not at the lock yet (or an older model without one): it will ask for it itself.
      if (stage === null) continue;
      if (id === "feature" && stage.elementId === RETAINING_RELEASE && (await this.liveChildPr(repo, vars)) !== null) stage.state = "held";
      found.push({ repo, runKey, mode, state: stage.state, processKey, seq: stage.seq, ...(id === PROCESS_ID ? { prKey: runKey } : {}) });
    }

    // A PR runs under the lock of the feature or epic that opened it, so those come first; waiters keep the
    // order in which they asked.
    found.sort((a, b) => Number(a.prKey !== undefined) - Number(b.prKey !== undefined) || (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
    const base = Date.parse(this.at());
    const written = new Set<string>();
    for (const [n, { seq: _seq, prKey, ownerLost, ...lock }] of found.entries()) {
      if (prKey !== undefined && (written.has(prKey) || (await coveringRunFor(this.deps.data, lock.repo, prKey)) !== null)) continue;
      written.add(lock.runKey);
      if (!(await recoverRepoLock(this.deps.data, { ...lock, now: new Date(base + n).toISOString() }))) continue;
      this.note("rebuilt", "repo_locks", lock.runKey, `${lock.mode} lock on ${lock.repo}: ${lock.state}`);
      if (ownerLost && lock.state === "held") this.note("notRecoverable", "repo_locks", lock.runKey, `who releases the lock on ${lock.repo}: if it is still held after the graph has ended, release it by hand`);
    }
  }

  /** A merge loop takes no lock itself, so a release the backup has for its PR (an operator's, say) stands,
   *  unless a later convergence loop took the lock again. */
  private async releasedBeforeMerge(repo: string, prKey: string): Promise<boolean> {
    const row = (
      await this.deps.data
        .open()
        .query<{ state: string; process_key: string | null }>("SELECT state, process_key FROM repo_locks WHERE repo = ? COLLATE NOCASE AND run_key = ?", [repo, prKey])
    )[0];
    if (row?.state !== "released" || row.process_key === null) return false;
    const since = new Date(Date.parse(this.backupAt) - CLOCK_SKEW_MS).toISOString();
    for (const i of await this.instances({ state: "COMPLETED", startDate: { $gte: since } })) {
      if (i.processDefinitionId !== PROCESS_ID || BigInt(i.processInstanceKey) <= BigInt(row.process_key)) continue;
      if (parsePr((await this.variables(i.processInstanceKey)).prKey)?.prKey === prKey) return false;
    }
    return true;
  }

  /** The step locks of a delivery graph, from the config its instance carries. */
  private async graphLocks(processKey: string, vars: Vars): Promise<(Omit<RecoveredRepoLock, "now"> & { seq: bigint })[]> {
    const inputs = Object.entries(record(vars.nodeInputs));
    const out: (Omit<RecoveredRepoLock, "now"> & { seq: bigint })[] = [];
    for (const [el, input] of inputs) {
      const lock = record(record(input).lock);
      const runKey = text(lock.runKey);
      const repo = text(lock.repo);
      if (runKey === null || repo === null) continue;
      const elements: LockElements = {
        [`${el}_lock`]: { open: "queued", completed: "held" },
        [`${el}_ldWrap`]: { open: "queued", completed: "queued" },
        [`${el}_ldReAcq`]: { completed: "held" },
        [`${el}_ldUnlock`]: { completed: "parked" },
        [`${el}_unlock`]: { completed: "released" },
      };
      // A connector that enrolled the step's PR handed the step's lock over to it.
      for (const [connector, c] of inputs) {
        if (list(record(c).handoffLocks).some((h) => text(h.runKey) === runKey)) elements[connector] = { completed: "released" };
      }
      const stage = await this.lockStage(processKey, elements);
      if (stage !== null) out.push({ repo, runKey, mode: "shared", state: stage.state, processKey, seq: stage.seq });
    }
    return out;
  }

  /** A feature keeps its lock until the PR it opened has settled, although its own run has ended. */
  private async retainedLocks(): Promise<(Omit<RecoveredRepoLock, "now"> & { prKey?: string })[]> {
    const { data } = this.deps;
    const since = new Date(Date.parse(this.backupAt) - CLOCK_SKEW_MS).toISOString();
    const keys = new Set((await this.instances({ state: "COMPLETED", startDate: { $gte: since } })).filter((i) => i.processDefinitionId === "feature").map((i) => i.processInstanceKey));
    const known = await data.open().query<{ process_key: string }>(
      "SELECT f.process_key FROM feature_runs f JOIN pull_requests p ON p.pr_key = f.pr_key WHERE f.process_key IS NOT NULL AND p.process_key IS NOT NULL",
    );
    const ended = known.map((r) => String(r.process_key)).filter((k) => !this.live.has(k));
    for (const k of ended) keys.add(k);
    const out: (Omit<RecoveredRepoLock, "now"> & { prKey?: string })[] = [];
    for (const processKey of keys) {
      const stage = await this.lockStage(processKey, LOCK_ELEMENTS.feature);
      if (stage?.elementId !== RETAINING_RELEASE) continue;
      const vars = await this.variables(processKey);
      const runKey = text(vars.featureKey);
      const repo = text(vars.repo) ?? parsePr(vars.featureKey)?.repo;
      if (runKey === null || !repo) continue;
      const child = await this.liveChildPr(repo, vars);
      if (child === null) continue;
      const mode = lockModeOf(vars.lockMode);
      const row = await featureRuns(data).get(runKey);
      if (row?.process_key === processKey) out.push({ repo, runKey, mode, state: "held", processKey });
      // The feature's row is lost with its history, so the PR itself carries the lock. A shared one it has anyway.
      else if (mode === "exclusive") out.push({ repo, runKey: child.prKey, mode, state: "held", processKey: child.processKey, prKey: child.prKey });
    }
    return out;
  }

  /** The PR a feature delivered to `repo`, while a run of it is live. */
  private async liveChildPr(repo: string, vars: Vars): Promise<{ prKey: string; processKey: string } | null> {
    const pr = deliveredPr(vars);
    if (pr === null || !prInRepo(pr.prKey, repo)) return null;
    const processKey = (await prs(this.deps.data).get(pr.prKey))?.process_key;
    return processKey && this.live.has(processKey) ? { prKey: pr.prKey, processKey } : null;
  }

  /** Runs that both started and ended after the backup need no row to go on: only reported. */
  private async endedSinceBackup(): Promise<void> {
    // The backup time is this app's clock, the start date the engine's. Looking back further costs nothing:
    // a run from before the backup has its row and is skipped.
    const since = new Date(Date.parse(this.backupAt) - CLOCK_SKEW_MS).toISOString();
    for (const state of ["COMPLETED", "TERMINATED"] as const) {
      for (const i of await this.instances({ state, startDate: { $gte: since } })) {
        const table = tableOf(i.processDefinitionId ?? "");
        if (!table) continue;
        const key = i.processInstanceKey;
        if ((await this.deps.data.table<Vars>(table, keyColumn(table)).find({ process_key: key })).length > 0) continue;
        const vars = await this.variables(key);
        const subject = text(vars.prKey) ?? text(vars.featureKey) ?? text(vars.planKey) ?? text(vars.triageKey) ?? text(vars.gateKey);
        // A later run of the same subject already has its row.
        if (subject !== null && (await this.deps.data.table<Vars>(table, keyColumn(table)).get(subject))) continue;
        this.note("notRecoverable", table, subject ?? key, `started and ${state.toLowerCase()} after the backup: its history is lost`);
      }
    }
  }
}

interface LockStage {
  state: RecoveredRepoLock["state"];
  seq: bigint;
  elementId: string;
}
/** What an instance of a lock element says: `completed` when it completed, `open` otherwise (still active, or
 *  cut off by the drain timeout, which leaves the request in the queue). */
type LockElements = Record<string, { open?: LockStage["state"]; completed: LockStage["state"] }>;

/** The end events of a feature run that a human abandoned, with the `abandonReason` recorded before each. */
export const FEATURE_ABANDON_ENDS: Record<string, string> = { EndReadinessAbandoned: "readiness", EndClaimCancelled: "claim", EndLockAbandoned: "lock" };

/** The release that keeps the lock while the feature's PR is live (`workers/lock-release/worker.ts`). */
const RETAINING_RELEASE = "lock-release";
const LOCK_WAIT: LockElements = { "lock-wait": { open: "queued", completed: "held" } };
const RELEASE = { completed: "released" } as const;
/** Every element that takes or gives up a run's repo lock, by process (a test holds it to the models). */
export const LOCK_ELEMENTS: Record<string, LockElements> = {
  feature: {
    ...LOCK_WAIT,
    [RETAINING_RELEASE]: RELEASE,
    "lock-release-parked": { completed: "parked" },
    "lock-release-blocked": RELEASE,
    "lock-release-abandoned": RELEASE,
  },
  "plan-fanout": { ...LOCK_WAIT, "lock-release": RELEASE, "lock-release-taskless": RELEASE, "lock-release-abandoned": RELEASE },
  [PROCESS_ID]: { ...LOCK_WAIT, "lock-release-converged": RELEASE, "lock-release-gone": RELEASE, "lock-release-abandoned": RELEASE },
};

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
};

const tableOf = (processId: string): string | undefined => (processId.startsWith("delivery-graph-") ? "delivery_graph_runs" : TABLE_OF[processId]);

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
  feature_prerequisites: "subject_key",
};
const keyColumn = (table: string): string => KEY_COLUMN[table] ?? "id";

async function githubLiveness(repo: string, number: number): Promise<PrLiveness> {
  try {
    return classifyPrLiveness(await fetchPrState(repo, number, process.env.GITHUB_TOKEN ?? "", { fresh: true }));
  } catch {
    return "unknown";
  }
}

async function githubBranchPrs(repo: string, branch: string, base: string | null): Promise<number[]> {
  try {
    const found = (await listBranchPrs(repo, branch, process.env.GITHUB_TOKEN ?? "")) ?? [];
    return found.filter((p) => (p.open || p.merged) && (base === null || p.base === base)).map((p) => p.number);
  } catch {
    return [];
  }
}

/** Whether the database at `path` came from a backup and has not caught up yet. */
export function catchUpOwed(path: string): boolean {
  if (path === ":memory:" || !existsSync(path)) return false;
  const db = new DatabaseSync(path, { timeout: 30_000 });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_restores'").get() === undefined) return false;
    return db.prepare("SELECT 1 FROM app_restores WHERE caught_up_at IS NULL").get() !== undefined;
  } finally {
    db.close();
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
export async function catchUpBeforeStart(opts: { host: HostContext; engine: EngineClient; dbPath: string; root?: string }): Promise<CatchUpReport | null> {
  if (!catchUpOwed(opts.dbPath)) return null;
  const app = await createUrbanApp({
    host: opts.host,
    engine: keepOpen(opts.engine),
    root: opts.root ?? ".",
    mount: { data: true, deploy: false, workers: false, surfaces: false, triggers: false, security: false, instanceTracking: false },
  });
  await app.start();
  try {
    if (!app.data) throw new Error("the catch-up after a restore needs the app database, but the app has none");
    return await catchUpAfterRestore({ data: app.data, engine: opts.engine });
  } finally {
    await app.stop();
  }
}

/** The report as log lines, one per thing the operator may have to act on. */
export function describeCatchUp(report: CatchUpReport): { summary: string; warnings: string[] } {
  return {
    summary: `caught up with the engine after a restore (backup of ${report.backupAt}): ${report.rebuilt.length} rebuilt, ${report.finished.length} finished, ${report.notRecoverable.length} not recoverable`,
    warnings: report.notRecoverable.map((i) => `not recovered: ${i.table} ${i.key}: ${i.detail}`),
  };
}
