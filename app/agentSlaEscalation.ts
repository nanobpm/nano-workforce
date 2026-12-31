// Agent-task SLA-escalation reason builder (issue #879) — the single canonical, pure text builder for
// the human-facing escalation raised when an agent service task's interrupting SLA timer boundary
// fires. It distinguishes the two outcomes the old wording conflated:
//
//   • NEVER OBSERVED ACTIVATED — no worker was ever observed to pick the job up (almost certainly
//     queue starvation / no capacity for the job type). The job sat CREATED for ~the whole SLA budget
//     and was cancelled by the boundary. Telling the human it is "hung or looping" and to "check its
//     progress" is a false diagnosis — the likely fix is CAPACITY, not intervention. The wording is
//     hedged (a worker could lease it in the final moment before the boundary fires, between activation
//     polls, unrecorded), so it reports the likely cause without over-claiming certainty.
//   • STARTED BUT EXCEEDED — a worker leased the job (an agent ran) but did not complete within the
//     budget — it may genuinely be hung or looping, and intervening / checking its progress is apt.
//
// The distinction is read from the durable activation ledger (`app/agentActivationLedger.ts`), which
// the poller populates while the job is live. Every escalation names the JOB TYPE and HOW LONG it
// waited, per the issue's acceptance criteria.
//
// Derivation over duplication: this is the ONE builder every agent-SLA recorder (implement-cell,
// merge-cell, retro) routes through, so the never-started/hung wording can never drift between sites.
// The pure `buildAgentSlaEscalationReason` is exhaustively testable; `agentSlaEscalationQuestion` is
// the thin async wrapper that reads the ledger and calls it.
import { type DataLayer, type EngineClient, paginate } from "@nanobpm/urban";
import { type AgentJobActivation, getAgentJobActivation } from "./agentActivationLedger.ts";
import { agentBudgetAlerts } from "./agentBudgetAlerts.ts";
import { type AgentLimit, agentProgressLimit, judgeAgentJob, OPEN_CALL_PROGRESS_LIMIT, type OpenToolCall } from "./agentBudgets.ts";
import { type AgentJobProgress, agentJobProgress, observedOpenCall, observedProgressAt } from "./agentProgress.ts";
import { describeAgentSlaSource } from "./agentSla.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import type { WipCheckpoint } from "./wipCheckpoint.ts";

/** The activation facts the builder needs (a slice of the ledger row), or `null` when the poller never
 * observed the job (activation unknown). */
export interface AgentSlaActivation {
  /** ISO ts a leasing worker was first observed; `null`/absent ⇒ never activated. */
  activatedAt?: string | null;
  /** ISO ts the job was first observed queued. */
  firstSeenAt?: string | null;
  /** The leasing worker's name, when known. */
  worker?: string | null;
}

export interface AgentSlaEscalationInput {
  /** The agent job type that timed out, e.g. `senior:feature`. Named in the reason. */
  jobType: string;
  /** The SLA budget (ISO-8601 duration) the boundary armed, e.g. `PT2H`. */
  sla: string;
  /** The activation record for this job, or `null` when the poller never observed it. */
  activation: AgentSlaActivation | null;
  /** Where the SLA came from (issue #1160): `explicit` | `label:<name>` | `default`. Omitted ⇒ unnamed. */
  source?: string | null;
  /** The escalation moment (ISO ts) — the elapsed wait is measured against it. */
  now: string;
  /** How the human resumes after answering — appended verbatim so each caller keeps its own
   * routing hint (e.g. "answer to resume … or abandon it"). */
  recovery: string;
}

/** Humanise a millisecond span to a compact, human-facing string (e.g. `2h 5m`, `45m`, `30s`). A
 * non-positive/NaN span renders `less than a minute`. */
export function humanizeMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "less than a minute";
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  return parts.join(" ") || "less than a minute";
}

/** Humanise an ISO-8601 duration (the SLA budget) to the same compact form, via the canonical parser. */
export function humanizeIsoDuration(iso: string): string {
  return humanizeMs(isoDurationToMs(iso, iso));
}

const elapsedMs = (fromIso: string | null | undefined, toIso: string): number | null => {
  if (!fromIso) return null;
  const from = Date.parse(fromIso);
  const to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return to - from;
};

