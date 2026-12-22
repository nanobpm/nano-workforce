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
import { prAdjudications } from "../../app/adjudications.ts";
import { type CapReconcileDeps, confirmCapPublish, reconcileCapTasks } from "../../app/capReconcile.ts";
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
  recordResolution,
  recordStewardTick,
  type StewardTaskDiagnostic,
  type StewardTaskOutcome,
  stewardRepoScope,
  tallyStewardOutcomes,
} from "../../app/escalationSteward.ts";
import { fetchPrReviews, hasPendingCopilotReviewer, isCopilot, isCopilotReviewInFlight, requestCopilotReview } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import { assessmentHeadFromQuestion } from "../../app/humanAssessment.ts";
import { parsePr } from "../../app/prParse.ts";
import { autoAcknowledgeClearedReadiness, hasSelfRecheckLoop, isReadinessAutoAckCandidate, isReadinessAutoAckEligible, type ReadinessAutoAckDeps, readEscalatedProbe, reconcileReadinessAutoAcks } from "../../app/readinessAutoAck.ts";
import { readCurrentHead, reviewRequestRegistered } from "../../app/reviewStage.ts";
import { isScopeEscalationQuestion } from "../../app/scopeDecision.ts";
import { parseScopeRulingMarker } from "../../app/scopeRuling.ts";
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

/** Issue #1704: the steward's context for a scope-integrity escalation — the material identity of the
 *  question and the OPERATOR rulings already recorded on this PR (agent answers are never listed: they
 *  carry no authority). `operatorOnly` reminds the agent that its own answer cannot waive the gate. */
export interface StewardScopeContext {
  operatorOnly: true;
  issue: number | null;
  material: string | null;
  operatorRulings: { issue: number; material: string; answer: string; ruledAt: string; matchesThisQuestion: boolean }[];
}

export async function withScopeRuling<T extends EscalationAutoResolution>(data: DataLayer, row: T): Promise<T & { scopeRuling?: StewardScopeContext }> {
  if (!isScopeEscalationQuestion(row.question) || row.subject_type !== "pr" || !row.subject_key) return row;
  const here = parseScopeRulingMarker(row.question);
  const rows = await prAdjudications(data).find({ pr_key: row.subject_key });
  const operatorRulings = rows.flatMap((r) => {
    const m = /^scope-ruling:(\d+):([0-9a-f]+)$/u.exec(r.question_fingerprint);
    if (!m || r.adjudicated_kind !== "human" || (r.invalidated_at ?? "").trim() !== "" || !r.answer?.trim()) return [];
    const issue = Number(m[1]);
    return [{ issue, material: m[2], answer: r.answer.trim(), ruledAt: r.adjudicated_at, matchesThisQuestion: here !== undefined && here.issue === issue && here.material === m[2] }];
  });
  return { ...row, scopeRuling: { operatorOnly: true, issue: here?.issue ?? null, material: here?.material ?? null, operatorRulings } };
}

/** Test seam (issue #1702): fake live-state I/O for the cap-escalation reconcile. */
let capReconcileDeps: Partial<CapReconcileDeps<UserTaskRow>> | undefined;
export function __setCapReconcileDepsForTest(deps: Partial<CapReconcileDeps<UserTaskRow>> | undefined): void {
  capReconcileDeps = deps;
}

/** The latest SUBMITTED review by SUBMISSION time (a pending one has no `submitted_at` and is never an
 *  arrival). Review ids track creation, not submission, so a lower-id review submitted later must win
 *  (r4993543977); the id only breaks an exact submission-time tie. Unparseable times are skipped. */
/** Pure: does any SUBMITTED **Copilot** review target `head`? Independent of arrival order, so a delayed
 *  stale-head review never masks current-head evidence (r4994377783). Copilot-only via the canonical
 *  author filter: a human review of the head must not suppress the Copilot request the convergence
 *  gate still needs (r4995043751). */
export function hasSubmittedReviewOf(
  reviews: readonly { commit_id?: string | null; submitted_at?: string | null; user?: { login?: string } | null }[],
  head: string,
): boolean {
  return reviews.some((r) => r.commit_id === head && r.submitted_at != null && isCopilot(r.user?.login));
}

