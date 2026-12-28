// pr.agent-sla-check — the delivery-graph agent-node work-SLA check (issue #1016).
//
// Runs as `<el>_slaChk` on the compiled agent node's SERIAL `<slaCheckEvery>` (min(nodeTimeout,
// AGENT_SLA_CHECK_MAX_INTERVAL)) timer→check loop inside `<el>_work` (see `agentSlaCheckLines` in
// app/deliveryGraphCompiler.ts). It never cancels the live job: it reads the durable activation
// ledger (populated by the poller) and returns
//   • `agentSlaExpired: true`  — the work SLA has elapsed SINCE ACTIVATION: the expiry sets
//     `<el>_slaExpired`, firing the INTERRUPTING conditional boundary `<el>_slaBe` on `<el>_work`
//     into the timeout escalation, with `agentSlaReason` stating the worker + activation time;
//   • `agentSlaExpired: false` — still queued, activation not yet observed, or within budget: the
//     loop arms the next timer fire and the job keeps running.
// Issue #891: a claimed job also expires once it made no progress for its progress limit; the reason
// names the limit that fired, and `agentSlaCheckpoint` is the WIP checkpoint the resumed job starts from.

import type { AppJobHandler, EngineClient } from "@nanobpm/urban";
import { deliveryNodeActivationJobType } from "../../app/agentActivationLedger.ts";
import { recordAgentBudgetVerdict } from "../../app/agentBudgetAlerts.ts";
import { currentCeiling } from "../../app/agentSla.ts";
import { deliveryNodeQueueWaitCheck, deliveryNodeSlaCheck, observeAgentTypeCapacity, readLiveJobs } from "../../app/agentSlaEscalation.ts";
import type { AGENT_QUEUE_WAIT_RESULT_VARS, AGENT_SLA_CHECK_RESULT_VARS } from "../../app/deliveryGraph.ts";
import { callerInstanceKey } from "../../app/engineCaller.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { serialSection } from "../../app/serialTx.ts";
import { readWipCheckpoint } from "../../app/wipCheckpoint.ts";

interface In extends Record<string, unknown> {
  jobType?: string | null;
  nodeTimeout?: string | null;
  /** Issue #1159: a FIXED-type cell (implement-cell) names its watched agent task explicitly; its
   * activation is ledgered under the bare job type (the poller's `AGENT_SLA_JOB_TYPES` key). Absent ⇒
   * the delivery-graph `<el>_slaChk` → `<el>_task` convention with a node-qualified ledger key. */
  watchedElement?: string | null;
  /** Issue #1814: set by the shared `agent-work-sla` cell a delivery-graph agent node CALLS — the caller
   * node's element `<el>`. The check then runs in a CHILD instance: the watched job is `<el>_task` in
   * the PARENT (caller) instance, with the node-qualified ledger key. */
  nodeElement?: string | null;
  /** Where the run's ceiling came from (issue #1160); a frozen default is re-resolved (issue #891). */
  agentSlaSource?: string | null;
  /** Issue #1159: the cell's queue-starvation limit has elapsed (see `deliveryNodeSlaCheck`). */
  starved?: boolean | null;
  /** Issue #1020: QUEUE-WAIT mode. Set (to the elapsed queue-wait threshold) only on a delivery-graph
   * agent node's `<el>_qChk` task: the check then reports whether the current attempt is still
   * unclaimed (`agentQueueStarved`) with a capacity-specific `agentQueueReason`, and never touches the
   * work-SLA verdict. */
  queueCheck?: string | null;
}
// Keys derive from AGENT_SLA_CHECK_RESULT_VARS (reserved agent emit names) so they cannot drift.
type SlaOut = Record<(typeof AGENT_SLA_CHECK_RESULT_VARS)[0], boolean> & Record<(typeof AGENT_SLA_CHECK_RESULT_VARS)[1], string> & Record<(typeof AGENT_SLA_CHECK_RESULT_VARS)[2], string | null>;
type QueueOut = Record<(typeof AGENT_QUEUE_WAIT_RESULT_VARS)[0], boolean> & Record<(typeof AGENT_QUEUE_WAIT_RESULT_VARS)[1], string>;
type Out = SlaOut | QueueOut;

