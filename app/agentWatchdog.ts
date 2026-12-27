// Agent budget watchdog (issue #891). Runs after every complete sweep of the open agent jobs and applies
// the queue, progress and ceiling budgets (`app/agentBudgets.ts`) to ALL of them, including the agent
// tasks whose process has no limit of its own (review rounds, planning, …). It never cancels a job:
//
//   • it stores each job's observed progress, which a task's own `pr.agent-sla-check` reads;
//   • an unclaimed job past the queue limit raises ONE capacity escalation per job type;
//   • a claimed job past its progress limit or ceiling raises an escalation, unless its own process
//     checks it (`hasOwnBudgetCheck`) and escalates there.
//
// An escalation whose cause is gone is withdrawn.
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { agentJobAttempts } from "./agentActivationLedger.ts";
import { type AgentBudgetAlert, agentBudgetAlerts, openAgentBudgetAlerts, saveAgentBudgetAlert } from "./agentBudgetAlerts.ts";
import { type AgentLimit, agentProgressLimit, agentQueueLimit, judgeAgentJob } from "./agentBudgets.ts";
import { type AgentJobProgress, type AgentProgressTracker, agentJobProgress } from "./agentProgress.ts";
import { AGENT_SLA_TIMEOUT, agentSlaForJobType, parseAgentSlaOverride, type ResolvedAgentSla } from "./agentSla.ts";
import { type AgentTypeCapacity, buildAgentBudgetReason, humanizeIsoDuration, humanizeMs, observeAgentTypeCapacity } from "./agentSlaEscalation.ts";
import { DELIVERY_GRAPH_PROCESS_ID } from "./deliveryGraphCompiler.ts";
import { recordFeatureEscalation } from "./feature.ts";
import { ENGINE_DEFAULT_PAGE_SIZE } from "./friction.ts";
import type { JobActivationEvent } from "./jobActivationEvents.ts";
import type { JobSearchItem } from "./mergeStage.ts";
import { serialSection } from "./serialTx.ts";
import { readProcessVariable, readWipCheckpoint, type WipCheckpoint } from "./wipCheckpoint.ts";

const ESCALATION_PROCESS_ID = "human-escalation";
/** A longer gap between sweeps means nobody was watching: silence during it proves nothing. */
export const OBSERVATION_GAP_MS = 5 * 60_000;
const PROGRESS_RETENTION_MS = 86_400_000;

/** `<process>:<element>` of the agent tasks whose own process runs `pr.agent-sla-check` on them
 * (drift-tested against the models). */
export const BUDGET_CHECKED_TASKS: ReadonlySet<string> = new Set([
  "implement-cell:implement-task",
  "merge-cell:trial-merge",
  "integration-fix:integration-fix-agent",
  "merge-loop:fix-ci",
  "merge-loop:rebase",
  "retro:conformance",
  "retro:synthesize",
  "escalation-steward:steward-agent",
  "friction-sweep:analyse",
]);

const isDeliveryNode = (job: JobSearchItem): boolean =>
  (job.processDefinitionId ?? "").startsWith(`${DELIVERY_GRAPH_PROCESS_ID}-`) && (job.elementId ?? "").endsWith("_task");

/** Whether the job's own process enforces its progress limit and ceiling. */
export const hasOwnBudgetCheck = (job: JobSearchItem): boolean =>
  isDeliveryNode(job) || BUDGET_CHECKED_TASKS.has(`${job.processDefinitionId ?? ""}:${job.elementId ?? ""}`);

export interface AgentWatchdogDeps {
  readonly data: DataLayer;
  readonly engine: Pick<EngineClient, "createInstance" | "cancelInstance" | "searchVariables" | "searchJobs" | "searchProcessInstances" | "getProcessDefinitionXml">;
  readonly tracker: Pick<AgentProgressTracker, "get" | "retain">;
  /** Whether a worker instance is connected, so its transcript would be seen. */
  readonly isInstanceLive: (instance: string) => boolean;
  readonly token: string;
  readonly escalationSlaTimeout: string;
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  readonly readCheckpoint?: typeof readWipCheckpoint;
  /** Test seam for the database queue (default: `serialSection`). */
  readonly serialize?: <T>(fn: () => Promise<T>) => Promise<T>;
}

