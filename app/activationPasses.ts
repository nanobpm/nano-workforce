// nano-workforce — Job-activation, incident and capacity/usage sampling passes.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import { type DataLayer, type EngineClient, paginate } from "@nanobpm/urban";
import type { ScanOutcome } from "./activationCollector.ts";
import { AGENT_SLA_JOB_TYPES, agentJobAttempts, deliveryNodeActivationJobType, pruneAgentActivationLedger, recordAgentJobAttempt, recordAgentJobObservation } from "./agentActivationLedger.ts";
import { currentClaimRegistry } from "./agentic/claim-registry.ts";
import { currentPresenceRegistry } from "./agentic/families/presence.family.ts";
import { readLiveJobs } from "./agentSlaEscalation.ts";
import { type CapacityJob, deriveCapacityState, isAgentJobType, recordCapacitySamples, rollupCapacity } from "./capacity.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { AGENT_WORK_SLA_PROCESS_ID, CONVERGE_CELL_PROCESS_ID, DELIVERY_CONNECTOR_PROCESS_ID, DELIVERY_GRAPH_PROCESS_ID, isDeliveryHostDelegateJobType, WAIT_PROBE_PROCESS_ID } from "./deliveryGraphCompiler.ts";
import { DELIVERY_GRAPH_TERMINAL_STATUSES, deliveryGraphRuns, deliveryGraphRunsTracking, effectiveDeliveryRunStatus, type TrackedDeliveryGraphRun } from "./deliveryGraphRun.ts";
import { type EngineHeaderSource, type EngineRest, engineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { searchDescendantInstanceKeys } from "./escalationPasses.ts";
import { featureRunsTracking, projectFeatureLease } from "./feature.ts";
import { flushGithubCalls, recordRateLimitSamples, rollupGithubUsage } from "./githubUsage.ts";
import { markActivationJobsGone, pruneJobActivationEvents, recordJobActivationObservation, unseenActivationJobKeys } from "./jobActivationEvents.ts";
import type { JobSearchItem } from "./mergeStage.ts";
import { recordPipeline } from "./pipeline.ts";
import { ageWaitingJobs } from "./priorityPasses.ts";
import { prs, prsTracking, type TrackedPullRequest } from "./prSubmit.ts";
import { hasPendingTerminalFinalization, retryPendingTerminalFinalization } from "./prTermination.ts";
import { retireTerminalReviewWait } from "./reviewStage.ts";
import { anyRunCanHoldIncident, type IncidentRunKind, incidentsByRun, type LocatedIncident, locateActiveIncidents, runIncidents, searchToEnd } from "./runIncidents.ts";
import { queuedSection, serialSync } from "./serialTx.ts";
import { AGENT_JOB_TYPES_BY_STATUS, now } from "./serviceConfig.ts";


/** Runs after a COMPLETE sweep with every open agent job it saw (issue #891: the budget watchdog). */
export type AgentSweepHook = (jobs: readonly JobSearchItem[]) => Promise<void>;

/** One agent-activation ledger poll pass (issue #879). Unlike {@link pollJobActivationImpl} (which
 * tracks only the review-round for the pages grid), this records — for EVERY bounded agent job type —
 * whether a worker ever picked the job up, into the durable `agent_job_activations` ledger. When an
 * agent-task SLA boundary later cancels a job, the job's engine state is gone, so the escalation
 * recorder cannot ask the engine whether it was ever activated; this ledger, captured WHILE the job is
 * live, is what lets the escalation distinguish a NEVER-ACTIVATED (queue-starved) job from an
 * ACTIVATED-but-hung one.
 *
 * It reads the same activation signal as the review-round pass: the Camunda-8 `/v2/jobs/search` wire
 * API collapses Activated -> CREATED (no ACTIVATED enum), so a leased job is recognised by its
 * `worker`/`deadline` fields. One paged search across all bounded agent types per pass upserts the
 * ledger by (processInstanceKey, type), keyed to the current attempt by `jobKey`. Best-effort: a
 * transport failure leaves the ledger untouched and the next pass retries. */
export async function pollAgentActivations(
  data: DataLayer,
  engineRest: EngineRest,
  signal?: AbortSignal,
  onSweep?: AgentSweepHook,
): Promise<ScanOutcome> {
  const base = engineRest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
  return await pollAgentActivationsImpl(data, base, headers, signal, onSweep);
}

/** Testable core of {@link pollAgentActivations}: query the engine for every CREATED bounded-agent job
 * and upsert the activation ledger. Split out so tests can drive it with a stubbed `fetch`. */
export async function pollAgentActivationsImpl(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
  signal?: AbortSignal,
  onSweep?: AgentSweepHook,
): Promise<ScanOutcome> {
  // Page through EVERY matching open job: a single first-page read would, under fleet saturation, let
  // long-lived jobs occupy the page on every pass while later jobs time out with their activation never
  // recorded — exactly when the never-started/hung distinction matters most. Mirror the paging contract
  // the other engine sweeps use (`page: { from, limit }`, stop on a short page). (#881 review)
  const limit = 200;
  let from = 0;
  // Issue #1262: the open agent jobs this sweep sees also feed the capacity sampler (no extra call).
  const seen: CapacityJob[] = [];
  const liveJobKeys: string[] = [];
  const openJobs: JobSearchItem[] = [];
  let complete = false;
  let observationFailed = false;
  const db = typeof data.source === "function" ? data.source()?.db : undefined;
  for (let guard = 0; guard < 1000; guard++) {
    let items: JobSearchItem[] = [];
    try {
      if (signal?.aborted) return "incomplete";
      const res = await fetch(`${base}/jobs/search`, {
        method: "POST",
        ...(signal ? { signal } : {}),
        headers: await resolveEngineHeaders(headers),
        // ONE canonical sweep (no type filter): fixed-type agent jobs AND delivery-graph agent leaves
        // (arbitrary types) are classified per item below, so no job is fetched or recorded twice.
        // A queued and a leased job both project to CREATED (no ACTIVATED enum); the `worker` field
        // discriminates them at upsert time.
        body: JSON.stringify({
          filter: { state: "CREATED" },
          page: { from, limit },
        }),
      });
      if (!res.ok) return "incomplete"; // engine unhappy → keep the ledger as-is, retry next pass
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: JobSearchItem[] };
      items = body.items ?? [];
    } catch (err) {
      if (signal?.aborted) return "incomplete";
      console.error(`[poller] agent-activation search: ${err}`);
      return "incomplete";
    }
    for (const j of items) {
      const key = agentActivationLedgerKey(j);
      const pik = j.processInstanceKey ?? "";
      // Capacity (issue #1262) covers EVERY agent job, not only SLA-ledgered ones: a non-SLA agent
      // job (e.g. `senior:plan`) skips the SLA ledger but still records its attempt and is sampled.
      if (pik.length === 0 || (key == null && !isAgentJobType(j.type ?? ""))) continue;
      const worker = typeof j.worker === "string" && j.worker.length > 0 ? j.worker : null;
      const jobKey = typeof j.jobKey === "string" && j.jobKey.length > 0 ? j.jobKey : null;
      if (jobKey) {
        liveJobKeys.push(jobKey);
        openJobs.push(j);
      }
      try {
        const stamp = now(); // per-observation, never a pass-start stamp
        if (key != null) {
          await recordAgentJobObservation(data, { processInstanceKey: pik, jobType: key, worker, jobKey, now: stamp });
        } else if (jobKey) {
          await recordAgentJobAttempt(data, { processInstanceKey: pik, jobType: j.type ?? "", worker, jobKey, now: stamp });
        }
        // Issue #683: per-activation history (timeouts / reactivations), from the same read.
        if (db && jobKey) {
          // Advisory: a history write failure never marks the sweep incomplete. Serialised through the
          // process-wide queue so the autocommitted writes never join (and roll back with) another
          // handler's suspended `serialTx` transaction.
          try {
            const observation = {
              jobKey,
              processInstanceKey: pik,
              jobType: j.type ?? "",
              elementId: j.elementId ?? null,
              worker,
              deadline: typeof j.deadline === "string" && j.deadline.length > 0 ? j.deadline : null,
              now: stamp,
            };
            await serialSync(() => recordJobActivationObservation(db, observation));
          } catch (err) {
            console.error(`[poller] activation history ${jobKey}: ${err}`);
          }
        }
        const attempt = jobKey ? await agentJobAttempts(data).get(jobKey) : undefined;
        seen.push({ type: j.type ?? "", worker, firstSeenAt: attempt?.first_seen_at ?? null, agent: true });
      } catch (err) {
        console.error(`[poller] agent-activation upsert ${pik}:${key}: ${err}`);
        observationFailed = true; // this job is missing from `seen`: the sweep is no longer a full picture
      }
    }
    if (items.length < limit) {
      complete = true;
      break; // last page
    }
    from += items.length;
  }
  // Only a COMPLETE sweep is a true picture of the queue; a partial one would record a false drop.
  // An observation failure drops a fetched job from `seen`, which would also read as a false drop.
  // Issue #1717: a scan aborted by the collector's timeout is not fresh — it must never write a sample,
  // and the sample is stamped with the completion time, never an older pass-start time.
  if (!complete || observationFailed || signal?.aborted) return "incomplete";
  // Issue #683: a job gone from a complete sweep has ended — but offset paging can skip a live job that
  // shifted pages mid-sweep, so confirm each absence with a targeted read before closing its lease.
  // Issue #891: an absence that is NOT confirmed gone means `openJobs` may miss a live job, so the
  // watchdog (which withdraws the alerts of every job it does not see) gets no partial picture.
  let openJobsComplete = true;
  if (db) {
    try {
      const unseen = await serialSync(() => unseenActivationJobKeys(db, liveJobKeys));
      const gone: string[] = [];
      for (const jobKey of unseen) {
        if (signal?.aborted) break;
        const open = await engineJobOpen(base, headers, jobKey, signal);
        if (open === false) gone.push(jobKey);
        // Live after all: the hourly prune must not take it for an abandoned job (issue #1992).
        else if (open === true) liveJobKeys.push(jobKey);
      }
      if (gone.length !== unseen.length) openJobsComplete = false;
      if (gone.length > 0) await serialSync(() => markActivationJobsGone(db, gone, now()));
    } catch (err) {
      openJobsComplete = false;
      console.error(`[poller] activation history close: ${err}`);
    }
  }
  // A collector timeout can land during the confirmations above: an aborted scan never samples.
  if (signal?.aborted) return "incomplete";
  // Issue #1717: a failed required write (capacity or pipeline sample) is not a fresh sample — report
  // it so the collector does not advance `lastSuccessAt` over a sample that was never written.
  // Sampled BEFORE the watchdog, so its engine/GitHub I/O never delays or aborts the capacity sample.
  const sampled = sampleCapacity(data, seen, Date.now(), liveJobKeys);
  // Issue #2053: work that has waited too long moves up. Advisory: a failure is tried again next sweep.
  try {
    const raised = await ageWaitingJobs({ base, headers, signal }, openJobs, Date.now());
    if (raised > 0) console.log(`[poller] raised the priority of ${raised} waiting agent job(s)`);
  } catch (err) {
    console.error(`[poller] job aging: ${err}`);
  }
  if (openJobsComplete) {
    try {
      await onSweep?.(openJobs);
    } catch (err) {
      console.error(`[poller] agent budgets: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return sampled ? "complete" : "incomplete";
}

/** Whether the engine still holds `jobKey` open (CREATED). `undefined` when the read failed: an
 * unconfirmed absence never closes a lease. */
async function engineJobOpen(base: string, headers: EngineHeaderSource, jobKey: string, signal?: AbortSignal): Promise<boolean | undefined> {
  try {
    const res = await fetch(`${base}/jobs/search`, {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({ filter: { jobKey, state: "CREATED" }, page: { from: 0, limit: 1 } }),
    });
    if (!res.ok) return undefined;
    return jobOpenFromSearchBody(await res.json(), jobKey);
  } catch {
    return undefined;
  }
}

/** Parse a targeted `/jobs/search` body: `true` when it lists `jobKey`, `false` only for a valid EMPTY
 * `items` array, and `undefined` for any missing, malformed or nonmatching shape — an unknown response
 * is never a confirmed absence. */
export function jobOpenFromSearchBody(body: unknown, jobKey: string): boolean | undefined {
  if (body === null || typeof body !== "object" || !("items" in body)) return undefined;
  const items = body.items;
  if (!Array.isArray(items)) return undefined;
  if (items.length === 0) return false;
  return items.some((j) => j !== null && typeof j === "object" && "jobKey" in j && j.jobKey === jobKey) ? true : undefined;
}

let lastGithubUsageRollupHour = -1;

/** One poller tick of GitHub quota observability (issue #1345): store the `GET /rate_limit` body's pool
 * samples change-only, persist the buffered nwf call records, and fold complete hours into the hourly
 * rollup (at most once per hour, retried next pass on a deferral). Advisory and best-effort — a failure
 * is logged, never thrown into the poll loop. */
export function sampleGithubUsage(data: DataLayer, rateLimitBody: unknown, nowMs: number): void {
  const db = typeof data.source === "function" ? data.source()?.db : undefined;
  if (!db) return;
  try {
    if (rateLimitBody !== null && rateLimitBody !== undefined) recordRateLimitSamples(db, rateLimitBody, new Date(nowMs).toISOString());
    flushGithubCalls(db);
    const hour = Math.floor(nowMs / 3_600_000);
    if (hour !== lastGithubUsageRollupHour && !rollupGithubUsage(db, nowMs).deferred) lastGithubUsageRollupHour = hour;
  } catch (err) {
    console.error(`[poller] github usage sample: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let lastCapacityRollupHour = -1;

/** Issue #1262: write the change-only capacity sample for this pass and, once per hour, fold complete
 * hours into `capacity_hourly` and prune the raw samples and the activation ledger. Never throws.
 * Returns whether the REQUIRED writes (capacity + pipeline samples) succeeded; the hourly
 * rollup/prune stays best-effort and does not affect the result. */
export function sampleCapacity(
  data: DataLayer,
  jobs: readonly CapacityJob[],
  nowMs: number,
  liveJobKeys: readonly string[] = [],
): boolean {
  const db = typeof data.source === "function" ? data.source()?.db : undefined;
  if (!db) return false;
  let state: ReturnType<typeof deriveCapacityState>;
  try {
    const registry = currentPresenceRegistry();
    const claims = currentClaimRegistry();
    const workers = registry
      ? registry.snapshot(claims ? { jobKeysFor: (i) => claims.jobKeysFor(i) } : {}).workers.map((w) => ({
          instance: w.instance,
          host: w.host,
          live: w.live,
          busy: w.jobKeys.length > 0,
        }))
      : [];
    state = deriveCapacityState(jobs, workers, { now: nowMs, baseTypes: AGENT_SLA_JOB_TYPES });
    recordCapacitySamples(db, state, new Date(nowMs).toISOString());
  } catch (err) {
    console.error(`[poller] capacity sample: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  try {
    recordPipeline(db, state, nowMs);
  } catch (err) {
    console.error(`[poller] pipeline sample: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  try {
    const hour = Math.floor(nowMs / 3_600_000);
    // Advance the hour marker only after the rollup actually ran: a deferral (another transaction
    // open on the shared connection) or a throw retries on the next pass, not next hour.
    if (hour !== lastCapacityRollupHour && !rollupCapacity(db, nowMs).deferred) {
      pruneAgentActivationLedger(db, nowMs, liveJobKeys);
      try {
        pruneJobActivationEvents(db, nowMs, liveJobKeys);
      } catch (err) {
        console.error(`[poller] activation history prune: ${err}`);
      }
      lastCapacityRollupHour = hour;
    }
  } catch (err) {
    console.error(`[poller] capacity rollup: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** The activation-ledger key for one open job, or `null` when the job is not SLA-bounded. A
 * delivery-graph agent leaf (`<el>_task` in a `delivery-graph-<digest>` definition, issue #1016) is
 * keyed node-qualified via {@link deliveryNodeActivationJobType} — EXCLUSIVELY, even when its type is
 * also a fixed {@link AGENT_SLA_JOB_TYPES} type — so parallel same-type nodes stay distinct and no job
 * is recorded under two keys. Any other job is keyed by its type iff that type is a bounded agent type. */
export function agentActivationLedgerKey(j: JobSearchItem): string | null {
  const jobType = j.type ?? "";
  if (jobType.length === 0) return null;
  const el = j.elementId ?? "";
  const def = j.processDefinitionId ?? "";
  if (def.startsWith(`${DELIVERY_GRAPH_PROCESS_ID}-`) && el.endsWith("_task")) {
    // Issue #1262: only AGENT leaves — a `wait` node's `pr.readiness-probe` never "activates".
    // Classified by the compiler's node-kind delegate table, not job-type spelling: an agent node's
    // type need not be `<rank>:<task>`.
    return isDeliveryHostDelegateJobType(jobType) ? null : deliveryNodeActivationJobType(jobType, el);
  }
  return AGENT_SLA_JOB_TYPES.includes(jobType) ? jobType : null;
}

/** One job-activation poll pass. The `converging` status means the process is parked at a
 * convergence-agent service task (`review-round`'s `senior:pr-review`, or `adversarial-review`'s
 * `senior:adversarial-review` — issue #844) with a job outstanding — but it does not say whether an
 * external agent has *activated* (leased) that job yet. This pass reads that off the engine's
 * Camunda-8 `/v2/jobs/search`: an activated job carries a leasing `worker` + a lock `deadline`; a
 * merely-created (queued) one carries neither. (The wire `state` can't tell them apart — Camunda's
 * JobStateEnum has no ACTIVATED value, so the engine projects Activated -> CREATED; the
 * `worker`/`deadline` fields are the compatible activation signal.)
 *
 * It writes `active_worker` + `lease_until` onto the PR row so the pages surface can show
 * "agent working" vs "queued (awaiting an agent)", updating (and bumping `updated_at`) only on
 * an actual change so a steady state doesn't churn the grid. Best-effort: any transport failure
 * leaves the last-known values untouched and the next pass retries. */
export async function pollJobActivation(
  data: DataLayer,
  engineRest: EngineRest,
) {
  const base = engineRest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
  await pollJobActivationImpl(data, base, headers);
  await pollFeatureJobActivationImpl(data, base, headers);
}

/** Testable core of {@link pollJobActivation}: given the normalised `base` URL and prepared auth
 * `headers`, reconcile every `converging` PR row against the engine's open convergence-agent jobs.
 * Split out so tests can exercise the reconciliation with a stubbed `fetch` without re-deriving
 * transport wiring. */
export async function pollJobActivationImpl(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
) {
  const all = await prsTracking(data).all();
  for (const pr of all) {
    // Only a `converging` PR has a live convergence-agent job. Any other status with a stale worker
    // set (e.g. it just moved to `waiting_review`) gets cleared so the grid can't show a
    // phantom "agent working". ADR-0065: classify on the DERIVED status, not the base transient —
    // a PR whose instance was terminated out-of-band keeps its base `status` frozen at `converging`
    // but reads `abandoned` on `derived_status`, so a base read would leave `active_worker`/
    // `lease_until` set on a dead run (a phantom "agent working"). Writes stay on the base `prs`.
    const agentJobTypes = AGENT_JOB_TYPES_BY_STATUS[pr.derived_status ?? ""];
    if (!agentJobTypes) {
      if (pr.active_worker || pr.lease_until) {
        await prs(data).update(pr.pr_key, {
          active_worker: null,
          lease_until: null,
          updated_at: now(),
        });
      }
      continue;
    }
    // A `converging` PR without a `process_key` has no engine instance to query (creation
    // failed or is mid-transition), so clear any stale activation lease before skipping —
    // otherwise the grid could show a phantom "agent working".
    if (!pr.process_key) {
      if (pr.active_worker || pr.lease_until) {
        await prs(data).update(pr.pr_key, {
          active_worker: null,
          lease_until: null,
          updated_at: now(),
        });
      }
      continue;
    }

    let worker: string | null = null;
    let leaseUntil: string | null = null;
    try {
      const res = await fetch(`${base}/jobs/search`, {
        method: "POST",
        headers: await resolveEngineHeaders(headers),
        body: JSON.stringify({
          filter: {
            // ANY convergence-agent job type: the loop moves between `review-round`
            // (`senior:pr-review`) and `adversarial-review` (`senior:adversarial-review`) without
            // leaving `converging`, so filtering on only one would clear the lease mid-handoff and
            // report "queued" while the other agent is actively working (issue #845 review).
            type: { $in: [...agentJobTypes] },
            processInstanceKey: pr.process_key,
            state: "CREATED",
          },
          page: { limit: 20 },
        }),
      });
      if (!res.ok) continue; // engine unhappy → keep last-known, retry next pass
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: JobSearchItem[] };
      // An open job with a leasing worker means an agent has activated it. Prefer the one with
      // the latest deadline if several are open (there is normally at most one). Re-filter on the
      // job type defensively in case the wire `$in` filter is ignored, so a non-agent job (e.g. an
      // internal `pr.*` worker) can never masquerade as a leasing convergence agent.
      const activated = latestLeasedJob(body.items ?? [], agentJobTypes);
      if (activated) {
        worker = activated.worker ?? null;
        leaseUntil = activated.deadline ?? null;
      }
    } catch (err) {
      console.error(`[poller] job-activation ${pr.pr_key}: ${err}`);
      continue;
    }

    if (worker !== (pr.active_worker ?? null) || leaseUntil !== (pr.lease_until ?? null)) {
      await prs(data).update(pr.pr_key, {
        active_worker: worker,
        lease_until: leaseUntil,
        updated_at: now(),
      });
    }
  }
}

/** Lease precedence — the ONE rule both job-activation passes share (issue #1071 review): among open
 * jobs of an allowed type that carry a leasing `worker`, the one with the LATEST lock `deadline` wins,
 * compared as instants (`Date.parse`), not strings, so differing ISO precisions/offsets order
 * correctly. A leased job with an unparseable/absent deadline ranks below any dated one; ties keep the
 * first-seen job, so the result is independent of nothing but the engine's order on exact ties.
 * Unleased (queued) jobs and other types never win. */
export function latestLeasedJob(items: readonly JobSearchItem[], types: readonly string[]): JobSearchItem | undefined {
  let best: JobSearchItem | undefined;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const j of items) {
    if (typeof j.worker !== "string" || j.worker.length === 0 || !types.includes(j.type ?? "")) continue;
    const parsed = j.deadline ? Date.parse(j.deadline) : Number.NaN;
    const at = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    if (!best || at > bestAt) {
      best = j;
      bestAt = at;
    }
  }
  return best;
}

/** The implement-cell agent job type a feature run's lease is read from (issue #1071). */
const FEATURE_AGENT_JOB_TYPE = "senior:feature";

/** Job-activation pass for FEATURE runs (issue #1071): before a feature opens its PR there is no
 * tracked PR row, so the implementation agent's lease is invisible to the run lookup. For every
 * `running` feature this resolves the open `senior:feature` job across the feature instance and its
 * callActivity descendants (the `implement-cell` child) and projects the leasing `worker` + lock
 * `deadline` onto `feature_runs.active_worker`/`lease_until` — writing only on change. A non-running
 * run with a stale lease is cleared. Best-effort: a transport failure keeps the last-known values. */
export async function pollFeatureJobActivationImpl(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
) {
  for (const run of await featureRunsTracking(data).all()) {
    const clear = async () => {
      if (run.active_worker || run.lease_until) {
        await projectFeatureLease(data, run.feature_key, run.process_key ?? null, run.status, null, null);
      }
    };
    if (run.derived_status !== "running" || !run.process_key) {
      await clear();
      continue;
    }
    const walk = await searchDescendantInstanceKeys(base, headers, run.process_key);
    const instances = [run.process_key, ...walk.keys];
    const items: JobSearchItem[] = [];
    let failed = false;
    for (const key of instances) {
      try {
        const res = await fetch(`${base}/jobs/search`, {
          method: "POST",
          headers: await resolveEngineHeaders(headers),
          body: JSON.stringify({
            filter: { type: FEATURE_AGENT_JOB_TYPE, processInstanceKey: key, state: "CREATED" },
            page: { limit: 20 },
          }),
        });
        if (!res.ok) {
          failed = true;
          break;
        }
        // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
        const body = (await res.json()) as { items?: JobSearchItem[] };
        items.push(...(body.items ?? []));
      } catch (err) {
        console.error(`[poller] feature job-activation ${run.feature_key}: ${err}`);
        failed = true;
        break;
      }
    }
    // An incomplete view can't prove absence — keep last-known and retry next pass.
    if (failed) continue;
    const activated = latestLeasedJob(items, [FEATURE_AGENT_JOB_TYPE]);
    // A queued (unleased) job in a partial walk doesn't prove no lease exists in the unvisited
    // hierarchy — only a positively-found lease may overwrite last-known on an incomplete walk.
    if (!walk.complete && !activated) continue;
    const worker = activated?.worker ?? null;
    const leaseUntil = activated?.deadline ?? null;
    if (worker !== (run.active_worker ?? null) || leaseUntil !== (run.lease_until ?? null)) {
      await projectFeatureLease(data, run.feature_key, run.process_key, run.status, worker, leaseUntil);
    }
  }
}

/** The subset of a Camunda-8 `/v2/incidents/search` result item this app reads. `incidentKey` is
 * the unique incident id; `errorType` the machine fault class (e.g. `JOB_NO_RETRIES`);
 * `errorMessage` is the human-readable fault; `state` is the incident lifecycle (`ACTIVE` while it
 * parks the token, `RESOLVED` once cleared); `creationTime` orders concurrent incidents and is
 * surfaced as the incident's `since`. */
export interface IncidentSearchItem {
  incidentKey?: string;
  errorType?: string | null;
  errorMessage?: string | null;
  state?: string;
  creationTime?: string | null;
  /** The instance it sits on; a called process's incident carries the CHILD's key. */
  processInstanceKey?: string | number | null;
  /** The job the incident sits on (a `JOB_NO_RETRIES` incident parks until that job carries
   * retries again) — the handle the `retryIncident` action bumps. */
  jobKey?: string;
}

/** The four mirrored incident columns every incident-watched aggregate carries (PRs since #94/#931,
 * delivery-graph runs since #931). All-or-nothing: a row with no ACTIVE incident reads NULL on all
 * four. */
interface IncidentMirror {
  incident_key: string | null;
  incident_type: string | null;
  incident_message: string | null;
  incident_since: string | null;
}

/** Pick the ACTIVE incident to mirror for one instance: the OLDEST active one (the first thing that
 * broke — a stable choice if the instance somehow parks more than one). Re-filters on state
 * defensively in case the wire filter is ignored. An incident with no `creationTime` sorts *last*,
 * so a missing timestamp can never masquerade as the oldest. Returns null when none is active. */
export function oldestActiveIncident(items: IncidentSearchItem[] | undefined): IncidentSearchItem | null {
  return (
    (items ?? [])
      .filter((i) => (i.state ?? "ACTIVE") === "ACTIVE")
      .sort((a, b) => (a.creationTime ?? "\uffff").localeCompare(b.creationTime ?? "\uffff"))[0] ?? null
  );
}

/** Query the engine for the OLDEST ACTIVE incident on one process instance. Returns the incident,
 * `null` when the instance has no active incident, or `undefined` when the transport failed (the
 * caller keeps the last-known mirror and retries next pass — a failed query must never clear a real
 * incident nor invent one). */
export async function fetchActiveIncident(
  base: string,
  headers: EngineHeaderSource,
  processInstanceKey: string,
): Promise<IncidentSearchItem | null | undefined> {
  try {
    const res = await fetch(`${base}/incidents/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({
        filter: { processInstanceKey, state: "ACTIVE" },
        page: { limit: 20 },
      }),
    });
    if (!res.ok) return undefined; // engine unhappy → unknown, retry next pass
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: IncidentSearchItem[] };
    return oldestActiveIncident(body.items);
  } catch {
    return undefined;
  }
}

/** PR #1839 review: a delivery run's wait-node probe jobs run in CHILD `wait-probe` instances, so their
 * incidents carry the CHILD's `processInstanceKey` and a parent-only {@link fetchActiveIncident} misses
 * them. This is the ONE delivery-run incident reader (the poller mirror AND the retry door): the oldest
 * ACTIVE incident across the run instance and its ACTIVE wait-probe children. `undefined` when any read
 * failed (unknown — keep the last-known mirror), `null` when none is active. Issue #1814: an agent node's
 * work-SLA check runs in a CHILD `agent-work-sla` instance the same way, so its children are read too. */
/** Every called-element child process a delivery run spawns whose jobs can park an incident on the
 * CHILD instance. PR #1907 review: a `converge-cell` child (the enrollment/convergence connectors) is
 * one too — omitting it hid an exhausted enrollment from the poller and made the retry door 409. Add
 * any new delivery child process here, the ONE list the incident reader walks. */
export const DELIVERY_INCIDENT_CHILD_PROCESS_IDS: readonly string[] = [
  WAIT_PROBE_PROCESS_ID,
  AGENT_WORK_SLA_PROCESS_ID,
  CONVERGE_CELL_PROCESS_ID,
  DELIVERY_CONNECTOR_PROCESS_ID,
];

export async function fetchActiveDeliveryIncident(
  base: string,
  headers: EngineHeaderSource,
  processInstanceKey: string,
): Promise<IncidentSearchItem | null | undefined> {
  const own = await fetchActiveIncident(base, headers, processInstanceKey);
  if (own === undefined) return undefined;
  // Read EVERY active child: one missed would hide its incident and clear the mirror. Any failed page → unknown.
  const children: string[] = [];
  for (const processDefinitionId of DELIVERY_INCIDENT_CHILD_PROCESS_IDS) {
    const read = await searchToEnd(base, headers, "process-instances", { parentProcessInstanceKey: processInstanceKey, processDefinitionId, state: "ACTIVE" });
    if (!read.complete) return undefined;
    for (const item of read.items) {
      const key = item !== null && typeof item === "object" && "processInstanceKey" in item ? item.processInstanceKey : undefined;
      if (key != null && key !== "") children.push(String(key));
    }
  }
  const found: IncidentSearchItem[] = own === null ? [] : [own];
  for (const ck of children) {
    const inc = await fetchActiveIncident(base, headers, ck);
    if (inc === undefined) return undefined;
    if (inc !== null) found.push(inc);
  }
  return oldestActiveIncident(found);
}

/** Incident-surfacing poll pass (issue #94; enriched and extended to delivery-graph runs in issue
 * #931). A convergence, merge, or delivery-graph process instance can hit a *technical* incident —
 * an unhandled engine error that parks the token — and nothing on the record row reflected it: the
 * grid kept showing the last workflow status (`converging`, `merging`, `running`, …) while the run
 * was actually dead in the water (a PR sat "converging" all day on an incident; on the engine host two loops
 * sat dead for 1.3h/5h before anyone found them via a hand-run engine query).
 *
 * This pass reads the engine's Camunda-8 `/v2/incidents/search` for each tracked record that still
 * has a live instance (has a `process_key`, non-terminal derived status) and mirrors an ACTIVE
 * incident onto four orthogonal columns — `incident_key`, `incident_type`, `incident_message`,
 * `incident_since` — leaving `status` untouched. An incident is a cross-cutting liveness fault, not
 * a workflow stage, so it must not overload the status machine (`/status` derives the `incident`
 * overlay at READ time — see `activePrs`/`activeDeliveries`). Clearing is idempotent: when the
 * instance has no active incident (resolved, or never had one) the columns are nulled, so an
 * incident raised or resolved out-of-band converges to the truth on the next pass. Best-effort
 * transport: a failed query leaves the last-known values untouched and the next pass retries.
 * Updates (and bumps `updated_at`) only on an actual change so a steady state doesn't churn the
 * grid. */
export async function pollIncidents(
  data: DataLayer,
  engineRest: EngineRest,
  finish?: IncidentPrFinisher,
) {
  const base = engineRest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
  await pollIncidentsImpl(data, base, headers, finish);
}

/** Testable core of {@link pollIncidents}: given the normalised `base` URL and prepared auth
 * `headers`, reconcile every incident-watched record (PRs, delivery-graph, feature and epic runs) against the
 * engine's active incidents. Split out so tests can exercise the reconciliation with a stubbed
 * `fetch` without re-deriving transport wiring. */
export async function pollIncidentsImpl(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
  finish?: IncidentPrFinisher,
) {
  await reconcilePrIncidents(data, base, headers, finish);
  await reconcileDeliveryIncidents(data, base, headers);
  await reconcileRunIncidents(data, base, headers);
}

/** Orders this process's engine reads and the resolutions it saw confirmed. */
let incidentClock = 0;

/** When the engine confirmed an incident's resolution, by incident key. Grows only by one per operator retry. */
const incidentResolutions = new Map<string, number>();

/** Record that the engine confirmed `incidentKey` resolved. Call it before writing any mirror. */
export function noteIncidentResolved(incidentKey: string): void {
  incidentResolutions.set(incidentKey, ++incidentClock);
}

/** Take this BEFORE reading incidents off the engine, to tell later what was resolved since. */
const incidentReadStart = (): number => ++incidentClock;

/** Whether the incident was resolved after the read that reported it had started, so the read is out of
 * date about it. A read started later wins: if the engine still reports the incident, it is active. */
const resolvedSince = (readStart: number, incident: IncidentSearchItem): boolean => (incidentResolutions.get(String(incident.incidentKey)) ?? 0) > readStart;

/** What the engine-wide sweeps of this process found, by incident key, with the start of the newest sweep
 * that reported each. Holds nothing older than the newest complete sweep. */
const sweptIncidents = new Map<string, LocatedIncident & { seenAt: number }>();
let newestCompleteSweep = 0;

/** Sweep the engine's active incidents and merge them into {@link sweptIncidents}. The poll and the retry
 * door overlap, and sweeps can finish in any order: the merge keeps the newest answer, so a mirror write
 * that comes late still shows it. Returns this sweep's own result. */
export async function sweepIncidents(base: string, headers: EngineHeaderSource): Promise<{ located: LocatedIncident[]; complete: boolean }> {
  const readStart = incidentReadStart();
  const sweep = await locateActiveIncidents(base, headers);
  for (const { incident, lineage } of sweep.located) {
    const key = String(incident.incidentKey);
    const known = sweptIncidents.get(key);
    if (known && known.seenAt > readStart) continue;
    // Callers never change, but an incomplete sweep can have found fewer of them.
    sweptIncidents.set(key, { incident, lineage: known && known.lineage.length > lineage.length ? known.lineage : lineage, seenAt: readStart });
  }
  if (sweep.complete) newestCompleteSweep = Math.max(newestCompleteSweep, readStart);
  for (const [key, { seenAt }] of sweptIncidents) if (seenAt < newestCompleteSweep) sweptIncidents.delete(key);
  return sweep;
}

/** The active incidents of every feature and epic run, by the newest sweeps and without those resolved since. */
const currentRunIncidents = (data: DataLayer) => incidentsByRun(data, [...sweptIncidents.values()].filter((i) => !resolvedSince(i.seenAt, i.incident)));

/** The feature/epic half of {@link pollIncidentsImpl} (issue #2085): mirror the oldest ACTIVE incident
 * of each run, on its own instance or any process it called, into `run_incidents`. An incomplete sweep
 * adds newly found incidents but never changes or clears a last-known one. The database half holds the
 * write queue, so no write joins (and is lost with) another handler's open transaction. */
async function reconcileRunIncidents(data: DataLayer, base: string, headers: EngineHeaderSource) {
  const sweep = (await queuedSection(() => anyRunCanHoldIncident(data))) ? await sweepIncidents(base, headers) : null;
  await queuedSection(async () => {
    // Nothing was asked of the engine: that says no incident is left only while there is still no such run.
    if (sweep === null && (await anyRunCanHoldIncident(data))) return;
    const complete = sweep?.complete ?? true;
    const found: Awaited<ReturnType<typeof incidentsByRun>> = sweep ? await currentRunIncidents(data) : new Map();
    const mirrored = new Set((await runIncidents(data).all()).map((r) => r.process_key));
    for (const [processKey, run] of found) {
      if (complete || !mirrored.has(processKey)) await writeRunIncident(data, processKey, run);
    }
    if (!complete) return;
    for (const processKey of mirrored) if (!found.has(processKey)) await writeRunIncident(data, processKey, undefined);
  });
}

/** After a complete {@link sweepIncidents}: make a run's `run_incidents` row show the oldest of the run's
 * active incidents, or remove it when none is left. */
export function mirrorRunIncident(data: DataLayer, processKey: string): Promise<void> {
  return queuedSection(async () => writeRunIncident(data, processKey, (await currentRunIncidents(data)).get(processKey)));
}

/** The one writer the poll and the retry door share; the caller holds the write queue. */
async function writeRunIncident(data: DataLayer, processKey: string, run: { kind: IncidentRunKind; incidents: IncidentSearchItem[] } | undefined): Promise<void> {
  const table = runIncidents(data);
  const active = oldestActiveIncident(run?.incidents);
  if (!run || !active?.incidentKey) {
    await table.delete(processKey);
    return;
  }
  const row = await table.get(processKey);
  if (row) {
    await writeIncidentMirror(row, active, ({ incident_key, ...patch }) => table.update(processKey, { ...patch, incident_key: incident_key ?? row.incident_key }));
    return;
  }
  await table.insert({
    process_key: processKey,
    kind: run.kind,
    incident_key: active.incidentKey,
    incident_type: active.errorType ?? null,
    incident_message: active.errorMessage ?? null,
    incident_since: active.creationTime ?? null,
    updated_at: now(),
  });
}

/** The PR half of {@link pollIncidentsImpl}: mirror the oldest ACTIVE incident of each live PR
 * instance onto the PR row's four incident columns. */
async function reconcilePrIncidents(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
  finish?: IncidentPrFinisher,
) {
  const mirrored: IncidentMirrored<TrackedPullRequest> = {
    current: (pr) => prsTracking(data).get(pr.pr_key),
    live: (pr) => !!pr.process_key && !TERMINAL_STATUSES.includes(pr.derived_status),
    update: (pr, patch) => prs(data).update(pr.pr_key, patch),
  };
  const all = await queuedSection(() => prsTracking(data).all());
  const settledKeys = new Set(all.filter((pr) => pr.process_key && TERMINAL_STATUSES.includes(pr.derived_status)).map((pr) => String(pr.process_key)));
  const strandedAgentJobs = finish ? await instancesWithFailedAgentJobs(finish.engine, settledKeys) : new Set<string>();
  for (const pr of all) {
    // No live instance to inspect (never created, mid-transition, or terminal — the run has
    // finished or was given up, so its instance is gone) → make sure no stale incident lingers on
    // the row, then move on. ADR-0065: classify on the DERIVED terminal edge, not the base transient
    // — a PR terminated out-of-band keeps its base `status` frozen at `converging` but reads
    // `abandoned` on `derived_status`, so a base read would keep reconciling incidents against a dead
    // instance. Reuses the canonical `TERMINAL_STATUSES` so incident logic can't drift from the rest
    // of the status machine. Writes stay on the base `prs`.
    if (!pr.process_key || !mirrored.live(pr)) {
      if (finish && hasPendingTerminalFinalization(pr)) {
        await retryPendingTerminalFinalization(data, finish.engine, pr, finish.token).catch((err) => {
          console.error(`[poller] incidents ${pr.pr_key}: finish pending retirement failed: ${err}`);
        });
      }
      // Issue #2089: a terminal ROW does not prove its instance is gone (the wave gate's `abandonClosedPr`
      // settles the row only). An agent job that failed into an incident there is retired like any other.
      if (finish && pr.process_key && strandedAgentJobs.has(String(pr.process_key))) {
        await retireTerminalReviewWait(data, finish.engine, pr, finish.token, "incident").catch((err) => {
          console.error(`[poller] incidents ${pr.pr_key}: retire settled PR with a live instance failed: ${err}`);
        });
      }
      await reconcileIncidentMirror(mirrored, pr, undefined);
      continue;
    }

    let active: IncidentSearchItem | null | undefined;
    const readStart = incidentReadStart();
    try {
      active = await fetchActiveIncident(base, headers, pr.process_key);
    } catch (err) {
      console.error(`[poller] incidents ${pr.pr_key}: ${err}`);
      continue;
    }
    if (active === undefined) continue; // transport unhappy → keep last-known, retry next pass

    // Issue #1023: an incident on a loop whose PR is already merged/closed is not a fault to surface
    // but a FINISHED PR — typically an agent job that could not provision because the merged PR's
    // head branch was deleted. End the loop as merged/closed instead of leaving a dead-end incident.
    // Reuses the ONE terminal-PR retirement (cancel via terminatePrLoop, then merged/abandoned row).
    if (active && finish) {
      const retired = await retireTerminalReviewWait(data, finish.engine, pr, finish.token, "incident").catch((err) => {
        console.error(`[poller] incidents ${pr.pr_key}: retire finished PR failed: ${err}`);
        return null;
      });
      if (retired === true) {
        await reconcileIncidentMirror(mirrored, pr, undefined);
        continue;
      }
    }

    await reconcileIncidentMirror(mirrored, pr, active, readStart);
  }
}

/** Which of `instances` are parked on an ACTIVE incident of an agent job. One engine-wide incident read, so
 * the many settled PR rows cost no query each. An unreadable engine finds none: the next pass retries. */
async function instancesWithFailedAgentJobs(engine: EngineClient, instances: ReadonlySet<string>): Promise<Set<string>> {
  const found = new Set<string>();
  if (instances.size === 0) return found;
  try {
    for await (const inc of paginate((page) => engine.searchIncidentsPage({ filter: { state: "ACTIVE" }, page }))) {
      if (!inc.jobKey || !instances.has(inc.processInstanceKey) || found.has(inc.processInstanceKey)) continue;
      const jobs = await engine.searchJobs({ jobKey: inc.jobKey });
      if (jobs.some((j) => isAgentJobType(j.type))) found.add(inc.processInstanceKey);
    }
  } catch (err) {
    console.error(`[poller] incidents: read failed agent jobs: ${err}`);
  }
  return found;
}

/** The instances with an agent job waiting for a worker and none leased; empty when the queue is unreadable. */
async function instancesWithOnlyQueuedAgentJobs(engine: EngineClient): Promise<Set<string>> {
  const queued = new Set<string>();
  const leased = new Set<string>();
  for (const j of (await readLiveJobs(engine)) ?? []) {
    if (j.processInstanceKey && isAgentJobType(j.type ?? "")) (j.worker ? leased : queued).add(String(j.processInstanceKey));
  }
  for (const key of leased) queued.delete(key);
  return queued;
}

/** Ends every PR loop whose agent job is still QUEUED although its PR has merged or closed (issue #2089).
 * GitHub deletes the head branch on merge, so a worker leasing such a job (fix-ci, rebase, pr-review, …)
 * cannot provision and fails it into an incident. Cancelling the instance takes the job off the queue.
 * Uses the ONE terminal-PR retirement. A LEASED job is left alone: its agent may be finishing, and
 * {@link pollIncidents} retires the loop if it could not provision. The queue is read again just before the
 * cancel, because a worker can lease the job during the PR reads. An unreadable queue or PR ends nothing.
 * A terminal ROW is not skipped: another pass may have settled it without cancelling its instance (the wave
 * gate's `abandonClosedPr`), and the queued job proves the instance is live. */
export async function pollQueuedJobsOfFinishedPrs(
  data: DataLayer,
  engine: EngineClient,
  token: string,
): Promise<void> {
  const queued = await instancesWithOnlyQueuedAgentJobs(engine);
  if (queued.size === 0) return;
  for (const pr of await prsTracking(data).all()) {
    const key = String(pr.process_key ?? "");
    if (!queued.has(key)) continue;
    try {
      await retireTerminalReviewWait(data, engine, pr, token, "queued-job", undefined, async () => (await instancesWithOnlyQueuedAgentJobs(engine)).has(key));
    } catch (err) {
      console.error(`[poller] ${pr.pr_key}: retire finished PR with a queued agent job failed: ${err}`);
    }
  }
}

/** What {@link pollIncidentsImpl} needs to retire an incidented loop whose PR is finished (#1023):
 * the engine and GitHub token the canonical {@link retireTerminalReviewWait} retirement uses. */
export interface IncidentPrFinisher {
  engine: EngineClient;
  token: string;
}

/** The delivery-graph half of {@link pollIncidentsImpl} (issue #931): a delivery RUN's instance
 * parks on an incident exactly as a convergence loop does, and was just as invisible — `/status`
 * kept reporting `running`. Mirror onto the run row's four incident columns. */
async function reconcileDeliveryIncidents(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
) {
  const terminal: readonly string[] = DELIVERY_GRAPH_TERMINAL_STATUSES;
  const mirrored: IncidentMirrored<TrackedDeliveryGraphRun> = {
    current: (run) => deliveryGraphRunsTracking(data).get(run.run_key),
    live: (run) => !!run.process_key && !terminal.includes(effectiveDeliveryRunStatus(run)),
    update: (run, patch) => deliveryGraphRuns(data).update(run.run_key, patch),
  };
  const all = await queuedSection(() => deliveryGraphRunsTracking(data).all());
  for (const run of all) {
    if (!run.process_key || !mirrored.live(run)) {
      await reconcileIncidentMirror(mirrored, run, undefined);
      continue;
    }

    let active: IncidentSearchItem | null | undefined;
    const readStart = incidentReadStart();
    try {
      active = await fetchActiveDeliveryIncident(base, headers, run.process_key);
    } catch (err) {
      console.error(`[poller] incidents ${run.run_key}: ${err}`);
      continue;
    }
    if (active === undefined) continue;

    await reconcileIncidentMirror(mirrored, run, active, readStart);
  }
}

/** An aggregate that carries the four incident columns on its own row. */
interface IncidentMirrored<R> {
  /** The row as it is now. */
  current: (row: R) => Promise<R | undefined>;
  /** Whether the row has an instance that can hold an incident. */
  live: (row: R) => boolean;
  update: (row: R, patch: IncidentMirror & { updated_at: string }) => Promise<unknown>;
}

/** Bring one row's incident mirror up to date with `reported`, what the engine reported for the instance on
 * `seen` (`undefined`: it was not asked, or its answer no longer applies). `seen` can be stale by the time
 * the engine has answered, so everything is decided again on the row as committed, holding the write queue:
 * a row whose run has ended is cleared, a live one is only written from its own instance's report, and not
 * with an incident resolved since `readStart`. */
async function reconcileIncidentMirror<R extends IncidentMirror & { process_key?: string | null }>(
  mirrored: IncidentMirrored<R>,
  seen: R,
  reported: IncidentSearchItem | null | undefined,
  readStart = incidentReadStart(),
) {
  // Only a row that shows nothing and has nothing to show is settled by `seen`: one that already shows the
  // reported incident can have ended meanwhile.
  if (!reported && !incidentMirrorPatch(seen, null)) return;
  await queuedSection(async () => {
    const active = reported && resolvedSince(readStart, reported) ? undefined : reported;
    const row = await mirrored.current(seen);
    if (!row) return;
    const live = mirrored.live(row);
    if (live && (active === undefined || String(row.process_key) !== String(seen.process_key))) return;
    await writeIncidentMirror(row, live ? (active ?? null) : null, (patch) => mirrored.update(row, patch));
  });
}

/** The incident columns that make `row` show `active` (null: no incident), or null when it already does. */
function incidentMirrorPatch(row: IncidentMirror, active: IncidentSearchItem | null): IncidentMirror | null {
  const next: IncidentMirror = {
    incident_key: active?.incidentKey ?? null,
    incident_type: active?.errorType ?? null,
    incident_message: active?.errorMessage ?? null,
    incident_since: active?.creationTime ?? null,
  };
  const same =
    next.incident_key === (row.incident_key ?? null) &&
    next.incident_type === (row.incident_type ?? null) &&
    next.incident_message === (row.incident_message ?? null) &&
    next.incident_since === (row.incident_since ?? null);
  return same ? null : next;
}

/** Make the row show `active`, updating (and bumping `updated_at`) only on an actual change so a steady
 * state doesn't churn the grid. The caller holds the write queue and read `row` while holding it. */
async function writeIncidentMirror(
  row: IncidentMirror,
  active: IncidentSearchItem | null,
  update: (patch: IncidentMirror & { updated_at: string }) => Promise<unknown>,
) {
  const next = incidentMirrorPatch(row, active);
  if (next) await update({ ...next, updated_at: now() });
}

/** The `wave-merged` message name (`resources/processes/plan-fanout.bpmn`): the `wait-wave-merged`
 * catch event opens a subscription for it (correlated on `=planKey`) once the token arrives, and
 * the poller publishes it to release the next wave. Single source of truth for the string shared by
 * the publish and the subscription probe. */
export const WAVE_MERGED_MESSAGE = "wave-merged";

/** The subset of a Camunda-8 `/v2/message-subscriptions/search` result item this app reads to tell
 * whether the plan-fanout instance is *currently parked* at `wait-wave-merged`. `messageName` is the
 * awaited message; `correlationKey` is the plan key the catch event binds; `messageSubscriptionState`
 * is `CREATED` while the subscription is open (waiting) and `CORRELATED`/`DELETED` once consumed. */
export interface MessageSubscriptionSearchItem {
  processInstanceKey?: string | number | null;
  messageName?: string;
  correlationKey?: string | null;
  messageSubscriptionState?: string;
}
