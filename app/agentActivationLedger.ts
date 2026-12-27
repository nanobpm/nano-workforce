// Agent-job activation ledger (issue #879) — the durable "did a worker ever pick this agent job up?"
// record every agent-task SLA-escalation reads to tell a NEVER-ACTIVATED (queue-starved) job apart
// from an ACTIVATED-but-hung one.
//
// Why it exists: an agent-task SLA boundary timer (`<bpmn:timeDuration>=agentSlaTimeout`) starts when
// the service task is ENTERED, so it bounds QUEUE time + RUN time together. Under fleet saturation a
// job can sit CREATED (no worker can take its type) for the whole budget and the boundary fires — but
// the escalation reported it as "hung or looping" and told the human to "check its progress" when
// there is none (issue #879: a `senior:feature` job queued 2h, never activated, then SLA-cancelled).
// The engine knows JobState::Created vs ::Activated, but once the boundary CANCELS the job that state
// is gone — so the observation must be captured WHILE the job is live and persisted. `pollAgentActivations`
// (app/service.ts) does exactly that, writing this ledger; the SLA-escalation recorders read it.
//
// The activation signal is the same one the review-round visibility uses (migration 005): the
// Camunda-8 `/v2/jobs/search` wire API collapses Activated -> CREATED (no ACTIVATED enum), so a leased
// job is recognised by its `worker` + `deadline` fields — a merely-queued job carries neither. This
// ledger generalises that to EVERY bounded agent job type and persists first-seen + first-activated.
//
// Advisory & best-effort (ADR 0056): this is an app-tier read model over the engine's job read model.
// It never activates/completes a job, publishes a message, or gates a BPMN sequence flow — it only
// enriches the human-facing escalation wording. A missing row (poller never observed the job) degrades
// to "activation unknown", never an error.
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type { DataLayer } from "@nanobpm/urban";

/** The agent job types that today carry an interrupting SLA timer boundary whose elapse escalates to a
 * human with a "hung or looping" reason — the class issue #879 guards. Kept as one list so the
 * activation poll's `/v2/jobs/search` type filter and the escalation recorders agree on exactly which
 * jobs are tracked. Every type here whose cell measures its SLA from activation (issue #1159/#1161 —
 * `pr.agent-sla-check` with an explicit `watchedElement`) reads its ledger row under this bare key, so a
 * missing entry would leave that cell's work budget unmeasurable until the queue-starvation limit. */
export const AGENT_SLA_JOB_TYPES: readonly string[] = [
  "senior:feature", // implement-cell
  "senior:trial-merge", // merge-cell
  "senior:integration-fix", // integration-fix cell (be_fix_agent_sla)
  "senior:conformance", // retro conformance
  "senior:retro", // retro synthesize
  "senior:fix-ci", // merge-loop CI-fix cell (be_fixci_sla)
  "senior:rebase", // merge-loop rebase cell (be_rebase_sla)
  // Also tracked for AUDIT PROVENANCE (issue #889 review): the escalation-steward record step reads
  // this row's `job_key` to persist the ACTUAL answering agent's activation key on the durable
  // auto-resolution (rather than its own record-task key), so the review surface points at the job that
  // made the decision. Since issue #1161 its SLA is activation-anchored too (`be_steward_sla`).
  "senior:escalation-steward", // escalation-steward agent (escalation-steward.bpmn, be_steward_sla)
  "senior:friction-analyst", // friction-sweep analyst (be_analyst_sla)
];

/** One ledger row: whether (and when) a worker picked up an agent job for a given process instance. */
export interface AgentJobActivation {
  /** Surrogate key `<process_instance_key>:<job_type>`. */
  id: string;
  process_instance_key: string;
  job_type: string;
  /** ISO ts the poller first observed the job (queued/CREATED). */
  first_seen_at: string;
  /** ISO ts first observed ACTIVATED (a leasing worker appeared); NULL ⇒ never started. */
  activated_at: string | null;
  /** The leasing worker's name at activation; NULL until activated. */
  worker: string | null;
  /** The engine job key of the attempt this row currently tracks; NULL when unknown (an old row or a
   * caller that did not supply one). A poll observation carrying a DIFFERENT job key is a new attempt
   * and resets the row — see {@link recordAgentJobObservation}. */
  job_key: string | null;
  updated_at: string;
}

/** The surrogate key for a (process instance, job type) pair — the agent job and its SLA-escalation
 * recorder share one process instance, so both sides key the ledger identically. */