/** Build the accurate, self-contained agent-SLA escalation reason. Pure — distinguishes never-started
 * (queue starvation) from started-but-hung, names the job type and how long it waited, then appends
 * the caller's recovery hint. */
export function buildAgentSlaEscalationReason(input: AgentSlaEscalationInput): string {
  const { jobType, sla, activation, now, recovery } = input;
  const slaHuman = humanizeIsoDuration(sla);
  const slaLabel = `SLA ${sla} ≈ ${slaHuman}${input.source ? `, ${describeAgentSlaSource(input.source)}` : ""}`;
  const activatedAt = activation?.activatedAt ?? null;

  if (activatedAt) {
    // STARTED BUT EXCEEDED: a worker leased the job, so it may genuinely be hung or looping.
    const queueMs = elapsedMs(activation?.firstSeenAt, activatedAt);
    const queuedClause = queueMs !== null && queueMs > 0
      ? ` (after waiting ~${humanizeMs(queueMs)} in the queue)`
      : "";
    const ranMs = elapsedMs(activatedAt, now);
    const ranClause = ranMs !== null && ranMs > 0 ? ` and then ran for ~${humanizeMs(ranMs)}` : "";
    const workerClause = activation?.worker ? ` (worker "${activation.worker}")` : "";
    return (
      `The ${jobType} agent started${queuedClause}${workerClause}${ranClause} but exceeded its time budget ` +
      `(${slaLabel}) without completing — it may be hung or looping. ${recovery}`
    );
  }

  // Measure the wait: from first-seen to now when the poller observed the queued job, else the full
  // SLA budget (the boundary fired exactly one budget after the task was entered).
  const waitedMs = elapsedMs(activation?.firstSeenAt, now);
  const waited = waitedMs !== null && waitedMs > 0 ? humanizeMs(waitedMs) : slaHuman;

  if (activation === null) {
    // ACTIVATION UNKNOWN: the poller never observed the job (e.g. the activation poll was unavailable).
    // Report the ambiguity honestly rather than guessing "hung" or "never started".
    return (
      `The ${jobType} agent did not complete within its time budget (${slaLabel}), and no ` +
      `worker-activation was ever recorded for it, so we cannot confirm whether a worker ever picked it ` +
      `up — it may have been starved of capacity for ${jobType}, or started and hung. ${recovery}`
    );
  }

  // NEVER OBSERVED ACTIVATED: seen queued, never seen leased. This is the best-effort observation of
  // queue starvation — hedged, because a worker could in principle lease the job in the final moment
  // before the boundary cancels it, between activation polls, and that would not be recorded. We report
  // the likely diagnosis (and its capacity fix) without over-claiming certainty.
  return (
    `No worker was ever observed to pick up the ${jobType} agent's job for its entire SLA budget ` +
    `(${slaLabel}): it was seen queued for ~${waited}, then the SLA boundary cancelled it. ` +
    `This is almost certainly queue starvation (no capacity for ${jobType}) rather than a hung or ` +
    `looping agent, so the likely fix is to add capacity for ${jobType} (enrol a worker that serves it, ` +
    `or reduce concurrent demand) rather than to check a non-existent agent's progress. (If a worker ` +
    `leased it in the final moment before the boundary fired, between activation polls, that would not ` +
    `have been recorded here.) ${recovery}`
  );
}

/** Issue #891: the escalation text of a claimed agent job that used up its progress budget or its
 * ceiling. It names the limit, the evidence (worker, last progress, a repeated call) and the checkpoint. */
