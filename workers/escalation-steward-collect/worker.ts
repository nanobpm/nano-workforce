// pr.escalation-steward-collect — the steward tick's first step (issue #889). Collects the OPEN
// escalation user tasks that are ELIGIBLE for auto-resolution and claims them for THIS steward run,
// so the agent dispatched next has a bounded, non-overlapping work set.
//
// Eligibility (app/escalationSteward.ts, the ONE derivation):
//   • the escalation's owning work OPTED IN (`auto_resolve_escalations` on its subject row, resolved
//     via the task's process/root instance key);
//   • the kind is steward-answerable (never a human-only / irreversible / credential kind);
//   • the task is past the minimum age (a human already answering wins);
//   • it is not already claimed by a live steward run (the claim/lease fence).
//
// Overlap guard: if the PREVIOUS steward instance is still ACTIVE, this tick claims nothing and
// reports `skippedOverlap` — the process's gateway then routes straight to done (a no-op tick), so
// two steward runs never double-answer.
import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { closerLookMaxRounds, countCloserLookRounds, isCloserLookRow } from "../../app/closerLookSteward.ts";
import { fetchFullVariableValue } from "../../app/deliveryGraphProgress.ts";
import { fullVariableReader } from "../../app/escalationPasses.ts";
import {
  claimEscalations,
  classifyEscalationEligibility,
  countSubjectResolutions,
  DEFAULT_MIN_AGE_MS,
  ESCALATION_STEWARD_PROCESS_ID,
  type EscalationAutoResolution,
  finalRecordedTaskKeys,
  liveClaimedTaskKeys,
  loopGuardTripped,
  optInByProcessKey,
  optInBySubjectKey,
  readPriorAgentResult,
  recordStewardTick,
  type StewardTaskDiagnostic,
  type StewardTaskOutcome,
  stewardRepoScope,
  tallyStewardOutcomes,
} from "../../app/escalationSteward.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { assessmentHeadFromQuestion } from "../../app/humanAssessment.ts";
import { autoAcknowledgeClearedReadiness, hasSelfRecheckLoop, isReadinessAutoAckCandidate, isReadinessAutoAckEligible, type ReadinessAutoAckDeps, readEscalatedProbe, reconcileReadinessAutoAcks } from "../../app/readinessAutoAck.ts";
import { type UserTaskRow, userTasks } from "../../app/userTasks.ts";
import { probeRawOnce } from "../readiness-probe/worker.ts";

/** Issue #1358: annotate a claimed "Needs a closer look" gate with its round context, so the agent
 *  knows the head, which round this is, and whether the cap's default accept applies. */
export async function withCloserLook(
  data: DataLayer,
  row: EscalationAutoResolution,
  maxRounds: number,
): Promise<EscalationAutoResolution & { closerLook?: { head: string; round: number; maxRounds: number; capReached: boolean } }> {
  const head = assessmentHeadFromQuestion(row.question);
  if (head === null || row.subject_type !== "pr" || !row.subject_key) return row;
  const prior = await countCloserLookRounds(data, row.subject_key);
  return { ...row, closerLook: { head, round: prior + 1, maxRounds, capReached: prior >= maxRounds } };
}

/** Pure: the skip reason for a readiness auto-ack candidate that is not auto-ack eligible, mirroring
 *  {@link isReadinessAutoAckEligible}'s rules in order (review r4992539488). */
export function readinessSkipReason(
  row: Pick<UserTaskRow, "user_task_key" | "created_at">,
  opts: { optedIn: boolean; minAgeMs: number; claimedUserTaskKeys: ReadonlySet<string>; priorDecisionKeys?: ReadonlySet<string>; at: number },
): StewardTaskOutcome {
  if (!opts.optedIn) return "opt_out";
  if (opts.priorDecisionKeys?.has(row.user_task_key)) return "prior_decision";
  if (opts.claimedUserTaskKeys.has(row.user_task_key)) return "claimed";
  const openedAt = Date.parse(row.created_at);
  if (Number.isNaN(openedAt)) return "stale";
  return opts.at - openedAt >= opts.minAgeMs ? "unsupported" : "too_young";
}

/** Is a claimed task's resolution budget spent? Mirrors the record step's task-specific guard
 *  (review r4992539517): a closer-look gate uses its own round cap (abstains when priorRounds >
 *  maxRounds); every other task uses the generic subject loop guard. */
async function budgetSpent(data: DataLayer, r: EscalationAutoResolution, maxRounds: number): Promise<boolean> {
  if (r.subject_key == null || r.subject_key === "") return false;
  if (isCloserLookRow(r)) return r.subject_type === "pr" && (await countCloserLookRounds(data, r.subject_key)) > maxRounds;
  return loopGuardTripped(await countSubjectResolutions(data, r.subject_type, r.subject_key));
}