/** The SLA-check element id is `<el>_slaChk` (or the queue-wait check `<el>_qChk`, issue #1020); the watched agent leaf is `<el>_task`. */
export function watchedTaskElement(checkElementId: string): string {
  return `${checkElementId.replace(/_(slaChk|qChk)$/, "")}_task`;
}

/** Job states an UNFINISHED attempt of the watched task can be in, in PRIORITY tiers. A live attempt
 * (CREATED, or retry-exhausted FAILED parked on an incident) is the node's current attempt. An
 * ERROR_THROWN attempt is terminal in the engine and is NOT cancelled when an operator retries, so it
 * is only a FALLBACK when no live attempt exists — otherwise a historical errored job would collide
 * with the retry's CREATED job and blind the retry's SLA (fail-closed on null). */
export const WATCHED_JOB_STATE_TIERS = [["CREATED", "FAILED"], ["ERROR_THROWN"]] as const;
export const WATCHED_JOB_STATES = WATCHED_JOB_STATE_TIERS.flat();

/** The watched agent task's current attempt, with the lookup's certainty kept explicit (issue #1020):
 * `found` (exactly one job in the highest-priority non-empty tier, with its leasing worker if any),
 * `absent` (every tier searched and empty — the job is confirmed gone), or `inconclusive` (the search
 * failed, ids were blank, or several jobs share the winning tier). */
export type WatchedJobAttempt =
  | { status: "found"; jobKey: string; worker: string | null; state: string }
  | { status: "absent" }
  | { status: "inconclusive" };

export async function watchedJobAttempt(
  engine: Pick<EngineClient, "searchJobs">,
  processInstanceKey: string,
  elementId: string,
): Promise<WatchedJobAttempt> {
  if (processInstanceKey.length === 0 || elementId.length === 0) return { status: "inconclusive" };
  try {
    for (const tier of WATCHED_JOB_STATE_TIERS) {
      const jobs = (await Promise.all(tier.map(async (state) =>
        (await engine.searchJobs({ processInstanceKey, elementId, state })).map((j) => ({ ...j, state }))))).flat();
      const byKey = new Map(jobs.map((j) => [j.jobKey, j]));
      const live = [...byKey.values()].filter((j) => j.elementId === undefined || j.elementId === elementId);
      if (live.length === 0) continue;
      if (live.length !== 1 || live[0].jobKey.length === 0) return { status: "inconclusive" };
      const worker = typeof live[0].worker === "string" && live[0].worker.length > 0 ? live[0].worker : null;
      return { status: "found", jobKey: live[0].jobKey, worker, state: live[0].state };
    }
    return { status: "absent" };
  } catch {
    return { status: "inconclusive" };
  }
}

/** The engine job key of the watched agent task's current attempt, or `null` when it cannot be pinned to
 * exactly one job (absent or inconclusive) — the work-SLA check then fails closed. */
export async function currentWatchedJobKey(
  engine: Pick<EngineClient, "searchJobs">,
  processInstanceKey: string,
  elementId: string,
): Promise<string | null> {
  const attempt = await watchedJobAttempt(engine, processInstanceKey, elementId);
  return attempt.status === "found" ? attempt.jobKey : null;
}

/** Issue #1814: the caller instance of a called `agent-work-sla` child — the shared lookup (issue #1815). */
export { callerInstanceKey } from "../../app/engineCaller.ts";

/** Issue #891: the engine's lease answer for the SLA check. Only a `CREATED` job's missing worker means
 * "queued"; a FAILED / ERROR_THROWN attempt has no lease by nature and is never exempt as queued. */