export function latestSubmittedReview<R extends { id: number; submitted_at?: string | null }>(reviews: readonly R[]): R | null {
  let best: R | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const r of reviews) {
    if (!r.submitted_at) continue;
    const at = Date.parse(r.submitted_at);
    if (Number.isNaN(at)) continue;
    if (best == null || at > bestAt || (at === bestAt && r.id > best.id)) {
      best = r;
      bestAt = at;
    }
  }
  return best;
}

function splitPrKey(prKey: string): { repo: string; number: number } | null {
  return parsePr(prKey);
}

/** The production cap-reconcile I/O (issue #1702): the recorded escalation + round history from the
 *  read model, the live head/review from GitHub, the task's openness from the engine. */
export function defaultCapReconcileDeps(data: DataLayer, engine: Parameters<AppJobHandler<In, Out>>[1]["engine"], stewardKey: string): CapReconcileDeps<UserTaskRow> {
  const token = process.env.GITHUB_TOKEN ?? "";
  const isTaskOpen = async (userTaskKey: string, processKey: string | null): Promise<boolean> => {
    const open = await engine.searchUserTasks({ ...(processKey ? { processInstanceKey: processKey } : {}), state: "CREATED" });
    return open.some((t) => String(t.userTaskKey) === userTaskKey);
  };
  return {
    readSnapshot: async (prKey, userTaskKey, processKey) => {
      // Scope to the task's OWNING escalation (the instance's seeded `escalationId`) and process
      // instance — a PR can carry several loop instances, so the PR's newest escalation / whole round
      // history may belong to another run. An unidentifiable owner throws (deferred, left for a human).
      const rows = await engine.searchVariables({ userTaskKey, name: "escalationId" });
      const raw = rows.find((r) => r.name === "escalationId")?.value;
      const escalationId: unknown = raw == null ? null : JSON.parse(raw);
      if (typeof escalationId !== "number" || !Number.isInteger(escalationId)) throw new Error(`no owning escalationId for task ${userTaskKey}`);
      if (!processKey) throw new Error(`no owning process instance for task ${userTaskKey}`);
      const db = data.open();
      const esc = await db.query<{ asked_at: string }>(
        `SELECT "asked_at" FROM "escalations" WHERE "id" = ? AND "pr_key" = ? AND "status" = 'open' AND "question" LIKE 'Not converged after %'`,
        [escalationId, prKey],
      );
      if (esc.length === 0) return null;
      const pr = await db.query<{ last_round_head: string | null; max_rounds: number | null; process_key: string | null }>(
        `SELECT "last_round_head", "max_rounds", "process_key" FROM "pull_requests" WHERE "pr_key" = ?`,
        [prKey],
      );
      const rounds = await db.query<{ summary: string | null }>(
        `SELECT "summary" FROM "rounds" WHERE "pr_key" = ? AND "process_instance_key" = ? ORDER BY "id"`,
        [prKey, processKey],
      );
      // The round head and budget are task-owned only while the PR row still tracks THIS loop
      // instance — a replacement run's values must never describe an older parked cap (r4993854533).
      const owned = pr[0] != null && String(pr[0].process_key ?? "") === processKey ? pr[0] : null;
      return {
        askedAt: esc[0].asked_at,
        baselineHead: owned?.last_round_head ?? null,
        maxRounds: owned?.max_rounds ?? null,
        roundSummaries: rounds.map((r) => r.summary),
      };
    },
    readLive: async (prKey, userTaskKey, processKey) => {
      const ref = splitPrKey(prKey);
      if (!ref) throw new Error(`unparseable PR key ${prKey}`);
      const taskOpen = await isTaskOpen(userTaskKey, processKey);
      if (!taskOpen) return { taskOpen, headSha: null, latestReview: null, currentHeadReviewed: false, latestCopilotReviewCommit: null, reviewPending: false };
      // Every read must be KNOWN: an unreadable part throws, deferring the task to the next tick.
      // The head is the canonical branch-ref-preferring reader the convergence gate uses.
      // A thrown GitHub read is classified (#1252) so the deferral reason names its cause.
      const read = async <T>(what: string, f: () => Promise<T>): Promise<T> => {
        try {
          return await f();
        } catch (err) {
          const c = classifyGithubError(err);
          throw new Error(`${what} unreadable (${c.transient ? "transient" : "permanent"}: ${c.cause})`);
        }
      };
      const headSha = await read("current head", () => readCurrentHead(ref.repo, ref.number, token));
      if (headSha == null) throw new Error("current head unreadable");
      const reviews = await read("reviews", () => fetchPrReviews(ref.repo, ref.number, token));
      if (reviews == null) throw new Error("reviews unreadable");
      const latest = latestSubmittedReview(reviews);
      const requested = await read("review requests", () => hasPendingCopilotReviewer(ref.repo, ref.number, token));
      const inFlight = requested === true ? false : await read("review status", () => isCopilotReviewInFlight(ref.repo, ref.number, token));
      if (requested == null || inFlight == null) throw new Error("review-pending status unreadable");
      return {
        taskOpen,
        headSha,
        latestReview: latest ? { id: latest.id, submittedAt: latest.submitted_at ?? null, commitId: latest.commit_id ?? null } : null,
        currentHeadReviewed: hasSubmittedReviewOf(reviews, headSha),
        latestCopilotReviewCommit: latestSubmittedReview(reviews.filter((r) => isCopilot(r.user?.login)))?.commit_id ?? null,
        reviewPending: requested || inFlight,
      };
    },
    isTaskOpen,
    releaseClaim: async (row) => {
      // Fenced on THIS steward's still-unsubmitted claim, so a concurrent finalisation is a no-op.
      await data.open().exec(
        `DELETE FROM "escalation_auto_resolutions" WHERE "user_task_key" = ? AND "outcome" = 'claimed' AND "claimed_by" = ? AND "submitted_variables" IS NULL`,
        [row.user_task_key, stewardKey],
      );
    },
    requestReview: async (prKey) => {
      const ref = splitPrKey(prKey);
      if (!ref) return null;
      const res = await requestCopilotReview(ref.repo, ref.number, token);
      if (res !== "requested") return res;
      // A "requested" that never registered must stay retryable, never finalise an abstention
      // (r4993854552) — the same registration check the review nudge uses.
      const ops = {
        hasPending: (repo: string, n: number) => hasPendingCopilotReviewer(repo, n, token),
        inFlight: (repo: string, n: number) => isCopilotReviewInFlight(repo, n, token),
      };
      return (await reviewRequestRegistered(ops, ref.repo, ref.number)) ? "requested" : null;
    },
    recordSuperseded: async (row: UserTaskRow, reason: string) => {
      const [claim] = await claimEscalations(data, [row], stewardKey);
      if (!claim) return; // already claimed/recorded — idempotent
      await recordResolution(data, row.user_task_key, { outcome: "abstained", rationale: `superseded: ${reason}`, worker: "cap-reconcile" }, stewardKey);
    },
  };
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

  // Issue #1702: reconcile max-round cap tasks with live progress BEFORE publishing them — a gone or
  // superseded cap task is never handed to the agent; a genuine exhaustion carries what changed,
  // what repeated and the decision needed.
  // r4994117815: wire reconciliation logging to app.log so a repeatedly deferred cap task is diagnosable.
  const capDeps = { log: (m: string) => app.log.info(m), ...defaultCapReconcileDeps(app.data, app.engine, stewardKey), ...capReconcileDeps };
  const cap = await reconcileCapTasks(capDeps, eligible, { allowReviewRequest: () => true });
  // Re-check cap tasks' openness AFTER claiming (r4993543958): reconcile awaited GitHub, so a task can
  // have completed meanwhile; a closed one is released, never handed to the agent.
  const claimedRaw = await claimEscalations(app.data, cap.publish, stewardKey);
  const claimedKeySet = new Set(claimedRaw.map((r) => r.user_task_key));
  const stillOpen = new Set((await confirmCapPublish(capDeps, cap.publish.filter((r) => claimedKeySet.has(r.user_task_key)), cap.exhausted)).map((r) => r.user_task_key));
  const claimed = claimedRaw.filter((r) => stillOpen.has(r.user_task_key));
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
        const capExhaustion = cap.exhausted.get(r.user_task_key);
        return JSON.stringify({ ...(await withScopeRuling(app.data, await withCloserLook(app.data, r, maxRounds))), priorAgentResult, ...(capExhaustion ? { capExhaustion } : {}) });
      }),
    ),
    skippedOverlap: false,
    // Issue #1660: the gh repo scope (`io.nanobpm.agentTask.task.repos`; not read-only — the steward files follow-up issues) for the steward agent
    // job, so the worker harness installs its gh broker instead of the sandbox refusing `gh`.
    ...stewardRepoScope(claimed),
  };
};

export default retryingGithubWorker(handler);