interface JudgedJob {
  readonly job: JobSearchItem;
  readonly jobKey: string;
  readonly jobType: string;
  readonly worker: string | null;
  /** Since when the current wait or run lasts. */
  readonly queuedSince: string | null;
  readonly activatedAt: string | null;
  readonly progress: AgentJobProgress;
}

const latest = (...times: (string | null | undefined)[]): string | null =>
  times.reduce<string | null>((best, t) => (t && (best === null || Date.parse(t) > Date.parse(best)) ? t : best), null);

/** An alert whose escalation exists and is still open. */
const isDelivered = (alert: AgentBudgetAlert | undefined): boolean =>
  alert !== undefined && alert.resolved_at === null && alert.escalation_instance_key !== null;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Build the watchdog; the returned function handles one complete sweep. */
export function createAgentWatchdog(deps: AgentWatchdogDeps): (jobs: readonly JobSearchItem[]) => Promise<void> {
  const { data, engine, tracker } = deps;
  const clock = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.error(`[agent-watchdog] ${m}`));
  const readCheckpoint = deps.readCheckpoint ?? readWipCheckpoint;
  /** Database-only work, serialised through the process-wide queue so an autocommitted write never joins
   * (and rolls back with) another handler's open `serialTx`. Engine and GitHub I/O stay outside it. */
  const db = deps.serialize ?? serialSection;
  let lastSweepMs: number | null = null;
  let watchedSince = new Date(clock()).toISOString();
  /** Job key → since when its worker has been connected without interruption. */
  const connectedSince = new Map<string, string>();
  /** Job key → the run's explicit or label ceiling, read once per job. */
  const runCeilings = new Map<string, ResolvedAgentSla | null>();

  async function observe(job: JobSearchItem, jobKey: string, now: string): Promise<JudgedJob> {
    const jobType = job.type ?? "";
    const worker = job.worker ? job.worker : null;
    const [attempt, leases, stored] = await db(async () => [
      await agentJobAttempts(data).get(jobKey),
      await data.table<JobActivationEvent>("job_activation_events", "id").find({ job_key: jobKey }),
      await agentJobProgress(data).get(jobKey),
    ] as const);
    const lease = leases.sort((a, b) => b.attempt - a.attempt)[0];
    const activatedAt = worker === null ? null : (lease?.activated_at ?? attempt?.activated_at ?? now);
    const seen = tracker.get(jobKey);
    const instance = seen?.instance ?? stored?.worker_instance ?? null;
    const live = worker !== null && instance !== null && deps.isInstanceLive(instance);
    if (!live) connectedSince.delete(jobKey);
    else if (!connectedSince.has(jobKey)) connectedSince.set(jobKey, now);
    // The first sweep that sees a connected worker starts the count, never an earlier silence. A worker
    // already connected when watching began counts from its transcript.
    // The open call: the tracker's view, else (after a restart) the stored one of the same worker
    // instance; never one from before this attempt's activation.
    const call = seen ? seen.openCall
      : stored?.open_call && stored.open_call_at && stored.worker_instance === instance
        ? { name: stored.open_call, startedAt: stored.open_call_at }
        : null;
    const openCall = activatedAt !== null && call !== null && Date.parse(call.startedAt) >= Date.parse(activatedAt) ? call : null;
    const progress: AgentJobProgress = {
      job_key: jobKey,
      process_instance_key: job.processInstanceKey ?? "",
      job_type: jobType,
      element_instance_key: job.elementInstanceKey ?? stored?.element_instance_key ?? null,
      worker_instance: instance,
      observable: live ? 1 : 0,
      progress_at: live
        ? latest(stored?.observable === 1 ? stored.progress_at : connectedSince.get(jobKey), seen?.progressAt, activatedAt, watchedSince)
        : (stored?.progress_at ?? null),
      repeat_count: seen?.repeatCount ?? 0,
      repeated_call: seen?.repeatedCall ?? null,
      open_call: openCall?.name ?? null,
      open_call_at: openCall?.startedAt ?? null,
      updated_at: now,
    };
    await db(async () => {
      if (stored) {
        const { job_key, ...patch } = progress;
        await agentJobProgress(data).update(job_key, patch);
      } else {
        await agentJobProgress(data).insert(progress);
      }
    });
    return {
      job,
      jobKey,
      jobType,
      worker,
      queuedSince: worker === null ? (lease?.ended_at ?? attempt?.first_seen_at ?? now) : null,
      activatedAt,
      progress,
    };
  }

  async function ceilingOf(j: JudgedJob): Promise<ResolvedAgentSla> {
    let own = runCeilings.get(j.jobKey);
    if (own === undefined) {
      const pik = j.job.processInstanceKey ?? "";
      const source = await readProcessVariable(engine, pik, "agentSlaSource");
      const timeout = await readProcessVariable(engine, pik, "agentSlaTimeout");
      own = null;
      if (typeof source === "string" && (source === "explicit" || source.startsWith("label:"))) {
        try {
          const parsed = parseAgentSlaOverride(timeout);
          if (parsed !== null) own = { timeout: parsed, source: source === "explicit" ? source : `label:${source.slice("label:".length)}` };
        } catch {
          // An unusable value keeps the default.
        }
      }
      runCeilings.set(j.jobKey, own);
    }
    return agentSlaForJobType(own ?? { timeout: AGENT_SLA_TIMEOUT, source: "default" }, j.jobType);
  }

  /** Raise one escalation, unless this alert is already delivered. A row saved without its escalation
   * key (a crash between the save and the create) is PENDING, not raised: the next sweep delivers it, so
   * a crash can at worst duplicate one alert, never lose it. */
  async function raise(alert: Omit<AgentBudgetAlert, "escalation_instance_key" | "raised_at" | "resolved_at">, now: string): Promise<void> {
    const table = agentBudgetAlerts(data);
    const pending = await db(async () => {
      const existing = await table.get(alert.id);
      if (isDelivered(existing)) return false;
      await saveAgentBudgetAlert(data, { ...alert, escalation_instance_key: null, raised_at: now, resolved_at: null });
      return true;
    });
    if (!pending) return;
    let key: string;
    try {
      const created = await engine.createInstance({
        processDefinitionId: ESCALATION_PROCESS_ID,
        variables: {
          question: alert.question,
          escalationAssignee: null,
          escalationSlaTimeout: deps.escalationSlaTimeout,
          resolution: null,
          answer: null,
        },
      });
      key = String(created.processInstanceKey);
    } catch (err) {
      await db(() => table.update(alert.id, { resolved_at: now })); // retried by the next sweep
      throw err;
    }
    await db(async () => {
      await table.update(alert.id, { escalation_instance_key: key });
      // The question row the task inbox reads for this instance.
      await recordFeatureEscalation(data, { featureKey: key, question: alert.question, jobKey: alert.id });
    });
  }

  async function withdraw(alert: AgentBudgetAlert, now: string): Promise<void> {
    if (alert.escalation_instance_key) {
      try {
        await engine.cancelInstance({ processInstanceKey: alert.escalation_instance_key });
      } catch (err) {
        // Already answered ⇒ nothing to withdraw. Anything else is retried by the next sweep.
        if (!/not.?found|\b404\b/i.test(errorText(err))) throw err;
      }
    }
    await db(() => agentBudgetAlerts(data).update(alert.id, { resolved_at: now }));
  }

  /** Whether a job the sweep did not see still backs `alert` (unknown counts as still open). */
  async function causeStillOpen(alert: AgentBudgetAlert, seen: ReadonlySet<string>): Promise<boolean> {
    try {
      if (alert.job_key) {
        if (seen.has(alert.job_key) || !alert.process_instance_key) return false;
        const jobs = await engine.searchJobs({ processInstanceKey: alert.process_instance_key, state: "CREATED" });
        return jobs.length >= ENGINE_DEFAULT_PAGE_SIZE || jobs.some((j) => j.jobKey === alert.job_key);
      }
      const queued = await engine.searchJobs({ type: alert.job_type, state: "CREATED" });
      // searchJobs reads one server page: a full page may hide the job, so it proves nothing absent.
      return queued.length >= ENGINE_DEFAULT_PAGE_SIZE || queued.some((j) => !j.worker && j.jobKey.length > 0 && !seen.has(j.jobKey));
    } catch {
      return true;
    }
  }

  async function checkClaimed(j: JudgedJob, activatedAt: string, now: string): Promise<AgentLimit | null> {
    const ceiling = await ceilingOf(j);
    const budgets = { queue: agentQueueLimit(), progress: agentProgressLimit(), ceiling: ceiling.timeout };
    let progressAt = j.progress.observable === 1 ? j.progress.progress_at : null;
    const openCall = j.progress.open_call && j.progress.open_call_at ? { name: j.progress.open_call, startedAt: j.progress.open_call_at } : null;
    const judge = () => judgeAgentJob({ firstSeenAt: j.queuedSince, activatedAt, progressAt, openCall }, budgets, now);
    let limit = judge();
    if (limit === null || limit === "queue") return null;
    const id = `${j.jobKey}:${limit}`;
    const existing = await db(() => agentBudgetAlerts(data).get(id));
    if (limit === "ceiling" && isDelivered(existing)) return limit;
    let checkpoint: WipCheckpoint | null = null;
    let checkpointUnchecked = false;
    try {
      checkpoint = await readCheckpoint(
        engine,
        { processInstanceKey: j.job.processInstanceKey ?? "", elementInstanceKey: j.progress.element_instance_key, elementId: j.job.elementId ?? null },
        deps.token,
      );
    } catch (err) {
      log(`checkpoint of job ${j.jobKey} unreadable: ${errorText(err)}`);
      if (limit === "progress") return isDelivered(existing) ? limit : null;
      checkpointUnchecked = true;
    }
    if (checkpoint?.committedAt && progressAt !== null && Date.parse(checkpoint.committedAt) > Date.parse(progressAt)) {
      progressAt = checkpoint.committedAt;
      await db(() => agentJobProgress(data).update(j.jobKey, { progress_at: progressAt }));
      limit = judge();
      if (limit === null || limit === "queue") return null;
    }
    await raise({
      id: `${j.jobKey}:${limit}`,
      limit_kind: limit,
      job_type: j.jobType,
      job_key: j.jobKey,
      process_instance_key: j.job.processInstanceKey ?? null,
      question: buildAgentBudgetReason({
        limit,
        jobType: j.jobType,
        budget: budgets[limit],
        source: ceiling.source,
        activatedAt,
        worker: j.worker,
        progressAt,
        repeatedCall: j.progress.repeated_call,
        repeatCount: j.progress.repeat_count,
        openCall,
        checkpoint,
        checkpointUnchecked,
        now,
        recovery:
          `Process instance ${j.job.processInstanceKey ?? "unknown"}, task ${j.job.elementId ?? "unknown"}. The job has NOT been cancelled. ` +
          "Answer to let it keep running, or cancel the run to stop it. This escalation closes by itself when the job ends or progresses.",
      }),
      checkpoint_ref: checkpoint?.ref ?? null,
    }, now);
    return limit;
  }

  async function checkQueue(waiting: readonly JudgedJob[], now: string, keep: Set<string>): Promise<void> {
    const queue = agentQueueLimit();
    const byType = new Map<string, JudgedJob[]>();
    for (const j of waiting) {
      const limit = judgeAgentJob({ firstSeenAt: j.queuedSince, activatedAt: null, progressAt: null }, { queue, progress: "PT0S", ceiling: "PT0S" }, now);
      if (limit === "queue") byType.set(j.jobType, [...(byType.get(j.jobType) ?? []), j]);
    }
    for (const [jobType, jobs] of byType) {
      const id = `queue:${jobType}`;
      keep.add(id);
      if (isDelivered(await db(() => agentBudgetAlerts(data).get(id)))) continue;
      const oldest = Math.min(...jobs.map((j) => Date.parse(j.queuedSince ?? now)));
      await raise({
        id,
        limit_kind: "queue",
        job_type: jobType,
        job_key: null,
        process_instance_key: null,
        question: buildQueueLimitReason({
          jobType,
          queue,
          waiting: jobs.length,
          longestWaitMs: Date.parse(now) - oldest,
          capacity: await observeAgentTypeCapacity(data, engine, jobType),
        }),
        checkpoint_ref: null,
      }, now);
    }
  }

  return async (jobs) => {
    const nowMs = clock();
    const now = new Date(nowMs).toISOString();
    if (lastSweepMs !== null && nowMs - lastSweepMs > OBSERVATION_GAP_MS) watchedSince = now;
    lastSweepMs = nowMs;
    const open = new Set(jobs.map((j) => j.jobKey ?? ""));
    tracker.retain(open);
    for (const map of [connectedSince, runCeilings]) for (const key of map.keys()) if (!open.has(key)) map.delete(key);

    const keep = new Set<string>();
    const waiting: JudgedJob[] = [];
    let complete = true;
    for (const job of jobs) {
      if (!job.jobKey) continue;
      try {
        const judged = await observe(job, job.jobKey, now);
        // A delivery-graph node raises its own capacity alert (issue #1020).
        if (judged.activatedAt === null) {
          if (!isDeliveryNode(job)) waiting.push(judged);
          continue;
        }
        if (hasOwnBudgetCheck(job)) {
          // Its verdict row belongs to the check until the job is gone.
          keep.add(`${job.jobKey}:progress`).add(`${job.jobKey}:ceiling`);
          continue;
        }
        // Unobservable progress proves neither a stall nor a recovery.
        if (judged.progress.observable !== 1) keep.add(`${job.jobKey}:progress`);
        const limit = await checkClaimed(judged, judged.activatedAt, now);
        if (limit) keep.add(`${job.jobKey}:${limit}`);
      } catch (err) {
        complete = false;
        log(`job ${job.jobKey}: ${errorText(err)}`);
      }
    }
    try {
      await checkQueue(waiting, now, keep);
    } catch (err) {
      complete = false;
      log(`queue budget: ${errorText(err)}`);
    }
    // Without a full picture an alert may still have its cause.
    if (!complete) return;
    for (const alert of await db(() => openAgentBudgetAlerts(data))) {
      if (keep.has(alert.id)) continue;
      try {
        // Issue #891: offset paging can skip a live job; confirm its cause is gone before withdrawing.
        if (await causeStillOpen(alert, open)) continue;
        await withdraw(alert, now);
      } catch (err) {
        log(`withdrawing ${alert.id}: ${errorText(err)}`);
      }
    }
    // An open job's row was just refreshed, so an old one belongs to a closed job.
    await db(() => data.open().exec("DELETE FROM agent_job_progress WHERE updated_at < ?", [new Date(nowMs - PROGRESS_RETENTION_MS).toISOString()]));
  };
}

/** The capacity escalation for one job type. Pure. */
export function buildQueueLimitReason(input: {
  jobType: string;
  queue: string;
  waiting: number;
  longestWaitMs: number;
  capacity: AgentTypeCapacity;
}): string {
  const { serving, busy } = input.capacity;
  const supply = serving === null
    ? "the worker supply for it is unknown"
    : serving === 0
      ? "no worker is on record serving it"
      : `at least ${serving} worker(s) are on record serving it, ${busy === null ? "an unknown number" : `at least ${busy}`} of them busy`;
  return (
    `Queue limit reached: no worker has claimed ${input.waiting === 1 ? "a job" : `${input.waiting} jobs`} of type ${input.jobType} ` +
    `for up to ~${humanizeMs(input.longestWaitMs)} (queue limit ${input.queue} ≈ ${humanizeIsoDuration(input.queue)}); ${supply}. ` +
    "This is a capacity problem. Nothing was cancelled and nothing hung: the work has not started. " +
    `Keep waiting (just answer this), add a worker that serves ${input.jobType}, or abandon the waiting run from its page. ` +
    "This escalation closes by itself once a worker claims the work."
  );
}