export function buildAgentBudgetReason(input: {
  limit: Exclude<AgentLimit, "queue">;
  jobType: string;
  /** The budget that ran out (ISO-8601 duration). */
  budget: string;
  /** Where a ceiling came from (issue #1160). */
  source?: string | null;
  activatedAt: string;
  worker: string | null;
  progressAt: string | null;
  repeatedCall: string | null;
  repeatCount: number;
  /** The latest tool call, still running without a result. */
  openCall?: OpenToolCall | null;
  checkpoint: WipCheckpoint | null;
  /** The checkpoint could not be checked (unreadable, or the checkout repository is uncertain). */
  checkpointUnchecked?: boolean;
  now: string;
  recovery: string;
}): string {
  const span = (from: string): string => humanizeMs(elapsedMs(from, input.now) ?? 0);
  const who = `The ${input.jobType} agent${input.worker ? ` (worker "${input.worker}")` : ""}`;
  const budget = `${input.budget} ≈ ${humanizeIsoDuration(input.budget)}`;
  const loop = input.repeatedCall
    ? ` It is looping: its last ${input.repeatCount} tool calls only repeated earlier calls with the same results (latest: \`${input.repeatedCall}\`).`
    : "";
  const lead = input.limit === "progress"
    ? `No progress: ${who.charAt(0).toLowerCase()}${who.slice(1)} has made no progress for ~${span(input.progressAt ?? input.activatedAt)} ` +
      `(progress limit ${budget}). Last progress: ${input.progressAt ?? input.activatedAt}; it started at ${input.activatedAt}. Lease renewals do not count as progress.`
    : `Ceiling reached: ${who.charAt(0).toLowerCase()}${who.slice(1)} ran for ~${span(input.activatedAt)}, the longest this job may run ` +
      `(ceiling ${budget}${input.source ? `, ${describeAgentSlaSource(input.source)}` : ""}). It started at ${input.activatedAt}. ` +
      (input.progressAt ? `Last progress: ${input.progressAt}, ~${span(input.progressAt)} ago.` : "Its progress could not be observed.");
  const running = input.openCall
    ? ` Its latest tool call \`${input.openCall.name}\` has been running for ~${span(input.openCall.startedAt)} without a result (since ${input.openCall.startedAt}; a call may run ${OPEN_CALL_PROGRESS_LIMIT} ≈ ${humanizeIsoDuration(OPEN_CALL_PROGRESS_LIMIT)}).`
    : "";
  const checkpoint = input.checkpoint
    ? ` Latest WIP checkpoint: \`${input.checkpoint.ref}\` (${input.checkpoint.sha.slice(0, 10)}${input.checkpoint.committedAt ? `, ${input.checkpoint.committedAt}` : ""}); resume from it.`
    : input.checkpointUnchecked
      ? " The WIP checkpoint could not be checked."
      : " No WIP checkpoint was found.";
  return `${lead}${loop}${running}${checkpoint} ${input.recovery}`;
}

/** Read the activation ledger for this job and build the escalation reason — the thin async wrapper the
 * recorder workers call. `processInstanceKey` is the instance the agent job AND its SLA recorder share,
 * so the lookup is by (instance, jobType). An absent ledger row, or a failed lookup ⇒ activation unknown. */
export async function agentSlaEscalationQuestion(
  data: DataLayer,
  input: {
    processInstanceKey: string;
    jobType: string;
    sla: string;
    recovery: string;
    now?: string;
    /** Where the SLA came from (issue #1160); named in the reason when given. */
    source?: string | null;
  },
): Promise<string> {
  const now = input.now ?? new Date().toISOString();
  let activation: AgentSlaActivation | null = null;
  // Issue #891: the check that cancelled the job recorded which limit fired and its evidence.
  let verdict: string | null = null;
  if (input.processInstanceKey && input.processInstanceKey.length > 0) {
    let row: AgentJobActivation | undefined;
    try {
      row = await getAgentJobActivation(data, input.processInstanceKey, input.jobType);
      if (row?.job_key) {
        const alerts = await agentBudgetAlerts(data).find({ job_key: row.job_key });
        verdict = alerts.sort((a, b) => b.raised_at.localeCompare(a.raised_at))[0]?.question ?? null;
      }
    } catch {
      // Ledger unavailable ⇒ activation unknown. The escalation must still open (issue #1159): a
      // starvation expiry already cancelled the agent, so throwing here would strand the run.
      row = undefined;
    }
    if (row) {
      activation = {
        activatedAt: row.activated_at,
        firstSeenAt: row.first_seen_at,
        worker: row.worker,
      };
    }
  }
  if (verdict !== null) return `${verdict} ${input.recovery}`;
  return buildAgentSlaEscalationReason({
    jobType: input.jobType,
    sla: input.sla,
    activation,
    now,
    recovery: input.recovery,
    source: input.source ?? null,
  });
}