/** Test seam (issue #1637): a fake probe reader/runner for the readiness auto-acknowledge. */
let readinessAutoAckDeps: Pick<ReadinessAutoAckDeps, "readProbe" | "runProbe" | "selfRechecks"> | undefined;
export function __setReadinessAutoAckDepsForTest(deps: Pick<ReadinessAutoAckDeps, "readProbe" | "runProbe" | "selfRechecks"> | undefined): void {
  readinessAutoAckDeps = deps;
}

interface In extends Record<string, unknown> {
  stewardInstanceKey?: string;
  minAgeMs?: number;
}

interface Out extends Record<string, unknown> {
  eligibleCount: number;
  /** The claimed escalations, serialised for the agent's `claimedTasks` input (JSON). */
  claimed: string[];
  skippedOverlap: boolean;
}

/** Diagnostics are best-effort: a failed write never blocks the tick. */
async function recordTick(data: DataLayer, tick: Parameters<typeof recordStewardTick>[1]): Promise<void> {
  try {
    await recordStewardTick(data, tick);
  } catch {
    // read-only diagnostics; the tick's real work proceeds
  }
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const stewardKey = job.processInstanceKey != null ? String(job.processInstanceKey) : `steward-${Date.now()}`;
  const minAgeMs = typeof job.variables.minAgeMs === "number" && job.variables.minAgeMs >= 0 ? job.variables.minAgeMs : DEFAULT_MIN_AGE_MS;

  // Overlap guard: a still-active prior steward instance means this tick is a no-op.
  const active = await app.engine.searchProcessInstances({ processDefinitionId: ESCALATION_STEWARD_PROCESS_ID, state: "ACTIVE" });
  const prior = active.filter((i) => String(i.processInstanceKey) !== stewardKey);
  if (prior.length > 0) {
    app.log.info("escalation-steward collect: prior run still active — no-op tick", { active: prior.length });
    await recordTick(app.data, { tickKey: stewardKey, at: new Date().toISOString(), skippedOverlap: true, open: 0, totals: tallyStewardOutcomes([]), tasks: [] });
    return { eligibleCount: 0, claimed: [], skippedOverlap: true };
  }

  const open = await userTasks(app.data).all();
  const optInByProc = await optInByProcessKey(app.data);
  const optInBySubject = await optInBySubjectKey(app.data);
  // The claim fence's partial UNIQUE index only fences an OPEN claim; once a row is finalised
  // (`resolved`/`abstained`) it leaves that index, and because an abstention does NOT complete the
  // task, the same `user_task_key` would be re-claimed every tick (issue #889 review). Union the
  // already-final keys into the exclusion set so a task the steward already answered/abstained is
  // never re-claimed (a genuinely NEW escalation gets a NEW engine key, so this never blocks one).
  // Issue #1637 review: finalise (or release) readiness auto-ack claims a previous tick left behind,
  // before anything below releases expired claims or re-claims.
  await reconcileReadinessAutoAcks(app.data, app.engine, (m) => app.log.warn(m));
  const claimedKeys = await liveClaimedTaskKeys(app.data);
  const priorDecisionKeys = await finalRecordedTaskKeys(app.data);
  for (const k of priorDecisionKeys) claimedKeys.add(k);
  const at = Date.now();

  // Resolve each task's opt-in from its owning subject. A top-level escalation's `process_key` IS the
  // subject's instance; an escalation parked INSIDE a callActivity child cell (the shared
  // `human-escalation`/`implement-cell`) instead carries the CHILD's `process_key` (no subject row
  // tracks it) but the PARENT run's `subject_key` (pollUserTasks correlates it via the root instance).
  // So check the direct `process_key` first; only when that lookup is ABSENT (no subject row keyed on
  // this process instance at all) fall back to the correlated `<subject_type>:<subject_key>`. A direct
  // lookup that returned `false` is an explicit opt-OUT and MUST be trusted — never OR-ed past with a
  // subject-key fallback that could flip it back to eligible (issue #889 review). The subject fallback
  // is COMPOUND-keyed by `subject_type` so a `plan_key`/`pr_key`/`run_key` colliding across tables
  // can't cross-match. A task with no tracked subject either way is NOT opted in (fail-closed).
  const eligible: UserTaskRow[] = [];
  const readinessCandidates: UserTaskRow[] = [];
  // Issue #1703: one diagnostic line per open task (identifiers + outcome; never the question text).
  const outcomes = new Map<string, StewardTaskOutcome>();
  for (const row of open) {
    const procKey = row.process_key ?? "";
    const directOptIn = procKey !== "" ? optInByProc.get(procKey) : undefined;
    const optedIn =
      directOptIn !== undefined
        ? directOptIn
        : row.subject_key != null && row.subject_key !== "" &&
          optInBySubject.get(`${row.subject_type}:${row.subject_key}`) === true;
    const reason = classifyEscalationEligibility(row, { optedIn, minAgeMs, claimedUserTaskKeys: claimedKeys, priorDecisionKeys, at });
    if (reason === "eligible") {
      eligible.push(row);
      outcomes.set(row.user_task_key, "eligible_not_processed");
    } else if (isReadinessAutoAckCandidate(row) && isReadinessAutoAckEligible(row, { optedIn, minAgeMs, claimedUserTaskKeys: claimedKeys, at })) {
      readinessCandidates.push(row);
      outcomes.set(row.user_task_key, "readiness_auto_ack");
    } else if (isReadinessAutoAckCandidate(row) && reason === "unsupported") {
      // Review r4992539488: report the readiness path's OWN skip reason (it is never agent-answerable).
      outcomes.set(row.user_task_key, readinessSkipReason(row, { optedIn, minAgeMs, claimedUserTaskKeys: claimedKeys, priorDecisionKeys, at }));
    } else {
      outcomes.set(row.user_task_key, reason);
    }
  }

  // Issue #1637: a readiness escalation whose probe now passes is acknowledged in code (never by the
  // agent, never `abandon`); one still failing is left open for the next tick.
  if (readinessCandidates.length > 0) {
    const deps = readinessAutoAckDeps ?? {
      readProbe: (row: UserTaskRow) => readEscalatedProbe(app.engine, row, fullVariableReader()),
      runProbe: (raw: unknown) => probeRawOnce(raw, app.data),
      // Issue #1431: a run on a definition that re-checks its own probe needs no steward re-probe.
      selfRechecks: (row: UserTaskRow) => hasSelfRecheckLoop(app.engine, row),
    };
    const acks = await autoAcknowledgeClearedReadiness(
      { data: app.data, engine: app.engine, ...deps, log: (m) => app.log.info(m) },
      readinessCandidates,
      stewardKey,
    );
    app.log.info("escalation-steward readiness auto-ack", { checked: acks.length, acknowledged: acks.filter((a) => a.outcome === "acknowledged").length });
  }

  const claimed = await claimEscalations(app.data, eligible, stewardKey);
  const maxRounds = closerLookMaxRounds();
  for (const r of claimed) {
    // Diagnostics are best-effort (review r4992539541): a failed read must never discard claimed work.
    outcomes.set(r.user_task_key, "processed");
    try {
      if (await budgetSpent(app.data, r, maxRounds)) outcomes.set(r.user_task_key, "budget");
    } catch (err) {
      app.log.warn(`escalation-steward collect: budget diagnostic failed for ${r.user_task_key}: ${String(err)}`);
    }
  }
  const tasks: StewardTaskDiagnostic[] = open.map((row) => ({
    userTaskKey: row.user_task_key,
    elementId: row.element_id,
    subjectType: row.subject_type ?? null,
    subjectKey: row.subject_key ?? null,
    outcome: outcomes.get(row.user_task_key) ?? "unsupported",
  }));
  const totals = tallyStewardOutcomes(tasks);
  await recordTick(app.data, { tickKey: stewardKey, at: new Date(at).toISOString(), skippedOverlap: false, open: open.length, totals, tasks });
  app.log.info("escalation-steward collect", { open: open.length, eligible: eligible.length, claimed: claimed.length, totals });
  // Serialise the claimed rows for the agent (the message/job envelope is scalar-only for lists, so
  // carry each as a compact JSON string the agent + record step parse).
  return {
    eligibleCount: claimed.length,
    // Issue #1635: attach the prior agent's result (status/summary/question) so the steward sees WHY
    // the work escalated, not just the question.
    claimed: await Promise.all(
      claimed.map(async (r) => {
        const priorAgentResult = await readPriorAgentResult(app.engine, r.user_task_key, (k) => fetchFullVariableValue(k));
        return JSON.stringify({ ...(await withCloserLook(app.data, r, maxRounds)), priorAgentResult });
      }),
    ),
    skippedOverlap: false,
    // Issue #1660: the gh repo scope (`io.nanobpm.agentTask.task.repos`; not read-only — the steward files follow-up issues) for the steward agent
    // job, so the worker harness installs its gh broker instead of the sandbox refusing `gh`.
    ...stewardRepoScope(claimed),
  };
};

export default retryingGithubWorker(handler);
