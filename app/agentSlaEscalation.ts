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
import type { DataLayer } from "@nanobpm/urban";
import { type AgentJobActivation, agentActivations, getAgentJobActivation } from "./agentActivationLedger.ts";
import { describeAgentSlaSource } from "./agentSla.ts";
import { isoDurationToMs } from "./reviewWait.ts";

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
  if (input.processInstanceKey && input.processInstanceKey.length > 0) {
    let row: AgentJobActivation | undefined;
    try {
      row = await getAgentJobActivation(data, input.processInstanceKey, input.jobType);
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
  return buildAgentSlaEscalationReason({
    jobType: input.jobType,
    sla: input.sla,
    activation,
    now,
    recovery: input.recovery,
    source: input.source ?? null,
  });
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
    now?: string;
  },
): Promise<{ expired: boolean; reason: string }> {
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
  const activatedMs = row?.activated_at ? Date.parse(row.activated_at) : Number.NaN;
  const slaMs = isoDurationToMs(input.sla, "PT0S");
  const activated = Number.isFinite(activatedMs);
  const expired = activated ? Date.parse(now) - activatedMs >= slaMs : input.starved === true;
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

/** Worker capacity for one agent job type (issue #1020), best-effort LOWER BOUNDS: `serving` is how many
 * distinct workers are on record leasing this job type (the activation ledger keeps only each node's
 * LATEST attempt, so a queued retry drops the earlier attempt's worker — not full history), `busy` how
 * many currently hold a live leased job of that type (the engine search returns a single page, so leased
 * jobs beyond it are not seen). `null` ⇒ unknown. The alert text words both as lower bounds. */
export interface AgentTypeCapacity {
  serving: number | null;
  busy: number | null;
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
  const { serving, busy } = input.capacity;
  const capacity = serving === null
    ? `worker capacity for ${input.jobType} is unknown`
    : serving === 0
      ? `no worker is currently on record serving ${input.jobType}`
      : `at least ${serving} worker${serving === 1 ? " is" : "s are"} on record serving it, ${busy === null ? "an unknown number" : `at least ${busy}`} ${busy === 1 ? "is" : "are"} busy`;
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

/** Observe the worker capacity for a job type (issue #1020), best-effort: distinct workers ever seen
 * activating it in the ledger (`serving`; a delivery-node row is keyed `<type>@<el>`) and distinct
 * workers currently leasing a live job of the type (`busy`). Each side degrades to `null` on its OWN
 * read's failure (a ledger failure leaves `serving` unknown even when `busy` was observed). */
export async function observeAgentTypeCapacity(
  data: DataLayer,
  engine: { searchJobs(filter: { type?: string; state?: string }): Promise<readonly { worker?: string }[]> },
  jobType: string,
): Promise<AgentTypeCapacity> {
  let busyWorkers: Set<string> | null = null;
  try {
    const live = await engine.searchJobs({ type: jobType, state: "CREATED" });
    busyWorkers = new Set(live.map((j) => j.worker ?? "").filter((w) => w.length > 0));
  } catch {
    busyWorkers = null;
  }
  let serving: number | null = null;
  try {
    const rows = await agentActivations(data).find();
    const workers = new Set(
      rows
        .filter((r) => (r.job_type === jobType || r.job_type.startsWith(`${jobType}@`)) && r.worker)
        .map((r) => r.worker ?? ""),
    );
    for (const w of busyWorkers ?? []) workers.add(w);
    serving = workers.size;
  } catch {
    // Without the ledger the historical serving count is unknown — never report it as `busy.size`
    // (which would claim "no worker has been observed" when the history just could not be read).
    serving = null;
  }
  return { serving, busy: busyWorkers === null ? null : busyWorkers.size };
}