export interface AgentSlaVerdict {
  expired: boolean;
  reason: string;
  /** Issue #891: which budget ran out, when the job was claimed. */
  limit?: Exclude<AgentLimit, "queue">;
  /** `reason` without the caller's recovery hint, for the step that records the escalation. */
  evidence?: string;
  /** The verified WIP checkpoint the resumed job starts from. */
  checkpointRef?: string | null;
}

/** The delivery-graph agent-node work-SLA check (issue #1016). It runs on the node's
 * serial `<slaCheckEvery>` (min(nodeTimeout, AGENT_SLA_CHECK_MAX_INTERVAL)) timer→check loop, so it never cancels the live job itself: it only decides whether the
 * work SLA has elapsed SINCE ACTIVATION (`activated_at + sla <= now`, per the durable activation ledger).
 * `expired: true` sets `<el>_slaExpired`, which fires the node's interrupting conditional SLA boundary
 * into the timeout escalation (`reason` stating the worker + activation time); otherwise the job keeps
 * running/queued untouched. A job not yet observed as activated (queued,
 * or leased after the last poll) is NEVER expired — its work SLA has not provably started, and because
 * nothing is cancelled a lease racing this read is harmless (the next cycle sees the activation). Queue
 * time therefore never escalates; queue/capacity alerting is the separate `deliveryNodeQueueWaitCheck` below (issue #1020). */
export async function deliveryNodeSlaCheck(
  data: DataLayer,
  input: {
    processInstanceKey: string;
    activationJobType: string;
    jobType: string;
    sla: string;
    /** The engine job key of the watched task's CURRENT attempt (issue #1016 review). The ledger row is
     * honoured only when it tracks this exact job: after a Retry, the row still describes the PREVIOUS
     * attempt until the poller observes the replacement, and reading it would expire a fresh,
     * never-activated retry with the old worker's facts. `null` (unknown) ⇒ the activation is not
     * provably this attempt's ⇒ never expired (nothing is cancelled; the next check re-reads). */
    currentJobKey: string | null;
    /** Issue #1159: the separate, longer QUEUE-STARVATION limit has elapsed since the task was entered
     * (set by the fixed-type cell's starvation branch, e.g. implement-cell's `implementSlaStarved`).
     * Once starved, a job whose activation is NOT provable for the current attempt (never activated,
     * not yet observed, or the ledger is unavailable) is reported expired — failing CLOSED, so a
     * never-activated job still escalates instead of parking forever. A provably-activated job is
     * still judged only by its work budget since activation. */
    starved?: boolean;
    /** Issue #891: the worker the engine reports leasing the current attempt; `null` ⇒ it is unleased.
     * An observed, unleased job is provably queued and is never expired. Omitted ⇒ unknown. */
    currentWorker?: string | null;
    /** Where `sla` came from; named in the ceiling escalation. */
    source?: string | null;
    /** The job's WIP checkpoint. A checkpoint newer than the last observed progress IS progress; a
     * THROW means it could not be read, which defers a no-progress verdict (the ceiling still applies). */
    checkpoint?: (elementInstanceKey: string) => Promise<WipCheckpoint | null>;
    now?: string;
  },
): Promise<AgentSlaVerdict> {
  const now = input.now ?? new Date().toISOString();
  let ledgerRow: AgentJobActivation | undefined;
  try {
    ledgerRow = input.processInstanceKey.length > 0
      ? await getAgentJobActivation(data, input.processInstanceKey, input.activationJobType)
      : undefined;
  } catch {
    // Ledger unavailable ⇒ activation unknown (never expired on the work budget; the starvation limit
    // still bounds it — see `starved`).
    ledgerRow = undefined;
  }
  // Bind to the current attempt — fail closed on a missing/mismatched job key.
  const row = ledgerRow && input.currentJobKey !== null && ledgerRow.job_key === input.currentJobKey
    ? ledgerRow
    : undefined;
  // Issue #891: the engine's live "unleased" answer outranks ledger history: a row kept from an earlier,
  // lease-timed-out activation (or no row at all) never makes queued work look claimed or starved.
  const engineQueued = input.currentWorker === null;
  if (row?.activated_at && !engineQueued) {
    const verdict = await judgeClaimedJob(data, row, row.activated_at, input, now);
    if (verdict) return verdict;
  }
  // Issue #891: queued work is never cancelled; the watchdog raises the capacity escalation.
  const expired = !engineQueued && !row?.activated_at && input.starved === true;
  const activation: AgentSlaActivation | null = row
    ? { activatedAt: row.activated_at, firstSeenAt: row.first_seen_at, worker: row.worker }
    : null;
  const recovery = activation?.activatedAt
    ? `Activated at ${activation.activatedAt}${activation.worker ? ` by worker "${activation.worker}"` : ""} — check that run's branch/draft PR for partial work before retrying or reassigning.`
    : "Check the job's state before retrying or reassigning.";
  return {
    expired,
    reason: buildAgentSlaEscalationReason({ jobType: input.jobType, sla: input.sla, activation, now, recovery }),
  };
}