export function agentActivationId(processInstanceKey: string, jobType: string): string {
  return `${processInstanceKey}:${jobType}`;
}

/** Record gateway over the activation ledger. */
export const agentActivations = (data: DataLayer) =>
  data.table<AgentJobActivation>("agent_job_activations", "id");

/** Upsert one poll observation of an agent job. On first sight records `first_seen_at`; the FIRST time
 * a leasing `worker` is observed it records `activated_at` + `worker` (a later re-observation of the
 * SAME attempt never moves the first-activation timestamp). Idempotent on a steady state.
 *
 * Retry isolation (issue #879 review): the same (process instance, job type) runs MULTIPLE times within
 * one instance when its cell retries (`ic_reImplement`, `mc_rerun`, merge-loop fix-ci/rebase reloops).
 * Each attempt is a distinct engine job with its own `jobKey`, so when an observation carries a job key
 * DIFFERENT from the one the row tracks, it is a NEW attempt and the row is RESET to it (first_seen_at /
 * activated_at / worker), discarding the earlier attempt's activation. Without this a sticky
 * first-activation row would make a later queued retry read the earlier attempt's worker and misdiagnose
 * a queue-starved retry as started/hung, and its elapsed times would fold in the prior attempt + human
 * wait. When the job key is unknown on either side the row keeps its prior first-sticky-activation
 * behaviour (the caller cannot prove a new attempt). */
export async function recordAgentJobObservation(
  data: DataLayer,
  input: {
    processInstanceKey: string;
    jobType: string;
    worker: string | null;
    jobKey?: string | null;
    now: string;
  },
): Promise<void> {
  const table = agentActivations(data);
  const id = agentActivationId(input.processInstanceKey, input.jobType);
  const worker = input.worker && input.worker.length > 0 ? input.worker : null;
  const jobKey = input.jobKey && input.jobKey.length > 0 ? input.jobKey : null;
  if (jobKey) await recordAgentJobAttempt(data, { ...input, worker, jobKey });
  const existing = await table.get(id);
  if (!existing) {
    await table.insert({
      id,
      process_instance_key: input.processInstanceKey,
      job_type: input.jobType,
      first_seen_at: input.now,
      activated_at: worker ? input.now : null,
      worker,
      job_key: jobKey,
      updated_at: input.now,
    });
    return;
  }
  const existingKey = existing.job_key && existing.job_key.length > 0 ? existing.job_key : null;
  // A different engine job key for the same (instance, jobType) is a NEW attempt — reset the row so it
  // reflects only the current attempt, never a stale earlier activation/wait.
  if (jobKey && existingKey && jobKey !== existingKey) {
    await table.update(id, {
      first_seen_at: input.now,
      activated_at: worker ? input.now : null,
      worker,
      job_key: jobKey,
      updated_at: input.now,
    });
    return;
  }
  // Same attempt (or job key unknown): capture the FIRST activation only, and adopt a newly-known job
  // key so a subsequent different one is recognised as a new attempt.
  const patch: Partial<AgentJobActivation> = {};
  if (worker && !existing.activated_at) {
    patch.activated_at = input.now;
    patch.worker = worker;
  }
  if (jobKey && !existingKey) patch.job_key = jobKey;
  // Only write when something changed: `updated_at` is a last-CHANGED stamp (no reader treats it as a
  // last-observed heartbeat), and the poller re-observes every CREATED job each pass, so an
  // unconditional bump would rewrite every row on every poll.
  if (Object.keys(patch).length > 0) {
    patch.updated_at = input.now;
    await table.update(id, patch);
  }
}

/** Read the activation record for a (process instance, job type), or `undefined` when the poller never
 * observed the job. */
export async function getAgentJobActivation(
  data: DataLayer,
  processInstanceKey: string,
  jobType: string,
): Promise<AgentJobActivation | undefined> {
  return agentActivations(data).get(agentActivationId(processInstanceKey, jobType));
}

/** Ledger `job_type` key for a DELIVERY-GRAPH agent node's job (issue #1016). A compiled delivery graph
 * hosts MANY agent nodes in ONE process instance, often sharing a job type (several `senior:feature`
 * nodes), so the bare (instance, jobType) key used by the fixed-type cells above would make parallel
 * nodes clobber each other's row. Qualifying the key with the node's leaf task element id (`<el>_task`)
 * keeps each node's activation fact distinct. The poller writes it; the node's SLA check reads it. */