export function leaseOf(attempt: WatchedJobAttempt): { currentWorker?: string | null } {
  return attempt.status === "found" && attempt.state === "CREATED" ? { currentWorker: attempt.worker } : {};
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const jobType = typeof job.variables.jobType === "string" ? job.variables.jobType : "";
  const sla = typeof job.variables.nodeTimeout === "string" ? job.variables.nodeTimeout : "";
  const ownKey = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
  const el = typeof job.elementId === "string" ? job.elementId : "";
  const nodeElement = typeof job.variables.nodeElement === "string" && job.variables.nodeElement.length > 0 ? job.variables.nodeElement : null;
  const pik = nodeElement !== null ? await callerInstanceKey(app.engine, ownKey) : ownKey;
  const explicit = typeof job.variables.watchedElement === "string" && job.variables.watchedElement.length > 0
    ? job.variables.watchedElement
    : null;
  const watched = nodeElement !== null ? `${nodeElement}_task` : (explicit ?? watchedTaskElement(el));
  const attempt = await watchedJobAttempt(app.engine, pik, watched);
  const currentJobKey = attempt.status === "found" ? attempt.jobKey : null;
  const activationJobType = explicit !== null ? jobType : deliveryNodeActivationJobType(jobType, watched);
  const now = new Date(app.now()).toISOString();
  const queueWait = typeof job.variables.queueCheck === "string" ? job.variables.queueCheck : "";
  if (queueWait.length > 0) {
    // An inconclusive lookup is NOT proof the job is gone: throw so the engine retries this check (with
    // its retry backoff, an incident once exhausted) instead of silently ending the one-shot queue branch.
    if (attempt.status === "inconclusive") {
      throw new Error(`agent-queue-wait-check: could not pin the current attempt of ${watched} in ${pik || "<no instance>"}; retrying`);
    }
    const capacity = await observeAgentTypeCapacity(app.data, await readLiveJobs(app.engine), jobType, { window: queueWait, now });
    const { starved, reason } = await deliveryNodeQueueWaitCheck(app.data, {
      processInstanceKey: pik,
      currentJobKey,
      currentWorker: attempt.status === "found" ? attempt.worker : null,
      activationJobType,
      jobType,
      queueWait,
      capacity,
      now,
    });
    app.log.info("agent-queue-wait-check", { pik, el, watched, jobType, starved, ...capacity, busyWith: capacity.busyWith.map((t) => `${t.jobType} ${t.workers}`).join(", ") });
    return { agentQueueStarved: starved, agentQueueReason: reason };
  }
  // Issue #891: a fixed-type process that records no provenance (retro, escalation-steward,
  // friction-sweep) seeds only the global default, so its limit IS the default and the job type's
  // configured ceiling applies. A delivery node's own `nodeTimeout` has no provenance and stands.
  const source = typeof job.variables.agentSlaSource === "string"
    ? job.variables.agentSlaSource
    : nodeElement === null ? "default" : null;
  const verdict = await deliveryNodeSlaCheck(app.data, {
    processInstanceKey: pik,
    currentJobKey,
    activationJobType,
    jobType,
    sla: nodeElement === null && explicit === null ? sla : currentCeiling(sla, source, jobType),
    source,
    ...leaseOf(attempt),
    checkpoint: (elementInstanceKey) => readWipCheckpoint(app.engine, { processInstanceKey: pik, elementInstanceKey, elementId: watched }, process.env.GITHUB_TOKEN ?? ""),
    starved: job.variables.starved === true,
    // The injected app clock (virtual under the testkit, live in production) — never wall-clock, so
    // `now` shares the time base of the ledger's `activated_at` and the engine's timers.
    now,
  });
  const { expired, reason, limit, evidence } = verdict;
  const checkpointRef = verdict.checkpointRef ?? null;
  if (limit && evidence && currentJobKey !== null) {
    try {
      // The shared SQLite queue: never join (and roll back with) another handler's open transaction.
      await serialSection(() => recordAgentBudgetVerdict(app.data, {
        limit, jobType, jobKey: currentJobKey, processInstanceKey: pik, question: evidence, checkpointRef, now,
      }));
    } catch (err) {
      // The escalation still opens, with the generic text.
      app.log.warn("agent-sla-check: verdict not recorded", { pik, jobType, err: String(err) });
    }
  }
  app.log.info("agent-sla-check", { pik, el, watched, jobType, expired, limit: limit ?? null });
  return { agentSlaExpired: expired, agentSlaReason: reason, agentSlaCheckpoint: checkpointRef };
};

export default retryingGithubWorker(handler);