/** Judge a claimed job on its progress budget and ceiling (issue #891); `null` ⇒ within both. */
async function judgeClaimedJob(
  data: DataLayer,
  row: AgentJobActivation,
  activatedAt: string,
  input: {
    jobType: string;
    sla: string;
    source?: string | null;
    checkpoint?: (elementInstanceKey: string) => Promise<WipCheckpoint | null>;
  },
  now: string,
): Promise<AgentSlaVerdict | null> {
  let progress: AgentJobProgress | undefined;
  try {
    progress = row.job_key ? await agentJobProgress(data).get(row.job_key) : undefined;
  } catch {
    progress = undefined; // progress unknown ⇒ only the ceiling bounds the job
  }
  const budgets = { queue: "PT0S", progress: agentProgressLimit(), ceiling: input.sla };
  let progressAt = observedProgressAt(progress, now);
  const openCall = observedOpenCall(progress, now);
  const judge = () => judgeAgentJob({ firstSeenAt: row.first_seen_at, activatedAt, progressAt, openCall }, budgets, now);
  let limit = judge();
  if (limit === null || limit === "queue") return null;
  let checkpoint: WipCheckpoint | null = null;
  let checkpointUnchecked = false;
  if (input.checkpoint && !progress?.element_instance_key) {
    // Issue #891: no progress row yet (e.g. before the first complete watchdog sweep) means the
    // checkpoint's identity is unknown — never reported as "no checkpoint".
    if (limit === "progress") return null;
    checkpointUnchecked = true;
  } else if (progress?.element_instance_key && input.checkpoint) {
    try {
      checkpoint = await input.checkpoint(progress.element_instance_key);
    } catch {
      // Unknown is never "absent": no no-progress verdict on that basis.
      if (limit === "progress") return null;
      checkpointUnchecked = true;
    }
    const at = checkpoint?.committedAt ?? null;
    if (at !== null && progressAt !== null && Date.parse(at) > Date.parse(progressAt)) {
      progressAt = at;
      limit = judge();
      if (limit === null || limit === "queue") return null;
    }
  }
  const evidence = buildAgentBudgetReason({
    limit,
    jobType: input.jobType,
    budget: limit === "progress" ? budgets.progress : budgets.ceiling,
    source: input.source ?? null,
    activatedAt,
    worker: row.worker,
    progressAt,
    repeatedCall: progress?.repeated_call ?? null,
    repeatCount: progress?.repeat_count ?? 0,
    openCall,
    checkpoint,
    checkpointUnchecked,
    now,
    recovery: "",
  }).trimEnd();
  return {
    expired: true,
    reason: `${evidence} Check that run's branch/draft PR for partial work before retrying or reassigning.`,
    limit,
    evidence,
    checkpointRef: checkpoint?.ref ?? null,
  };
}

/** Worker capacity for one agent job type (issues #1020, #2069). `null` ⇒ unknown. */
export interface AgentTypeCapacity {
  /** Current supply: distinct workers known to serve the type that hold a live job or were seen active
   * (on any type) within the queue-wait window. A lower bound: a worker that never leased the type is not known to serve it. */
  serving: number | null;
  /** Distinct workers on record for the type, however long ago (ephemeral workers long gone included). */
  onRecord: number | null;
  /** How many of `serving` hold a live job of ANY type, i.e. cannot take this one now. */
  busy: number | null;
  /** The job types those busy workers hold, most workers first. */
  busyWith: readonly { jobType: string; workers: number }[];
}