export function deliveryNodeActivationJobType(jobType: string, taskElementId: string): string {
  return `${jobType}@${taskElementId}`;
}

/** One row per engine job attempt (issue #1262): unlike {@link AgentJobActivation}, a retry never
 * overwrites an earlier attempt, so every attempt's queue wait survives for the capacity rollup. */
export interface AgentJobAttempt {
  job_key: string;
  process_instance_key: string;
  /** The plain job type (a delivery-graph `@<el>` qualifier is stripped). */
  job_type: string;
  first_seen_at: string;
  activated_at: string | null;
  worker: string | null;
  /** First time a DIFFERENT worker was seen leasing this job (migration 234); null while single-worker. */
  worker_changed_at?: string | null;
  updated_at: string;
}

export const agentJobAttempts = (data: DataLayer) => data.table<AgentJobAttempt>("agent_job_attempts", "job_key");

/** Append (or advance) the attempt row for one job key. First sight records `first_seen_at`; the
 * first leasing worker records `activated_at`. Writes only on change. */
export async function recordAgentJobAttempt(
  data: DataLayer,
  input: { processInstanceKey: string; jobType: string; worker: string | null; jobKey: string; now: string },
): Promise<void> {
  const table = agentJobAttempts(data);
  const existing = await table.get(input.jobKey);
  if (!existing) {
    await table.insert({
      job_key: input.jobKey,
      process_instance_key: input.processInstanceKey,
      job_type: input.jobType.split("@")[0],
      first_seen_at: input.now,
      activated_at: input.worker ? input.now : null,
      worker: input.worker,
      updated_at: input.now,
    });
    return;
  }
  if (input.worker && !existing.activated_at) {
    await table.update(input.jobKey, { activated_at: input.now, worker: input.worker, updated_at: input.now });
  } else if (input.worker && existing.worker && input.worker !== existing.worker && !existing.worker_changed_at) {
    // Re-leased to a different worker: keep the first worker, but mark that it no longer owns every lease.
    await table.update(input.jobKey, { worker_changed_at: input.now, updated_at: input.now });
  }
}

/** Ledger rows untouched for this long are pruned. Every agent SLA budget is hours, so a row whose job
 * has not been observed for 30 days belongs to a finished or cancelled instance. */
export const ACTIVATION_LEDGER_RETENTION_MS = 30 * 86_400_000;

/** Bounded pruning (issue #1262): delete activation and attempt rows last changed more than 30 days
 * ago — except those of jobs still open (`liveJobKeys`, the complete sweep's job keys): `updated_at`
 * is last-CHANGED, so a long-queued job unchanged for 30 days must keep its accumulated wait.
 * Returns rows deleted. */
export function pruneAgentActivationLedger(db: SqliteDb, nowMs: number, liveJobKeys: readonly string[] = []): number {
  const cut = new Date(nowMs - ACTIVATION_LEDGER_RETENTION_MS).toISOString();
  const live = JSON.stringify([...new Set(liveJobKeys)]);
  return (
    db.run(
      "DELETE FROM agent_job_activations WHERE updated_at < ? AND (job_key IS NULL OR job_key NOT IN (SELECT value FROM json_each(?)))",
      [cut, live],
    ).changes +
    db.run("DELETE FROM agent_job_attempts WHERE updated_at < ? AND job_key NOT IN (SELECT value FROM json_each(?))", [cut, live]).changes
  );
}

/** The worker that leased the most recent ACTIVATED agent job in a process instance (issue #1424), or
 *  `undefined` when the poller never saw one activate. An escalation recorder runs in the same instance
 *  as the agent job it escalates, so this names the host that serviced the round even when the harness
 *  completed the job without an `agent` variable. Optional `jobTypes` narrows the lookup. */
export async function lastActivatedWorker(
  data: DataLayer,
  processInstanceKey: string,
  jobTypes?: readonly string[],
): Promise<string | undefined> {
  if (processInstanceKey === "") return undefined;
  const rows = await agentJobAttempts(data).find({ process_instance_key: processInstanceKey });
  let best: AgentJobAttempt | undefined;
  for (const r of rows) {
    if (!r.worker || !r.activated_at) continue;
    if (jobTypes && !jobTypes.includes(r.job_type)) continue;
    if (!best || (best.activated_at ?? "") < r.activated_at) best = r;
  }
  return best?.worker ?? undefined;
}