/** How many job types the alert names before it summarises the rest. */
const BUSY_TYPES_NAMED = 3;

/** The one wording of a type's worker supply, shared by both queue alerts. Pure. */
export function describeAgentTypeCapacity(jobType: string, capacity: AgentTypeCapacity, window: string): string {
  const { serving, onRecord, busy, busyWith } = capacity;
  if (serving === null) return `the worker supply for ${jobType} is unknown`;
  if (serving === 0) {
    return onRecord
      ? `no worker known to serve ${jobType} was active in the last ${humanizeIsoDuration(window)} (${onRecord} on record from earlier)`
      : `no worker is on record serving ${jobType}`;
  }
  const supply = `at least ${serving} recently active worker${serving === 1 ? " serves" : "s serve"} it`;
  if (busy === null) return `${supply}; how many are busy is unknown`;
  if (busy === 0) return `${supply}; none of them is busy`;
  const named = busyWith.slice(0, BUSY_TYPES_NAMED).map((t) => `${t.jobType} ${t.workers}`);
  const rest = busyWith.length - named.length;
  if (rest > 0) named.push(`${rest} more type${rest === 1 ? "" : "s"}`);
  const who = busy < serving ? `${busy} of them ${busy === 1 ? "is" : "are"}` : serving === 1 ? "it is" : `all ${serving} are`;
  return `${supply}; ${who} busy with other jobs (${named.join(", ")})`;
}

/** Build the capacity-specific queue-wait alert (issue #1020). Pure. It names the job type, how long the
 * job has waited unclaimed, and the observed worker capacity for the type, so the operator's fix is
 * obvious (add capacity / reduce concurrent demand) — and it states that the job was NOT cancelled. */
export function buildQueueWaitAlertReason(input: {
  jobType: string;
  /** The queue-wait threshold that elapsed (ISO-8601 duration). */
  queueWait: string;
  /** ISO ts the job was first observed queued, or `null` when the poller never observed it. */
  firstSeenAt: string | null;
  capacity: AgentTypeCapacity;
  now: string;
}): string {
  const waitedMs = elapsedMs(input.firstSeenAt, input.now);
  const waited = waitedMs !== null && waitedMs > 0 ? humanizeMs(waitedMs) : humanizeIsoDuration(input.queueWait);
  const capacity = describeAgentTypeCapacity(input.jobType, input.capacity, input.queueWait);
  return (
    `No worker picked up \`${input.jobType}\` for ${waited} (queue-wait threshold ${input.queueWait} ≈ ` +
    `${humanizeIsoDuration(input.queueWait)}); ${capacity}. The job has NOT been cancelled — it keeps its ` +
    `queue position and its work SLA only starts once a worker activates it. The likely fix is capacity: ` +
    `enrol a worker that serves ${input.jobType}, or reduce concurrent demand. Acknowledge this alert to dismiss it.`
  );
}

/** The delivery-graph agent-node QUEUE-WAIT check (issue #1020). Runs once on the node's separate,
 * longer `queueWait` timer inside `<el>_work`. It never cancels the job: it reports `starved: true` only
 * when the watched job's CURRENT attempt is provably still unclaimed (no activation recorded for that
 * job key) — then the node raises a non-interrupting capacity alert while the job stays queued. A job
 * already activated (or already gone, `currentJobKey` null) is never alerted. */
export async function deliveryNodeQueueWaitCheck(
  data: DataLayer,
  input: {
    processInstanceKey: string;
    activationJobType: string;
    jobType: string;
    queueWait: string;
    currentJobKey: string | null;
    /** The worker the engine reports leasing the current attempt, if any — a lease is proof of a claim
     * even before the poller records the activation in the ledger. */
    currentWorker?: string | null;
    capacity: AgentTypeCapacity;
    now?: string;
  },
): Promise<{ starved: boolean; reason: string }> {
  const now = input.now ?? new Date().toISOString();
  if (input.currentJobKey === null) return { starved: false, reason: "" };
  if (typeof input.currentWorker === "string" && input.currentWorker.length > 0) return { starved: false, reason: "" };
  let row: AgentJobActivation | undefined;
  try {
    row = input.processInstanceKey.length > 0
      ? await getAgentJobActivation(data, input.processInstanceKey, input.activationJobType)
      : undefined;
  } catch {
    row = undefined;
  }
  const current = row && row.job_key === input.currentJobKey ? row : undefined;
  if (current?.activated_at) return { starved: false, reason: "" };
  return {
    starved: true,
    reason: buildQueueWaitAlertReason({
      jobType: input.jobType,
      queueWait: input.queueWait,
      firstSeenAt: current?.first_seen_at ?? null,
      capacity: input.capacity,
      now,
    }),
  };
}

/** The live-job facts the capacity observation needs (a slice of the engine's job row). */
export interface LiveAgentJob {
  type?: string;
  processInstanceKey?: string;
  worker?: string;
}

/** Every open job of every type, for {@link observeAgentTypeCapacity}; `null` when it could not be read.
 * Paged to the end: queued jobs would otherwise crowd leased ones off a single page. */
export async function readLiveJobs(engine: Pick<EngineClient, "searchJobsPage">): Promise<LiveAgentJob[] | null> {
  try {
    const jobs: LiveAgentJob[] = [];
    for await (const j of paginate((page) => engine.searchJobsPage({ filter: { state: "CREATED" }, page }))) jobs.push(j);
    return jobs;
  } catch {
    return null;
  }
}

/** Observe the worker capacity for a job type (issues #1020, #2069), best-effort. The activation history
 * says which workers serve the type and when each was last active on ANY type; `liveJobs` (all types)
 * says which are busy now. An unreadable side degrades to `null`. */
export async function observeAgentTypeCapacity(
  data: DataLayer,
  liveJobs: readonly LiveAgentJob[] | null,
  jobType: string,
  /** `window`: how recently (ISO-8601 duration) a worker must have been active to count as supply. */
  input: { window: string; now: string },
): Promise<AgentTypeCapacity> {
  const held = new Map<string, Set<string>>();
  for (const j of liveJobs ?? []) {
    if (j.worker) held.set(j.worker, (held.get(j.worker) ?? new Set()).add(j.type ?? "unknown"));
  }
  let history: { worker: string; last_active_at: string }[];
  try {
    history = await data.open().query<{ worker: string; last_active_at: string }>(
      `SELECT worker, MAX(at) AS last_active_at FROM (
         SELECT worker, job_type, activated_at AS at FROM agent_job_attempts WHERE activated_at IS NOT NULL AND worker <> ''
         UNION ALL
         SELECT worker, job_type, last_seen_at AS at FROM job_activation_events
       ) GROUP BY worker HAVING SUM(job_type = ?) > 0`,
      [jobType],
    );
  } catch {
    // Without the history nobody knows who serves the type: never report that as "no worker".
    return { serving: null, onRecord: null, busy: null, busyWith: [] };
  }
  const since = Date.parse(input.now) - isoDurationToMs(input.window, input.window);
  const onRecord = new Set(history.map((h) => h.worker));
  const serving = new Set(history.filter((h) => held.has(h.worker) || Date.parse(h.last_active_at) >= since).map((h) => h.worker));
  // A lease the poller has not recorded yet also proves its worker serves the type.
  for (const [worker, types] of held) {
    if (types.has(jobType)) {
      onRecord.add(worker);
      serving.add(worker);
    }
  }
  const perType = new Map<string, number>();
  let busy = 0;
  for (const worker of serving) {
    const types = held.get(worker);
    if (!types) continue;
    busy++;
    for (const t of types) perType.set(t, (perType.get(t) ?? 0) + 1);
  }
  return {
    // Without the live jobs, "nobody recently active" may only mean every worker is on a long lease or
    // that a new lease is not recorded yet: an unread lease is unknown supply, never zero.
    serving: liveJobs === null && serving.size === 0 ? null : serving.size,
    onRecord: onRecord.size,
    busy: liveJobs === null ? null : busy,
    busyWith: [...perType]
      .map(([type, workers]) => ({ jobType: type, workers }))
      .sort((a, b) => b.workers - a.workers || a.jobType.localeCompare(b.jobType)),
  };
}
