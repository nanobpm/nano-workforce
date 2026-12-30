// nano-workforce — PR submission: ensurePr / submitPr / startMerge and Depends-on parsing.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { ABANDONED_STATUS, abandonUrl, mintAbandonToken, renderAbandonBrief } from "./abandon.ts";
import { resetAdjudications, restoreAdjudications } from "./adjudications.ts";
import { AGENT_SLA_TIMEOUT, type ResolvedAgentSla } from "./agentSla.ts";
import { adoptsAutoResolveEscalations, inheritExplicitAutoResolveEscalations, promotesAutoResolveEscalationsSource, readAutoResolveEscalationsSource, recordAutoResolveEscalationsSource, resolveAutoResolveEscalations } from "./autoResolveEscalations.ts";
import { retireAssessmentWait } from "./closerLook.ts";
import { type ConflictStrategy, type ConflictStrategyDeps, renderConflictStrategyBrief, resolveConflictStrategy } from "./conflictStrategy.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { deriveEffectiveSettings } from "./effectiveSettings.ts";
import { classifyCreateFailure, describeCreateFailure, ENGINE_BACKPRESSURE_BACKOFF_MS, EngineBackpressureError, newCreateTag } from "./engineCreate.ts";
import { mergeAgentCloneRepo } from "./forkPr.ts";
import { coalesceTitle, fetchBaseRequiresLinearHistory, fetchPrHead, fetchPrMeta } from "./github.ts";
import { DEFAULT_ESCALATION_GROUP, EnrollmentUnauthorizedError, type EscalationOwnership, enrollmentRepoRefusal, ownerlessOwnership, rebindSubmitter, recordedOwnership, recordSubmitter } from "./identity.ts";
import { derivedTrackingTable, trackingTargetFor } from "./instanceTracking.ts";
import { landedRevision, retractFalseMerge } from "./mergedTruth.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import { lookupMissingPr } from "./missingPr.ts";
import { clearPrRelease, shouldClearReleaseOnSubmit } from "./orphanPrSweep.ts";
import { detectOverlapsOnSubmit, enrollingByRepo, laneSerialisedPairs, NeedDependencyLocks, withOverlapLock, withPrSubmitLock, withRewriteLocks } from "./overlapOrdering.ts";
import { DEFAULT_PRIORITY, getRunPriority, inheritedPriority, NORMAL_PRIORITY, type RunPriority, recordRunPriority, withRunStart } from "./priority.ts";
import { enqueueOverlapBodyRefresh, overlapEdgesClosingCycle, refreshOverlapBodies, reverseRetiredOverlapEdges } from "./prOverlap.ts";
import { type ParsedPr, parsePr } from "./prParse.ts";
import { adoptionSnapshotOf, hydrateLegacyMergePolicy, persistedMaxRounds, readLegacyMaxRounds, readMergePolicyVars, worldRestoreSha } from "./prProjection.ts";
import { healPrTitle } from "./prTitleHeal.ts";
import { ENGINE_TERMINAL_STATES, ORPHANED_STATUS } from "./reconcile.ts";
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import { admitRepoLock, assertRepoLocksHeldIn, RepoLockSetWidenedError, rebindRepoLocksIn, restoreLockRowsIn, snapshotLockRowsIn, wakeLockWaiter, withLockFence, withRepoLocksOf } from "./repoLockStore.ts";
import { isMissing, MissingRequiredVariableError } from "./requiredVariables.ts";
import { clampRounds } from "./rounds.ts";
import { getRunAgentSla, recordRunAgentSla } from "./runAgentSla.ts";
import { serialTx } from "./serialTx.ts";
import { ADVERSARIAL_ROUNDS, AUTO_MERGE, CHECKS_PENDING_TIMEOUT, DEPS_WAIT_TIMEOUT, MAX_ACK_RETRIES, MAX_ADVERSARIAL_PASSES, MAX_CI_FIX_ROUNDS, MAX_MERGE_RETRIES, MAX_MERGE_STALL_ROUNDS, MAX_REBASE_ROUNDS, MAX_REVIEW_REQUESTS, MAX_ROUNDS, type MaxRoundsArg, MERGE_LANDED_WAIT_TIMEOUT, MERGE_PROCESS_ID, MERGEABLE_REPOLL_INTERVAL, MERGEABLE_WAIT_TIMEOUT, now, PERSISTED_MAX_ROUNDS, PROCESS_ID, REVIEW_REQUEST_WAIT, REVIEW_WAIT_TIMEOUT, SUBMIT_META_TIMEOUT_MS } from "./serviceConfig.ts";
import { recordStep, timeStep, withSubmitTimer } from "./submitTimings.ts";


export interface PullRequest {
  pr_key: string;
  repo: string;
  number: number;
  url: string;
  title: string | null;
  status: string;
  current_round: number;
  process_key: string | null;
  waiting_since: string | null;
  last_review_id: number | null;
  outcome: string | null;
  created_at: string;
  updated_at: string;
  converged_at: string | null;
  merged_at: string | null;
  // Job-activation visibility (005_job_activation.sql), written by the poller's
  // `pollJobActivation` pass. `active_worker` is the leasing worker's name while an
  // agent is actively working the `senior:pr-review` round; NULL means the job is
  // queued (created, not yet activated) or the process isn't at review-round.
  active_worker: string | null;
  lease_until: string | null;
  // Review-wait liveness (008_review_nudge.sql): ISO ts the poller last re-requested a Copilot
  // review for this PR, so the nudge is throttled to one attempt per REVIEW_NUDGE_MS window.
  // NULL means never nudged.
  last_nudge_at: string | null;
  // No-progress head baseline (033_pr_round_head.sql, issue #786): the PR head SHA observed at the
  // last recorded round, written by pr.progress-check to detect an addressed round that pushed no
  // commit. Scoped to the current convergence run — cleared on re-open so a resubmission starts from
  // a clean slate. NULL before the first round is recorded.
  last_round_head: string | null;
  // At-least-once idempotency for pr.progress-check (103_pr_progress_idempotency.sql): the engine
  // job key that produced the last committed progress decision, and that decision's serialized
  // `PrProgressCheckOut`. On a lost-ack redelivery the guard recognizes its own job key and replays
  // the recorded outcome instead of recomputing against the already-advanced `last_round_head`.
  last_progress_job_key: string | null;
  last_progress_result: string | null;
  // Attempt watermark for pr.progress-check husk correlation (103; Copilot PR #789): the greatest
  // `review-round` AgentInstance key an earlier progress-check already accounted for. Lets the next
  // round tell a freshly-registered attempt from a historical one, so a current attempt that husks
  // BEFORE registering its AgentInstance is classified as a husk instead of masked by a prior round's
  // terminal instance. Cleared on re-open with the rest of the per-run state. NULL before any read.
  last_progress_agent_watermark: string | null;
  // Run-scoped churn-reset watermark (117_pull_requests_churn_escalated_round.sql, issue #870): the
  // round number at which the non-converging same-surface churn guard last escalated for a human
  // scope decision on THIS run. `detectChurn` (app/roundChurn.ts) drops rounds at or before it, so a
  // human's answer restarts the churn clock (the escalation writes no `blocked` round and the resume
  // re-enters the same numeric round). Cleared on re-open with the rest of the per-run state; NULL
  // before any churn escalation.
  churn_escalated_round: number | null;
  // Merge-protocol liveness (012_merge_protocol_attempt.sql): head commit last nudged by the
  // frugal-CI fresh-head-run remedy. A rebase changes the head and therefore permits a new nudge.
  fresh_head_run_head: string | null;
  // Cooperative abandon check (015_pr_abandon_token.sql, issue #76): the per-PR capability token a
  // running agent curls (GET /app/api/hooks/abandon?token=…) to learn whether this run was cancelled before
  // it performs a side effect. Minted at submit, reused across the convergence + merge instances.
  abandon_token: string | null;
  // Technical-incident surfacing (017_pr_incident.sql, issue #94; enriched 126, issue #931), written
  // by the poller's `pollIncidents` pass. `incident_key` is the engine incidentKey of the ACTIVE
  // incident parking this PR's instance, `incident_type` its errorType, `incident_message` its
  // errorMessage and `incident_since` its creationTime; all NULL when the instance has no active
  // incident. Orthogonal to `status` — an incident is a cross-cutting liveness fault, not a
  // workflow stage. `/status` derives the `incident` overlay from these columns (see `activePrs`).
  incident_key: string | null;
  incident_type: string | null;
  incident_message: string | null;
  incident_since: string | null;
  // Lineage projection (037_lineage.sql, issue #245): the stable ORIGIN identity (the issue =
  // feature_key / plan_key) threaded onto this PR by `submitPr`, and passed as a `createInstance`
  // variable onto the convergence + merge instances so every descendant carries the root. For a
  // human-opened / webhook PR with no originating request, `submitPr` self-roots it to its own
  // `pr_key` so the Lineage UI join resolves; a legacy NULL is tolerated the same way by the
  // lineage read projection (`pollLineage`), which self-roots on `pr_key`.
  root_request_key: string | null;
  // Opt-in escalation steward (120_escalation_auto_resolutions.sql, issue #889): 1 ⇒ this PR's open
  // escalations are eligible for the steward to auto-resolve (recorded reviewably). Default 0.
  auto_resolve_escalations: number;
  // Loop-termination provenance (130_pull_requests_termination_reason.sql, issue #943): the reason the
  // app last cancelled this PR's convergence/merge loop, stamped by {@link terminatePrLoop}. NULL when
  // the app never cancelled the current run.
  termination_reason: string | null;
  // The engine instance `termination_reason` describes (issue #943, PR #944 review): provenance is
  // bound to the CANCELLED instance, so a predecessor's reason can never explain away the orphaning of
  // a successor that later owns the row. Honoured only while it equals `process_key`.
  termination_process_key: string | null;
  // A handed-off predecessor merge loop whose retirement (engine cancel) has not yet succeeded (PR #944
  // review). Durable so {@link retryPendingRetirements} re-attempts it on every poll pass instead of
  // dropping the key after a bounded in-memory retry. NULL when nothing is pending.
  retire_pending_key?: string | null;
  // A merge-loop instance `commitMergeStart` is creating (sentinel `creating`) or created without a
  // confirmed publish/rollback (270_pull_requests_rollback_pending_key.sql, PR #1613 review). It never
  // owned the row, so {@link retryPendingRollbacks} cancels it whatever the owner is. NULL when idle.
  rollback_pending_key?: string | null;
  // Operator Dismiss stamp (app/acknowledge.ts). Run-scoped: cleared on reopen so a dismissal of a
  // PRIOR run never hides an orphaning of the current one.
  acknowledged_at?: string | null;
  // Durable merge-policy projection (132_pull_requests_merge_policy.sql, issue #947): the run's
  // merge intent (`merge_requested` 0|1) and its decided merge-approval state
  // (`merge_human_approval` NULL = outstanding/undecided, 0|1 once decided), stamped by the writers
  // that already know them — `submitPr` (submit/reopen, and the gated-adopt `setVariables` branch),
  // `completeUserTaskAttributed` (a `merge-approval` approve clears it to 0, app/agentCompletion.ts),
  // and `startMerge` — so `/status` serves the policy from the app's own DB with ZERO engine reads.
  // `merge_requested` NULL marks a row written before this projection existed; only those legacy
  // rows fall back to the #937 batched engine read. Run-scoped: reset by the atomic reopen.
  merge_requested?: number | null;
  merge_human_approval?: number | null;
  // The human-approval SETTING the run was submitted with (148, issue #1054) — unlike
  // `merge_human_approval` it is never cleared by an approve or `startMerge`. NULL = pre-152 row.
  human_approval_submitted?: number | null;
  // The run's round budget (154, issue #1088): stamped by `submitPr` at submit/reopen and passed back
  // on a merge->convergence handoff / feature re-enroll so a custom budget survives. NULL = default.
  max_rounds?: number | null;
  // Operator-steering projection (134_pull_requests_custom_instructions.sql, issue #956): 1 ⇒ this
  // run's converge agents carry `customInstructions` (stamped by `submitPr` at submit/reopen, run-
  // scoped like the merge policy), so `/status` shows the loop is steered with no engine read. NULL
  // marks a row written before the projection existed; it reads as false.
  custom_instructions?: number | null;
  // The steering TEXT itself (136_pull_requests_custom_instructions_text.sql, issue #956 review):
  // the boolean above can't re-seed a loop, so the trimmed instructions are durable on the row and
  // every re-enrollment path (merge→reconvergence `pr.reconverge`, `handoffWaitingMergeToConvergence`,
  // the poller's feature-delivery re-enroll) re-supplies them, and `startMerge` re-seeds the merge
  // instance. Run-scoped with the flag; NULL when the run carries no steering.
  custom_instructions_text?: string | null;
}

export interface PrDependency {
  pr_key: string;
  depends_on_key: string;
  created_at: string;
  /** Provenance (migration 159): `overlap` = derived automatically by overlap detection (#1134);
   * NULL = declared explicitly (`Depends-on:`, `dependsOn`, adoption, a recorded dependency). An
   * explicit declaration always wins: it clears an `overlap` source. */
  source?: string | null;
}

interface Escalation {
  id: number;
  pr_key: string;
  round_no: number;
  kind: string;
  question: string;
  answer: string | null;
  status: string;
  asked_at: string;
  answered_at: string | null;
}

export const prs = (data: DataLayer) => data.table<PullRequest>("pull_requests", "pr_key");
/** A PR row as seen through its derived tracking VIEW (`pull_requests__tracking`): the base columns
 * plus urban's ADR-0065 `derived_status`, which folds the reconciler's terminal edge
 * (out-of-band terminate → `abandoned`) over the worker-owned transient. */
export type TrackedPullRequest = PullRequest & { derived_status: string };
/** Read-only accessor over the PR derived tracking VIEW. Use this — and read `derived_status`, not
 * `status` — for any terminal-edge classification (delivery/promotion/feature reconciliation), so an
 * out-of-band-terminated PR (whose base row is still `converging`) is correctly seen as `abandoned`.
 * Worker-written terminals (`merged`/`converged`) pass through unchanged. Writes stay on `prs`. */
export const PR_TRACKING_VIEW = trackingTargetFor("pull_requests").view;
export const prsTracking = (data: DataLayer) =>
  derivedTrackingTable<TrackedPullRequest>(data, "pull_requests", "pr_key");
export const escs = (data: DataLayer) => data.table<Escalation>("escalations", "id");
export const deps = (data: DataLayer) => data.table<PrDependency>("pr_dependencies", "pr_key");

/** Canonical GitHub PR URL for a repo + number. Matches the `url` `parsePr` derives, so a
 * reconstructed row is indistinguishable from one registered at submit time. */
export function canonicalPrUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`;
}

/**
 * Guarantee the `pull_requests` parent row exists before a FK-child row (`rounds`, `escalations`,
 * `merges`) is written. Idempotent and race-safe.
 *
 * The durable engine and the app's `app.db` are two INDEPENDENT stores. If they ever desync — the
 * DB is rebuilt, restored from a stale copy, or simply lags a live process instance while running
 * from a local checkout — a persist/finalize/merge job would otherwise insert a child row whose
 * FK parent is absent and die with an opaque `FOREIGN KEY constraint failed` incident that a human
 * has to hand-resolve (observed on convergence-loop instance 94). The PR's `repo`/`prNumber` are
 * normally carried as process variables; where they may be absent (older in-flight instances) the
 * call sites derive them from the canonical `owner/repo#N` prKey, so the parent can always be
 * reconstructed deterministically: we heal the missing row (a minimal `converging` aggregate) and
 * let the loop continue instead of parking a dead-end incident. Callers pass the instance's
 * `abandonToken` (recovered from its `abandonUrl` var) so the healed row keeps the token the
 * running agent was handed and its cooperative-abort check keeps resolving. When the row already
 * exists this is a no-op, so the healthy path is unchanged.
 */
export async function ensurePr(
  data: DataLayer,
  pr: { prKey: string; repo: string; number: number; url?: string; round?: number; abandonToken?: string; processKey?: string | null },
): Promise<void> {
  const table = prs(data);
  if (await table.get(pr.prKey)) return;
  const ts = now();
  console.warn(
    `[ensurePr] pull_requests row for ${pr.prKey} was missing — reconstructing it so the FK-child ` +
      `write can proceed (engine/app.db desync heal)`,
  );
  try {
    await table.insert({
      pr_key: pr.prKey,
      repo: pr.repo,
      number: pr.number,
      url: pr.url ?? canonicalPrUrl(pr.repo, pr.number),
      status: "converging",
      current_round: pr.round ?? 1,
      // Reuse the token the running agent was already handed (recovered from the instance's
      // `abandonUrl` var) so its abort check keeps resolving; only mint a fresh one when the caller
      // has no token to preserve (e.g. an old instance predating the `abandonUrl` variable).
      abandon_token: pr.abandonToken ?? mintAbandonToken(),
      // Bind the recovering job's owning instance (issue #1366 review): an owner-fenced consumer (e.g.
      // finalize) would otherwise judge its own reconstructed row stale. Insert-only — an existing
      // row's owner is never overwritten.
      ...(pr.processKey != null ? { process_key: pr.processKey } : {}),
      created_at: ts,
      updated_at: ts,
    });
  } catch (err) {
    // Lost a race with a concurrent writer (submitPr or another job created the row first): the
    // parent now exists, which is exactly the goal, so swallow. Only a still-absent row is a real
    // failure worth surfacing.
    if (await table.get(pr.prKey)) return;
    throw err;
  }
}

/** Extract `Depends-on: owner/repo#N[, owner/repo#N …]` (or PR URLs) from a PR body. Multiple
 * `Depends-on:` lines accumulate; each line may list several comma/space-separated refs. Returns
 * the normalized `owner/repo#N` keys. Unparseable tokens are ignored. */
export function parseDependsOn(body: string): string[] {
  const out = new Set<string>();
  for (const line of (body ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s*depends[-\s]?on\s*:\s*(.+)$/i);
    if (!m) continue;
    for (const tok of m[1].split(/[,\s]+/)) {
      const p = parsePr(tok);
      if (p) out.add(p.prKey);
    }
  }
  return [...out];
}

/** Replace a PR's dependency set (idempotent on resubmit). Self-references are dropped so a PR
 * can never wait on itself. The whole replacement runs in ONE transaction: a concurrent
 * `pollMerges` dependency read can never observe the transiently EMPTY set a DELETE-then-INSERTs
 * sequence would otherwise expose and publish a spurious `deps-cleared` ahead of unmerged
 * prerequisites (issue #1007 review, round 3). */
async function registerDependencies(data: DataLayer, prKey: string, depKeys: string[]) {
  const ts = now();
  const keys = [...new Set(depKeys)].filter((k) => k !== prKey);
  const lane = await laneEdgesBestEffort(data, prKey);
  const touched = new Set<string>();
  // Under the PR's dependency lock so a resubmit's replacement is totally ordered with
  // `pollMerges`' read-then-publish of `deps-cleared` (issue #1007 review, round 7).
  await withRewriteLocks(
    prKey,
    (held) =>
    serialTx(data.open(), async (q) => {
      await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ?`, [prKey]);
      for (const depKey of keys) {
        await q.exec(`INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, NULL)`, [prKey, depKey, ts]);
      }
      for (const k of await retireOverlapCycles(q, prKey, keys, lane, held)) touched.add(k);
    }),
    keys,
  );
  // Deferred to the poller (issue #1931 review): the submit path makes no overlap body GitHub call.
  await enqueueOverlapBodyRefresh(data, touched);
}

/** The merge-lane orderings around `prKey` as cycle-check edges (#1134 review) — a lane is a real
 * wait, so explicit-vs-automatic reconciliation must see it. Best-effort: an unreadable lane
 * decision reads as no lane edges (the prior behaviour), never failing the declaration. */
export async function laneEdgesBestEffort(data: DataLayer, prKey: string): Promise<{ pr_key: string; depends_on_key: string }[]> {
  try {
    return (await laneSerialisedPairs(data, prKey)).edges;
  } catch (err) {
    console.warn(`[deps] ${prKey} lane read: ${err}`);
    return [];
  }
}

/** Union `keys` into `prKey`'s dependency set — never deleting an edge another channel recorded.
 * Adoption uses this so independently declared blockers (a `Depends-on:` PR-body line, a
 * `pr.record-dependency` edge a merge-stage agent discovered) survive a caller whose `dependsOn`
 * omits them (issue #1007 review, round 3). */
export async function unionDependencies(
  data: DataLayer,
  prKey: string,
  keys: string[],
  token = process.env.GITHUB_TOKEN ?? "",
  bodyIo?: Parameters<typeof refreshOverlapBodies>[3],
) {
  const ts = now();
  const add = [...new Set(keys)].filter((k) => k !== prKey);
  if (add.length === 0) return;
  const lane = await laneEdgesBestEffort(data, prKey);
  const touched = new Set<string>();
  // ONE transaction under the PR's dependency lock (issue #1007 review, round 6): a live adoption's
  // additions are atomic AND totally ordered with `pollMerges`' read-then-publish of `deps-cleared`,
  // so the poller can never clear a PR from a partial (or pre-addition) prerequisite set.
  await withRewriteLocks(
    prKey,
    (held) =>
    serialTx(data.open(), async (q) => {
      for (const depKey of add) {
        await q.exec(
          `INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, NULL)
           ON CONFLICT ("pr_key", "depends_on_key") DO UPDATE SET "source" = NULL`,
          [prKey, depKey, ts],
        );
      }
      for (const k of await retireOverlapCycles(q, prKey, add, lane, held)) touched.add(k);
    }),
    add,
  );
  await refreshOverlapBodies(data, touched, token, bodyIo);
}

/** Explicit beats automatic (issue #1134 review): after recording explicit edges `prKey -> depKey`,
 * delete every AUTOMATIC overlap edge that would close a cycle with them (e.g. enrollment derived
 * B -> A, then A declares `waiting-on-pr B`), and flip the recorded overlap direction for that pair,
 * so the two PRs can never both park at `waiting_deps`. Runs in the caller's transaction. */
type TxHandle = Parameters<Parameters<ReturnType<DataLayer["open"]>["tx"]>[0]>[0];

/** Returns the PR keys whose overlap ordering changed (their PR-body sections need a refresh).
 * `laneEdges` (merge-lane orderings) join both the cycle search and the reversal planning: a late
 * explicit declaration can close a cycle THROUGH a lane (A leads B in a lane, C -> B automatic, then
 * A -> C), and the automatic edge on that path must be retired too (#1134 review). */
async function retireOverlapCycles(
  q: TxHandle,
  prKey: string,
  depKeys: readonly string[],
  laneEdges: readonly { pr_key: string; depends_on_key: string }[] = [],
  held: ReadonlySet<string> = new Set([prKey]),
): Promise<Set<string>> {
  const touched = new Set<string>();
  for (const depKey of depKeys) {
    const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
    const retired = overlapEdgesClosingCycle([...all, ...laneEdges.map((e) => ({ ...e, source: "lane" }))], prKey, depKey);
    if (retired.length === 0) continue;
    const keyOf = (e: { pr_key: string; depends_on_key: string }) => `${e.pr_key}->${e.depends_on_key}`;
    const gone = new Set(retired.map(keyOf));
    // Re-plan (#1134 review): REVERSE each retired automatic edge where that keeps the graph acyclic,
    // so every overlapping pair stays serialised (just the other way round) instead of going unordered.
    const kept = [...all.filter((e) => !gone.has(keyOf(e))), ...laneEdges];
    for (const e of retired) {
      touched.add(e.pr_key).add(e.depends_on_key);
      await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
        e.pr_key,
        e.depends_on_key,
      ]);
    }
    const reversed = reverseRetiredOverlapEdges(kept, retired);
    // A reversal ADDS a prerequisite to e.pr_key, so it must be serialised with THAT PR's land-time
    // dependency check (#1134 review): if its dependency lock isn't held, abort this transaction and
    // let withRewriteLocks retry holding it.
    // Its PREREQUISITE's lock too (PR #1137 review): a reversed edge from a queued PR is an incoming
    // queue barrier on e.depends_on_key, which that PR's land-time check must not miss.
    const missing = [...new Set(reversed.flatMap((e) => [e.pr_key, e.depends_on_key]))].filter((k) => !held.has(k));
    if (missing.length > 0) throw new NeedDependencyLocks(missing);
    for (const e of reversed) {
      await q.exec(
        `INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, 'overlap')
         ON CONFLICT ("pr_key", "depends_on_key") DO NOTHING`,
        [e.pr_key, e.depends_on_key, now()],
      );
      // The pair is now ordered the other way: e.pr_key waits on e.depends_on_key.
      await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'waits-on' WHERE "pr_key" = ? AND "other_key" = ?`, [e.pr_key, e.depends_on_key]);
      await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'leads' WHERE "pr_key" = ? AND "other_key" = ?`, [e.depends_on_key, e.pr_key]);
    }
  }
  return touched;
}

/** The live loop's settings, as read from the SAME row projection `/status` and finalize read
 *  (`merge_requested`, `auto_resolve_escalations`, `max_rounds`, `custom_instructions`). Issue #1125. */
export interface AdoptionSnapshot {
  /** `null` for a legacy row whose merge intent predates the projection. */
  autoMerge: boolean | null;
  autoResolveEscalations: boolean;
  /** Provenance of {@link autoResolveEscalations} (issue #1357), when known. */
  autoResolveEscalationsSource?: "explicit" | "default" | null;
  /** `null` only when {@link maxRoundsSource} is `"unknown"` (the engine read failed). */
  maxRounds: number | null;
  /** Where {@link maxRounds} came from: the row's explicit `max_rounds`, or — for a legacy row that
   *  predates the column — the live instance's seeded `maxRounds` variable, else the default budget.
   *  `"unknown"` when that engine read FAILED: an error is never reported as the legacy default. */
  maxRoundsSource: MaxRoundsSource;
  /** The engine-read error, present only when {@link maxRoundsSource} is `"unknown"`. */
  maxRoundsError?: string;
  hasCustomInstructions: boolean;
  /** Trimmed length of the live run's custom instructions (0 when none / unknown). */
  customInstructionsLength: number;
}

/** Before/after of an adoption of a live convergence loop (issue #1125). */
export interface AdoptionReport {
  before: AdoptionSnapshot;
  after: AdoptionSnapshot;
  dependsOnBefore: string[];
  dependsOnAfter: string[];
  /** Requested dependency references the adoption DISCARDED, each with why (issue #1328). */
  dependsOnDiscarded?: { ref: string; reason: string }[];
}

export type MaxRoundsSource = "explicit" | "legacy-engine" | "legacy-default" | "unknown";

export async function submitPr(
  data: DataLayer,
  engine: EngineClient,
  parsed: ParsedPr,
  dependsOn: string[] = [],
  maxRoundsArg: MaxRoundsArg = MAX_ROUNDS,
  convergeOnly = false,
  rootRequestKey: string | null = null,
  humanApproval = false,
  autoResolveEscalations: boolean | undefined = undefined,
  autoMerge?: boolean,
  handoffFrom: string | null = null,
  headShaOverride: string | null = null,
  customInstructions: string | null = null,
  agentSla: ResolvedAgentSla | null = null,
  /** `true` ONLY from an operator door (PR #1314 review): an explicit `autoMerge: true` resubmit then
   *  releases a durable merge hold. Automated callers (delivery connector, slice converge, adopt…)
   *  pass their INHERITED intent, which must never restore `merge_requested = 1`. */
  releaseHold = false,
  /** Issue #1379: `false` ONLY for automatic orphan adoption — an unattended enrollment must never write
   *  a convergence cutoff that would void an operator's `leave:` answer recorded around it. */
  clearRelease = true,
  /** Issue #1189: the submitter and escalation owner from the verified caller (operator doors only). */
  ownership: EscalationOwnership | null = null,
  /** Issue #2053: the door's priority (given, or from the PR's label); null inherits the originating run's. */
  priorityArg: RunPriority | null = null,
) {
  // Per-repo admission mutex (PR #1331): held across the check-and-insert/reopen so the lock
  // reconciler can never grant between this admission being decided and being recorded.
  // Every repo holding a lock row of this PR (its stable key or the current owner's process key) is
  // locked up front in SORTED order (issue #1366 review): the reopen's rebind and a failed handoff's
  // rollback ({@link restoreLockRowsIn}) touch those rows, and taking an earlier-sorting repo's mutex
  // later — while holding this PR's — would deadlock against a concurrent in-order rebind.
  const lockKeys = async () => {
    const row = await prs(data).get(parsed.prKey);
    // Only a reopen of a row carrying an owner key rebinds (and may roll back) lock rows — exactly the
    // `priorKey` path below — so any other submission needs only its own repo.
    const priorKey = row?.process_key ? String(row.process_key) : null;
    return priorKey ? [parsed.prKey, priorKey] : [];
  };
  return withSubmitTimer(`submit ${parsed.prKey}`, () => {
  const lockWaitStart = Date.now();
  return withPrSubmitLock(parsed.prKey, () => withRepoLocksOf(data, parsed.repo, lockKeys, async () => {
    recordStep("lock-wait", Date.now() - lockWaitStart);
    try {
      // Issue #1189: an internal handoff (merge → reconverge) continues the SAME submission — carry the
      // recorded submitter's ownership onto the successor instead of starting it unowned.
      // The handoff lookup is SCOPED to the predecessor (`handoffFrom`): a row recorded for a different
      // launch reads as unknown, so a stale submitter never claims the successor (issue #1189 review).
      // The keyless poller recovery (`PERSISTED_MAX_ROUNDS`) continues the PR's current submission.
      const continuation = handoffFrom != null || maxRoundsArg === PERSISTED_MAX_ROUNDS;
      const prRef = { kind: "pr" as const, subjectKey: parsed.prKey, processKey: handoffFrom };
      const owner = ownership ?? (continuation ? recordedOwnership(data, prRef, parsed.repo) : null);
      // Issue #1940: the ONE repository-authorization check at PR enrollment, before anything is written.
      const refusal = enrollmentRepoRefusal(owner, parsed.prKey, parsed.repo);
      if (refusal !== null) throw new EnrollmentUnauthorizedError(refusal);
      const root = rootRequestKey ?? (await prs(data).get(parsed.prKey))?.root_request_key;
      const result = await withRunStart([parsed.prKey, root], () => submitPrCritical(data, engine, parsed, dependsOn, maxRoundsArg, convergeOnly, rootRequestKey, humanApproval, autoResolveEscalations, autoMerge, handoffFrom, headShaOverride, customInstructions, agentSla, releaseHold, owner, priorityArg));
      const ownerKey = "processKey" in result && typeof result.processKey === "string" && result.processKey !== "" ? result.processKey : null;
      const startedKey = "alreadyRunning" in result && result.alreadyRunning === true ? null : ownerKey;
      if (continuation && ownership == null) {
        // Scoped to the predecessor: only that launch's attribution follows the live owner.
        if (ownerKey !== null) await rebindSubmitter(data, prRef, ownerKey);
      } else if (startedKey !== null) {
        // A fresh enrollment is a NEW submission: record its owner (the originating run's, for an
        // automated enrollment) or, when ownerless, clear a previous launch's stale attribution.
        await recordSubmitter(data, { kind: "pr", subjectKey: parsed.prKey, processKey: startedKey }, ownership ?? ownerlessOwnership(parsed.repo));
      }
      // Issue #1379: converging a PR re-enters it into nwf, clearing any deliberate `released` mark.
      // Best-effort: the loop is already live (a live loop is never an orphan), so a failed clear only
      // risks hiding a LATER accidental loss of this PR — log it rather than fail a started loop.
      // Only an actual enrollment or a deliberate public submission re-enters it: an internal hand-off
      // that no-ops (`alreadyRunning`, e.g. a stale `pr.reconverge` against a settled row) must not
      // erase an operator's `leave:` decision.
      try {
        if (clearRelease && shouldClearReleaseOnSubmit(handoffFrom, result)) await clearPrRelease(data.open(), parsed.prKey);
      } catch (err) {
        console.error(`[submit] ${parsed.prKey} clear released mark: ${err instanceof Error ? err.message : String(err)}`);
      }
      return result;
    } finally {
      enrollingByRepo.get(parsed.repo)?.delete(parsed.prKey);
    }
  }, "submit-pr"));
  });
}

async function submitPrCritical(
  data: DataLayer,
  engine: EngineClient,
  parsed: ParsedPr,
  dependsOn: string[] = [],
  maxRoundsArg: MaxRoundsArg = MAX_ROUNDS,
  convergeOnly = false,
  rootRequestKey: string | null = null,
  humanApproval = false,
  autoResolveEscalationsArg: boolean | undefined = undefined,
  autoMerge?: boolean,
  handoffFrom: string | null = null,
  headShaOverride: string | null = null,
  customInstructions: string | null = null,
  agentSlaArg: ResolvedAgentSla | null = null,
  releaseHold = false,
  ownership: EscalationOwnership | null = null,
  priorityArg: RunPriority | null = null,
) {
  // Merge intent (issue #916): `autoMerge` is the CANONICAL positive form end to end — the same name
  // the feature/convergence-loop/plan-fanout doors accept. The legacy inverted `convergeOnly`
  // positional remains as a fallback: an explicit `autoMerge` wins; otherwise intent derives from
  // `convergeOnly`. The instance carries BOTH (below): `autoMerge` so the intent is searchable under
  // its positive name, and the `convergeOnly` mirror so in-flight consumers (and the guard-restore
  // ioMappings on the loop's agent tasks) keep working unchanged.
  const mergeIntent = autoMerge ?? !convergeOnly;
  const effectiveConvergeOnly = !mergeIntent;
  // Human approval before merge (issue #826) gates only a PR that `pr.finalize` would hand to the
  // merge-loop — its own predicate, `AUTO_MERGE && merge intent on`. A run that won't merge
  // (review-only, or the global switch off) must not park for a pointless approval.
  const gated = humanApproval && mergeIntent && AUTO_MERGE;
  // Operator free-text steering for the converge agents (issue #956), mirrored from the feature path
  // (feature.ts): blank/absent → null so the agent tasks' `appendPrompt` FEEL skips the "## Operator
  // custom instructions" block rather than appending an empty heading — an omitted/blank value leaves
  // every prompt byte-identical to no-instructions.
  const instructions = typeof customInstructions === "string" && customInstructions.trim() !== ""
    ? customInstructions.trim()
    : null;
  const table = prs(data);
  const existing = await table.get(parsed.prKey);
  // Escalation-steward opt-in resolved against the project default (issue #1357); a retry/reopen of a
  // known PR inherits its RECORDED explicit choice when this request omits the field (PR #1371 review).
  const priorAutoResolve = existing
    ? { flag: existing.auto_resolve_escalations, source: await readAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`) }
    : null;
  // An INTERNAL hand-off/recovery (`handoffFrom` set — the merge→convergence reconverge channel) forwards
  // the row's stored flag as a plain boolean; that is an inherited value, not an operator override, so
  // it must preserve BOTH the stored value and its recorded source (PR #1371 review) — otherwise a
  // `0/default` PR is relabelled `0/explicit` and a later omitted-field submit can't adopt an enabled
  // project default. The keyless POLLER recovery (`PERSISTED_MAX_ROUNDS`, null `handoffFrom`) is the
  // same continuation class — mirror the `isContinuation` predicate used for SLA/merge-policy.
  const isAutoResolveContinuation = handoffFrom != null || maxRoundsArg === PERSISTED_MAX_ROUNDS;
  const autoResolve =
    isAutoResolveContinuation && priorAutoResolve !== null
      ? { value: priorAutoResolve.flag === 1, source: priorAutoResolve.source }
      : inheritExplicitAutoResolveEscalations(resolveAutoResolveEscalations(autoResolveEscalationsArg, process.env, parsed.repo), priorAutoResolve);
  const autoResolveEscalations = autoResolve.value;
  // Resolve a `persisted` budget under the lock, from the row as it is NOW (issue #1088 review).
  const maxRounds = maxRoundsArg === PERSISTED_MAX_ROUNDS ? persistedMaxRounds(existing) : maxRoundsArg;
  // ADR-0065: classify "already running" on the DERIVED terminal edge, not the base transient. A
  // PR whose engine instance was terminated out-of-band (or by an ordinary in-app cancel — derive-only
  // under urban 0.81.0) has a base row frozen at its last worker transient (e.g. `converging`) but a
  // `pull_requests__tracking.derived_status` of `abandoned`; reading the base `status` here would wedge
  // it `alreadyRunning` forever (the #497 phantom). Route the idempotency gate through the derived view
  // so a cancelled PR is correctly seen terminal and RESUBMITTABLE.
  const trackedExisting = existing ? await prsTracking(data).get(parsed.prKey) : undefined;
  // Phantom-enrollment guard (#704/#497, PR #809 review): a non-terminal row is "already running" ONLY
  // if an engine instance was actually dispatched — i.e. it holds a `process_key`. `submitPr` INSERTS
  // the `pull_requests` row (`status='converging'`, `process_key` NULL) BEFORE `createInstance` and
  // writes `process_key` only AFTER it returns (below), so a create-instance failure/crash in that
  // window strands a `converging` row with NO `process_key` and NO live instance. Classifying it off
  // the derived status alone would wedge it `alreadyRunning` forever (and `pollFeatureDelivery` edge (1)
  // would skip it as non-terminal, never re-enrolling). Treat a keyless non-terminal row as
  // RESUBMITTABLE — fall through and re-enroll, exactly as `startFeature`'s intake guard (feature.ts)
  // treats a keyless `running` feature row. A terminal row (any `process_key`) already falls through.
  // Merge-loop → convergence hand-back (issue #939): the merge-loop instance that currently OWNS the
  // row (`process_key`) re-enters convergence when a head-current review reports findings. That
  // instance is live (it is the caller, and ends right after this submit), so it must not read as
  // "already running" — only the exact owning instance may hand back; any other key still dedupes.
  // The bypass additionally requires the row to be LIVE (non-terminal, #941 review): a redelivered
  // `pr.reconverge` can arrive after its successor has already settled the PR (merged/abandoned),
  // and the settled row's `process_key` still names that stale job's instance — an owner match alone
  // would let the dead hand-off restart convergence and clear the settled state. So an internal
  // hand-off against a TERMINAL row is fenced off entirely (below): it dedupes as `alreadyRunning`
  // instead of resubmitting. Only a DELIBERATE PUBLIC submission (no `handoffFrom`) may re-open a
  // settled PR — the internal hand-off channel never may. A partially-failed hand-off's retry
  // against a keyless NON-terminal row still works (that row is not terminal, so it falls through
  // and re-enrolls via the phantom-row path).
  // A reconcile-ORPHANED row (issue #1223 review: its engine instance vanished / the engine was reset,
  // the row keeps its dead `process_key`) has no live owner either, so it is resubmittable exactly like
  // a terminal one — otherwise its stale key reads as "already running" forever and nothing restarts it.
  const trackedTerminal =
    trackedExisting != null &&
    (TERMINAL_STATUSES.includes(trackedExisting.derived_status) ||
      trackedExisting.derived_status === ORPHANED_STATUS ||
      existing?.status === ORPHANED_STATUS);
  const handingBack =
    handoffFrom != null && existing?.process_key != null && existing.process_key === handoffFrom && !trackedTerminal;
  if (handoffFrom != null && trackedTerminal) {
    // Stale internal hand-off against a settled row: report the existing (terminal) owner without
    // minting a fresh run or touching the settled state. The redelivered job completes idempotently.
    return { prKey: parsed.prKey, alreadyRunning: true };
  }
  if (!handingBack && trackedExisting && existing?.process_key != null && !trackedTerminal) {
    // Human approval is monotonic (issue #826): a gated caller adopting a live loop — possibly an
    // ungated one another run started — narrows it to gated instead of inheriting its auto-merge.
    // Idempotent, so a retry against our own gated loop is a no-op. A loop the engine no longer reports
    // running is left alone; one already past its `human approval?` gateway can no longer be gated. A
    // finalized PR (`converged_at` set) is past it, and `startMerge` has re-pointed its `process_key` at
    // the merge-loop, so it is skipped. Mid-handoff (key re-pointed, `converged_at` not yet stamped) the
    // write reaches the merge-loop but is inert: nothing there reads `humanApproval`.
    if (gated && existing.converged_at == null) {
      const loopKey = existing.process_key;
      const match = (await engine.searchProcessInstances({ processInstanceKeys: [loopKey] })).find(
        (s) => String(s.processInstanceKey) === loopKey,
      );
      const state = match ? String(match.state ?? "").trim().toUpperCase() : null;
      // Only the CONVERGENCE loop reads `humanApproval` (PR #950 review): mid-handoff `startMerge`
      // has already re-pointed `process_key` at the merge-loop (and stamped its approval policy), so a
      // key that resolves to any other definition must never be gated.
      const isConvergenceLoop = match?.processDefinitionId == null || match.processDefinitionId === PROCESS_ID;
      if (state !== null && !ENGINE_TERMINAL_STATES.has(state) && isConvergenceLoop) {
        // Serialized with merge-approval completion on this loop (PR #950 review): the engine write
        // and projection stamp form one pair, so an approval can never interleave between them.
        await withMergePolicyLock(loopKey, async () => {
        await engine.setVariables({ scopeKey: loopKey, variables: { humanApproval: true } });
        // Mirror the gate onto the durable /status projection (issue #947): the loop variable is
        // the process's own copy; the row column is what `/status` reads without an engine
        // round-trip. NULL would read as "outstanding" too, but stamping 1 keeps the projection
        // explicit (decided-and-gated) rather than undecided.
        // Atomic compare-and-set on the SAME owner we gated, still pre-finalization: a concurrent
        // merge handoff (re-pointed key) or reopen between the read and this write leaves its own
        // policy intact instead of being overwritten with a stale gate.
        await data.open().exec(
          `UPDATE "pull_requests" SET "merge_human_approval" = 1, "human_approval_submitted" = 1 WHERE "pr_key" = ? AND "process_key" = ? AND "converged_at" IS NULL`,
          [parsed.prKey, loopKey],
        );
        });
      }
    }
    // Steward opt-in is monotonic too (issue #889 review): an opted-in caller adopting a live loop —
    // possibly a non-opted-in one another run started — widens it to opted-in so the steward can serve
    // its escalations, rather than silently inheriting the loop's non-opted-in state. The steward reads
    // the flag off the SUBJECT row (`optInByProcessKey`), not a process variable, so the durable row
    // update is the whole propagation — no `setVariables` is needed (or possible: the loop never reads
    // it). Idempotent; a retry against our own opted-in loop is a no-op write.
    // Issue #1125: snapshot the live run's settings BEFORE reconciliation so the door can report an
    // accurate applied/unchanged/ignored split (never a fixed string).
    // Start the reporting-only legacy reads, but do NOT await them before a withdrawal (PR #1311
    // review): an awaited read here would delay an `autoMerge:false` hold while `merge_requested`
    // is still 1, letting the land-time `pr.merge` worker merge in the gap. The reads are ISSUED
    // first (so they observe the pre-withdrawal engine state) and awaited only after the hold lands.
    const legacyIntentRead =
      existing.merge_requested == null && existing.process_key
        ? readMergePolicyVars(engine, [existing.process_key]).then((m) => m?.get(existing.process_key ?? ""))
        : null;
    // A legacy row with no `max_rounds` reports the budget the LIVE instance was seeded with (its
    // `maxRounds` variable), falling back to the default only when the engine has none — and says so.
    const legacyMaxRoundsRead =
      typeof existing.max_rounds === "number" && existing.max_rounds > 0 ? null : readLegacyMaxRounds(engine, existing.process_key);
      const reconcileMergeIntent = async () => {
      // Merge stage (issue #1140): a loop that already converged is owned by its merge-loop instance
      // (`startMerge` re-pointed `process_key` and stamped `merge_requested = 1`). The merge-loop reads
      // no merge-intent variable, so the narrowing below never reached it — `--autoMerge=false`
      // answered "reconciled" while `/status` kept `merge.effective=true` and the PR merged. Withdraw
      // the intent on the durable projection instead: the merge poller and the land-time `pr.merge`
      // worker both refuse a `merge_requested = 0` row. An EXPLICIT `autoMerge: true` resubmit restores
      // it (that is the operator's release of the hold — the merge stage was already approved for
      // merge once, so restoring it cannot force a merge the operator never asked for).
      // Reconcile against the CURRENT owner, not the adoption-entry snapshot (PR #1314 review): the
      // awaited work above can race a finalize handoff (`startMerge` re-points `process_key` before
      // `converged_at` reads as stamped), so a stale snapshot could skip the merge-stage write or have
      // the convergence-stage write match no row — returning success with the hold never applied.
      // Re-read, apply under the owner's policy lock, then VERIFY; retry while ownership moves, and
      // fail the submission (never answer "reconciled") if it cannot settle.
      const wanted = !mergeIntent ? 0 : autoMerge === true && releaseHold ? 1 : null;
      let settled = wanted === null;
      for (let attempt = 0; attempt < 5 && !settled; attempt++) {
        const cur = await table.get(parsed.prKey);
        if (!cur) break;
        const loopKey = cur.process_key;
        if (cur.converged_at != null) {
          // Merge stage (issue #1140): owned by the merge-loop instance, which reads no merge-intent
          // variable — withdraw/restore the intent on the durable projection (the merge poller and the
          // land-time `pr.merge` worker both refuse a `merge_requested = 0` row). An EXPLICIT
          // `autoMerge: true` resubmit restores it (the operator's release of the hold).
          if (cur.merge_requested !== wanted) {
            await withMergePolicyLock(loopKey ?? parsed.prKey, async () => {
              await data.open().exec(
                `UPDATE "pull_requests" SET "merge_requested" = ? WHERE "pr_key" = ? AND "process_key" IS ? AND "converged_at" IS NOT NULL`,
                [wanted, parsed.prKey, loopKey],
              );
            });
          }
        } else if (!mergeIntent && cur.merge_requested !== 0 && loopKey != null) {
          const match = (await engine.searchProcessInstances({ processInstanceKeys: [loopKey] })).find(
            (s) => String(s.processInstanceKey) === loopKey,
          );
          const state = match ? String(match.state ?? "").trim().toUpperCase() : null;
          const isConvergenceLoop = match?.processDefinitionId == null || match.processDefinitionId === PROCESS_ID;
          if (state !== null && !ENGINE_TERMINAL_STATES.has(state) && isConvergenceLoop) {
            // Serialized with merge-approval completion AND `pr.finalize`'s handoff on this loop (the
            // same owner-keyed lock), so the variable write and the projection stamp land as one pair.
            await withMergePolicyLock(loopKey, async () => {
              // The legacy merge-intent read must observe the PRE-withdrawal variables, so let it settle
              // before overwriting them — but INSIDE the policy lock (PR #1311 review): awaited outside
              // it, `pr.finalize` could take the lock during the wait, hand off to the merge loop with
              // `merge_requested = 1`, and land before the withdrawal retried.
              if (legacyIntentRead) await legacyIntentRead;
              // Finalize may have won the lock before us: re-verify the convergence-stage owner under
              // the lock; if ownership moved, the outer loop re-reads and withdraws on the merge stage.
              const locked = await table.get(parsed.prKey);
              if (locked == null || locked.process_key !== loopKey || locked.converged_at != null) return;
              await engine.setVariables({ scopeKey: loopKey, variables: { autoMerge: false, convergeOnly: true } });
              await data.open().exec(
                `UPDATE "pull_requests" SET "merge_requested" = 0 WHERE "pr_key" = ? AND "process_key" = ? AND "converged_at" IS NULL`,
                [parsed.prKey, loopKey],
              );
            });
          } else if (!isConvergenceLoop && state !== null && !ENGINE_TERMINAL_STATES.has(state)) {
            // A live non-convergence owner with `converged_at` still unset: the finalize handoff is
            // mid-flight. Re-read and retry rather than skipping the hold.
            continue;
          } else {
            // Terminal (or unfound) owner. The finalize handoff can complete between the row read and
            // the engine lookup (PR #1314 review): the captured convergence instance reads COMPLETED
            // while the row already belongs to a live merge loop with `merge_requested = 1`. Re-read
            // and retry while ownership moved; only an unchanged owner is genuinely settled.
            const now = await table.get(parsed.prKey);
            if (now != null && (now.process_key !== loopKey || now.converged_at != null)) continue;
            settled = true; // terminal owner, ownership unchanged: nothing live to narrow
            break;
          }
        } else if (mergeIntent) {
          settled = true; // widening a live convergence loop is deliberately not done (see above)
          break;
        }
        const after = await table.get(parsed.prKey);
        settled = after != null && (after.merge_requested === wanted || (mergeIntent && after.converged_at == null));
      }
      if (!settled && !mergeIntent) {
        throw new Error(`[submit] ${parsed.prKey}: could not apply autoMerge=false to the adopted run (ownership kept changing); retry`);
      }
      };
    // Synchronous pre-withdrawal snapshot (no await): the report's `before` must not observe the hold.
    const rawBefore = adoptionSnapshotOf(existing);
    const withdrawing = !mergeIntent;
    if (withdrawing) await reconcileMergeIntent();
    // A legacy row (`merge_requested` NULL) resolves its merge intent through the SAME engine reader
    // `/status` uses (and hydrates it), so the adoption report agrees with `/status` and finalize.
    let legacyIntent: boolean | null = null;
    if (legacyIntentRead) {
      const legacyVars = await legacyIntentRead;
      legacyIntent = legacyVars?.autoMerge ?? (legacyVars?.convergeOnly === undefined ? null : !legacyVars.convergeOnly);
      await hydrateLegacyMergePolicy(data, existing, legacyVars);
    }
    const legacyMaxRounds = legacyMaxRoundsRead ? await legacyMaxRoundsRead : null;
    const withLegacy = (snap: AdoptionSnapshot): AdoptionSnapshot => {
      let out = snap.autoMerge == null && legacyIntent != null ? { ...snap, autoMerge: legacyIntent } : snap;
      if (out.maxRoundsSource === "legacy-default" && legacyMaxRounds != null) {
        out =
          "error" in legacyMaxRounds
            ? { ...out, maxRounds: null, maxRoundsSource: "unknown", maxRoundsError: legacyMaxRounds.error }
            : { ...out, maxRounds: legacyMaxRounds.value, maxRoundsSource: "legacy-engine" };
      }
      return out;
    };
    const adoptBefore = withLegacy(rawBefore);
    const depsBefore = new Set(
      (await deps(data).find({ pr_key: parsed.prKey })).map((d) => d.depends_on_key).filter((k): k is string => typeof k === "string"),
    );
    // Adoption resolves exactly like a fresh submit (issue #1357): the shared rule, default included.
    const liveAutoResolve = {
      flag: existing.auto_resolve_escalations,
      source: await readAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`),
    };
    const autoResolveEscalationsAdopted = adoptsAutoResolveEscalations(autoResolve, liveAutoResolve);
    if (!autoResolveEscalationsAdopted && promotesAutoResolveEscalationsSource(autoResolve, liveAutoResolve)) {
      // Same-value explicit request (PR #1371 review): record `explicit` provenance even though the flag
      // is unchanged, so a later restart/retry with a changed default cannot override this choice.
      await recordAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`, "explicit");
    }
    if (autoResolveEscalationsAdopted) {
      await table.update(parsed.prKey, { auto_resolve_escalations: 1 });
      await recordAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`, autoResolve.source);
    }
    // Adoption reconciliation (issue #1007 review, F2): an adopted live loop must take on THIS caller's
    // merge policy, lineage root, and dependencies — not silently keep whatever an earlier submit set.
    //   • Dependencies: UNION this caller's set (plus any `Depends-on:` refs the PR body declares —
    //     the same canonical body resolution a fresh submit does) INTO the recorded set, never
    //     deleting an edge another channel recorded (a prior submit's deps, a `pr.record-dependency`
    //     edge a merge-stage agent discovered). A repeated adoption whose `dependsOn` omits a
    //     prerequisite must not clear it and let the PR merge early (issue #1007 review, round 3).
    //   • Lineage: coalesce onto this caller's root when the loop has no OTHER root — a NULL root,
    //     or a SELF-root (`root_request_key = pr_key`, which every operator-started loop stamps at
    //     `effectiveRoot` below) both mean "not part of another request", so the adopted loop joins
    //     the epic. A root naming a DIFFERENT request is kept (a loop already under an epic is not
    //     silently re-parented).
    //   • Merge policy: a review-only caller (`mergeIntent` false) NARROWS an auto-merging live loop to
    //     converge-only — the operator's opt-out must win over an adopted loop's stale auto-merge. The
    //     widening direction (a review-only live loop adopted by an auto-merge caller) is deliberately
    //     NOT done here: that loop's `pr.finalize` already read converge-only, so flipping its variable
    //     could force a merge the operator never approved. (A review-only loop that already CONVERGED
    //     is terminal, so it never reaches this branch — it reopens below with the fresh run's intent.)
    const discarded: { ref: string; reason: string }[] = [];
    {
      // A WITHDRAWAL lands before any lock wait or network read below (PR #1314 review):
      // `unionDependencies` takes the PR's dependency lock, which the land-time `pr.merge` worker holds
      // through landing, so a hold applied after it would only arrive once the worker had already
      // re-read `merge_requested = 1` and merged. A RELEASE stays after the dependency union, so the
      // restored intent never races ahead of a newly recorded prerequisite.
      const depKeys = new Set<string>();
      for (const d of dependsOn) {
        const k = parsePr(d)?.prKey;
        if (!k) discarded.push({ ref: d, reason: "not a PR reference (expected owner/repo#N or a PR URL)" });
        else if (k === parsed.prKey) discarded.push({ ref: d, reason: "a PR cannot depend on itself" });
        else depKeys.add(k);
      }
      try {
        const meta = await fetchPrMeta(parsed.repo, parsed.number, process.env.GITHUB_TOKEN ?? "", SUBMIT_META_TIMEOUT_MS);
        if (meta) for (const k of parseDependsOn(meta.body)) depKeys.add(k);
      } catch (err) {
        console.warn(`[submit] ${parsed.prKey} adopt meta fetch: ${err}`);
      }
      await unionDependencies(data, parsed.prKey, [...depKeys]);
      if (
        rootRequestKey != null &&
        (existing.root_request_key == null || existing.root_request_key === parsed.prKey)
      ) {
        await table.update(parsed.prKey, { root_request_key: rootRequestKey });
      }
      if (!withdrawing) await reconcileMergeIntent();
    }
    // The ACTUAL adoption outcome (PR #1371 review): report a default-derived opt-in, not the raw request.
    const after = await table.get(parsed.prKey);
    const depsAfter = (await deps(data).find({ pr_key: parsed.prKey }))
      .map((d) => d.depends_on_key)
      .filter((k): k is string => typeof k === "string");
    const adoption: AdoptionReport = {
      before: adoptBefore,
      after: {
        ...withLegacy(adoptionSnapshotOf(after ?? existing)),
        autoResolveEscalationsSource: await readAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`),
      },
      dependsOnBefore: [...depsBefore].sort(),
      dependsOnAfter: [...new Set(depsAfter)].sort(),
      dependsOnDiscarded: discarded,
    };
    return { prKey: parsed.prKey, alreadyRunning: true, processKey: (after ?? existing).process_key ?? existing.process_key, adoption, ...(autoResolveEscalationsAdopted ? { autoResolveEscalationsAdopted: true } : {}) };
  }

  // Best-effort GitHub read: the title labels the row and the body may carry `Depends-on:` refs.
  // A transport failure (no gh/token) must not block submission — we just skip enrichment.
  const token = process.env.GITHUB_TOKEN ?? "";
  let title: string | null = null;
  let headRef: string | null = null;
  let baseRef: string | null = null;
  const depKeys = new Set(dependsOn.map((d) => parsePr(d)?.prKey).filter((k): k is string => !!k));
  try {
    const meta = await timeStep("pr-meta", () => fetchPrMeta(parsed.repo, parsed.number, token, SUBMIT_META_TIMEOUT_MS));
    if (meta) {
      title = await healPrTitle(parsed.repo, parsed.number, meta.title, token, undefined, SUBMIT_META_TIMEOUT_MS);
      headRef = meta.headRef;
      baseRef = meta.baseRef;
      for (const k of parseDependsOn(meta.body)) depKeys.add(k);
    }
  } catch (err) {
    console.warn(`[submit] ${parsed.prKey} meta fetch: ${err}`);
  }
  if (!headRef) {
    // Without the head branch the harness can't check out the PR; the review agent then falls
    // back to the worker's launch dir (the legacy behavior) and escalates if it isn't a checkout.
    console.warn(`[submit] ${parsed.prKey} head branch unresolved — agent workspace won't be provisioned`);
  }
  await registerDependencies(data, parsed.prKey, [...depKeys]);

  const ts = now();
  // Cooperative abandon check (#76): reuse the PR's existing capability token across re-runs (and
  // the later merge instance), or mint one for a first submission.
  const abandonToken = existing?.abandon_token ?? mintAbandonToken();
  // Lineage (issue #245): the origin identity threaded onto this PR + its convergence/merge
  // instances. A caller (feature/epic hand-off) supplies it on the first submit; a resubmit that
  // omits it must not clobber a root already learned, so coalesce onto the existing row's value. A
  // human/webhook submit supplies none → the PR is its OWN root, so self-root on its `pr_key`
  // (never NULL): the Lineage page drills into a thread's member PRs by joining
  // `lineage_threads.root_request_key` → `pull_requests.root_request_key`, and a self-rooted
  // thread's key IS the `pr_key`, so leaving the PR row NULL would render an empty PR list for it.
  // Persisting `pr_key` keeps that join honest (the projection self-roots the same key either way).
  const effectiveRoot = rootRequestKey ?? existing?.root_request_key ?? parsed.prKey;
  if (existing) {
    // A prior run (cancelled, converged, or otherwise superseded) may have left an OPEN
    // escalation row. A fresh convergence run must not inherit that stale answer — the
    // "(no question provided)" bleed-through on resubmit (Magikcraft/nano-bpm #597/#599).
    // Mark any still-open escalations `stale`, mirroring the plan re-plan cleanup (issue #25
    // in plan.ts). The review-loop escalation is now a native userTask; its open state is derived
    // from the canonical `escalations` row status, so there is no denormalised PR-row pointer to clear.
    for (const e of await escs(data).find({ pr_key: parsed.prKey, status: "open" })) {
      await escs(data).update(e.id, { status: "stale" });
    }
    // A fresh convergence run must ALSO start with a clean durable adjudication memory (issue #806,
    // Copilot review): the auto-resume replays a prior `(PR, question)` answer forever, so a re-opened
    // PR whose question recurs would silently auto-apply the stale decision and an operator could never
    // force a fresh one. This PR's adjudications are invalidated on reopen — but the reset is deferred
    // to AFTER `process_key` is advanced to the new instance (see below), NOT here: clearing the memory
    // while `process_key` still names the OLD instance leaves a window where a delayed old-instance
    // answer job still passes the worker's staleness gate and reinserts its adjudication into the fresh
    // run (Copilot review of #806). Advancing the run identity FIRST, then clearing, fences that job.
    // Re-open a previously converged/abandoned/merged PR for a fresh convergence run. The row-reset
    // that flips the PR to `converging`/round 1 is DEFERRED and applied ATOMICALLY WITH the
    // `process_key` advance below (after `createInstance`), never here. Flipping the row to the fresh
    // run's shape while `process_key` still names the OLD (now-superseded) instance opens a window in
    // which a delayed old-run `pr.progress-check` straggler reads its own key as the CURRENT owner,
    // passes both `isSuperseded` and the late `stillOwns` guard, and fast-forwards the PR head onto
    // its own stale checkpoint under the fresh run's identity (Copilot review of #819). Publishing the
    // new run identity in the SAME write that resets the row eliminates that "converging-but-old-owner"
    // window: the old generation is invalidated the instant the row becomes the new run's, so no
    // straggler is ever accepted as owner of a row that already presents as the fresh run.
  } else {
    await table.insert({
      pr_key: parsed.prKey,
      repo: parsed.repo,
      number: parsed.number,
      url: parsed.url,
      // Coalesce to the key so the title-led grids never render a blank identity (issue #248);
      // a blank/whitespace external title counts as missing (matches the 036 backfill).
      title: coalesceTitle(title, parsed.prKey),
      status: "converging",
      current_round: 1,
      abandon_token: abandonToken,
      root_request_key: effectiveRoot,
      auto_resolve_escalations: autoResolveEscalations ? 1 : 0,
      // Merge-policy projection (issue #947): stamp the run's intent so `/status` serves it from
      // the row with no engine read. The approve at the `merge-approval` gate later maps to 0.
      merge_requested: mergeIntent ? 1 : 0,
      // Mirror the engine seed EXACTLY (PR #950 review): an ungated loop is seeded
      // `humanApproval: false` (decided — no gate), a gated one `true` (outstanding).
      merge_human_approval: gated ? 1 : 0,
      // The SUBMITTED human-approval setting (148, issue #1054): never cleared by approve/startMerge.
      human_approval_submitted: humanApproval ? 1 : 0,
      max_rounds: clampRounds(maxRounds, MAX_ROUNDS),
      // Operator-steering projection (issue #956): 1 ⇒ this run's converge agents carry custom
      // instructions, so `/status` can show the loop is steered with no engine read. The TEXT is
      // durable alongside (issue #956 review) so a handoff/re-enrollment can re-supply it.
      custom_instructions: instructions != null ? 1 : 0,
      custom_instructions_text: instructions,
      created_at: ts,
      updated_at: ts,
    });
    await recordAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`, autoResolve.source);
  }
  // Automatic overlap detection (issue #1134): make any overlap with an in-flight PR in the same repo
  // visible, and — only in a repo that opts in (`overlap.serialize`, issue #1496) — serialise this PR
  // behind (or ahead of) it. Runs
  // AFTER this PR's row exists, under a per-REPO lock: two overlapping PRs enrolling concurrently are
  // totally ordered, so the second always sees the first's row (and its edges) — neither can miss
  // the other and enroll unserialised.
  const overlapLockStart = Date.now();
  await withOverlapLock(parsed.repo, async () => {
    recordStep("overlap-lock-wait", Date.now() - overlapLockStart);
    // Marked BEFORE the pass publishes any edge (and cleared only when this submit settles, after the
    // atomic reopen), so neither a sibling's candidate discovery nor the poller's overlap waiver can
    // treat this PR as dead while its row still reads terminal (see `enrollingByRepo`).
    const set = enrollingByRepo.get(parsed.repo) ?? new Set<string>();
    set.add(parsed.prKey);
    enrollingByRepo.set(parsed.repo, set);
    await timeStep("overlap-detection", () => detectOverlapsOnSubmit(data, parsed, existing?.created_at ?? ts, token));
  });
  const abUrl = abandonUrl(abandonToken);
  // World-restore (issue #324, ADR 0062 Slice 4/5): a re-run of convergence for a PR that already
  // pushed is a resume — carry its last durable push-checkpoint so a replacement activation on a
  // fresh worktree reconstructs the tree to the EXACT pushed SHA. GATED (issue #325, Slice 5/5) on the
  // fleet advertising `durable-resume`: with no participant it stays null, so the round redrives from
  // scratch (graceful degradation). Absent (null) on a first submit, which leaves the envelope
  // unchanged.
  //
  // `headShaOverride` (#941 round-4 review) WINS over the checkpoint: the checkpoint is written only
  // by the convergence loop's `pr.persist-round`, so a merge-stage rebase/fix-ci push advances the PR
  // head WITHOUT updating it. A merge→convergence hand-off (`pr.reconverge`) that restored the
  // checkpoint would provision the fresh run at the PRE-MERGE tree, not the head whose review raised
  // the findings — so the hand-off passes the live head SHA it read, and a fresh hand-off restores
  // the CURRENT head. `null` (every other caller) keeps the checkpoint resume.
  const worldSha = headShaOverride ?? (await worldRestoreSha(data, parsed.prKey));
  // Per-run agent SLA (issue #1160): the door's resolved value wins. Otherwise a CONTINUATION of this
  // PR's run (a merge→convergence hand-off, or a poller re-enrollment resuming the persisted budget —
  // both pass `handoffFrom`/`PERSISTED_MAX_ROUNDS`) keeps the PR's OWN recorded budget first, so an
  // explicit restart value survives the hand-off; a FRESH start never reuses a prior run's record —
  // it inherits the originating feature run's budget (`rootRequestKey`) on initial enrollment, else
  // the global default (PR #1163 review). Persisted so `startMerge` re-seeds the same budget.
  const isContinuation = handoffFrom != null || maxRoundsArg === PERSISTED_MAX_ROUNDS;
  const inheritedSla = await getRunAgentSla(data, effectiveRoot !== parsed.prKey ? effectiveRoot : null);
  const agentSla: ResolvedAgentSla =
    agentSlaArg ??
    (isContinuation ? ((await getRunAgentSla(data, parsed.prKey)) ?? inheritedSla) : inheritedSla) ??
    { timeout: AGENT_SLA_TIMEOUT, source: "default" };
  await recordRunAgentSla(data, parsed.prKey, agentSla);
  // Issue #2053: the priority follows the same rule as the SLA.
  const priority: RunPriority =
    priorityArg ??
    (isContinuation ? await getRunPriority(data, parsed.prKey) : null) ??
    (await inheritedPriority(data, effectiveRoot !== parsed.prKey ? effectiveRoot : null)) ??
    NORMAL_PRIORITY;
  await recordRunPriority(data, parsed.prKey, priority);
  const conflict = await timeStep("conflict-strategy", () => conflictStrategyVars(parsed.repo, baseRef));
  const seeded = {
    repo: parsed.repo,
    prNumber: parsed.number,
    prUrl: parsed.url,
    prKey: parsed.prKey,
    round: 1,
    maxRounds: clampRounds(maxRounds, MAX_ROUNDS),
    reviewWaitTimeout: REVIEW_WAIT_TIMEOUT,
    // Agent-task liveness SLA (issue #849): PRE-SEED the bound for the loop's external agent
    // tasks (review-round / adversarial-review / classify-scope). Those tasks sit on a
    // back-edge loop whose boundary the layouter cannot yet route, so their SLA boundaries are
    // intentionally deferred to #868 (layouter bug #867) — this seed is preparation for that
    // follow-up, not yet an armed bound on this loop. (The merge-loop's rebase / fix-ci, seeded
    // from the same per-run value via `startMerge`, ARE bounded today.)
    agentSlaTimeout: agentSla.timeout,
    agentSlaSource: agentSla.source,
    priority: priority.priority,
    // Bounded agent auto-ack (issue #796): the convergence loop re-dispatches the review-round
    // agent up to `ackRetryMax` times to ack suppressed advisories when the converge-gate blocks
    // solely on unacked ones, before escalating to a human. `ackRetryRound` counts those passes.
    ackRetryRound: 0,
    ackRetryMax: MAX_ACK_RETRIES,
    // Clean-review / red-CI fix budget (issue #988): counts `converge-fix-ci` passes, bounded by
    // CONVERGE_CI_FIX_MAX in `pr.progress-check` (the BPMN also guards a missing seed).
    ciFixRound: 0,
    // Local adversarial review (issue #844): `advPass` counts this round's adversarial passes (reset
    // by `capture-head` each round); `advMax` bounds them. 0 skips the stage.
    advPass: 0,
    advMax: MAX_ADVERSARIAL_PASSES,
    // Per-PR adversarial budget (issue #1361): the stage runs only in rounds 1..advRounds.
    advRounds: ADVERSARIAL_ROUNDS,
    // Bounded repo-lock wait (issue #1318): the interrupting drain-timeout boundary on the loop's
    // `lock-wait` subprocess escalates to a human once the run has waited this long for its lock.
    lockDrainTimeout: LOCK_DRAIN_TIMEOUT,
    // Lineage (issue #245): carry the origin identity onto the convergence instance so every
    // descendant (and any message it correlates) is stitched back to the originating request.
    // A human/webhook PR that is its own root carries its own `pr_key` (never NULL — see above).
    rootRequestKey: effectiveRoot,
    // Per-request merge intent (issue #916): `autoMerge` is the CANONICAL positive variable — the
    // same name the doors accept — so a live loop's merge intent is searchable under `autoMerge`.
    // `convergeOnly` is its inverse mirror, kept for in-flight compat: `pr.finalize` reads
    // `autoMerge` first and falls back to `convergeOnly` when it is absent (a loop seeded before
    // this variable existed). Merge intent only ever narrows (never forces merge on when the
    // global NANO_PR_AUTO_MERGE switch is off).
    autoMerge: mergeIntent,
    convergeOnly: effectiveConvergeOnly,
    // Human approval before merge (issue #826): a converged PR parks at the `merge-approval` user
    // task before `pr.finalize` hands it to the merge-loop. Pinned off when the PR won't merge.
    humanApproval: gated,
    // Opt-in escalation steward (issue #889): carried on the instance AND persisted on the
    // `pull_requests` row (the durable source the steward's eligibility reads), so a clobbered
    // variable can never silently opt a PR in or out (#887/#888).
    autoResolveEscalations,
    autoResolveEscalationsSource: autoResolve.source,
    // Cooperative abandon check (#76): the capability URL + the abort brief appended to the
    // review-round agent's prompt, so it can stop before pushing if the run is cancelled.
    abandonUrl: abUrl,
    abandonBrief: renderAbandonBrief(abUrl),
    // Optional operator steering (issue #956): appended to EVERY converge round's agent prompt
    // (review-round + adversarial-review) via their `appendPrompt` FEEL, under the same
    // "## Operator custom instructions" block the implement cell uses. Null when none was supplied;
    // persists on the instance, so reconverge re-dispatches and later rounds keep carrying it.
    customInstructions: instructions,
    // Issue #1189: who submitted the run; its escalations are assigned to them and offered to the
    // repo's team. Absent (auto-enrolled/internal) → unassigned, `operators` (unchanged).
    submittedBy: ownership?.submittedBy ?? null,
    escalationAssignee: ownership?.escalationAssignee ?? null,
    escalationCandidateGroup: ownership?.escalationCandidateGroup ?? DEFAULT_ESCALATION_GROUP,
    // Host-git provisioning (c8ctl): deliver the repository envelope so the `senior:pr-review`
    // harness clones an isolated workspace checked out on the PR head branch. Spread last so an
    // unresolved head (`{}`) leaves the other vars untouched.
    //
    // Pass `headRef` as `branch.create` too (5th arg): on a PR path `ref` is the head branch, but
    // WITHOUT an explicit `branch.create` the harness's base-branch guard (jwulf/c8ctl-plugin-nano#231)
    // treats the checkout as base-like and cuts a throwaway `nano/agent-work/<base>-<run>` fallback,
    // stranding the round's commits OFF the PR (the head never advances → no-progress escalation).
    // With `ref == create == head` the harness does a no-op `checkout -B <head>` and commits/pushes
    // to the PR head branch itself. Mirrors the delivery-graph node path (`agentNodeRepoEnvelope`, #776).
    // Per-repo conflict strategy (issue #1537): the review round brings the branch up to date the
    // same way the merge loop does — merge the base in (default) or rebase (linear-history repos).
    conflictStrategy: conflict.conflictStrategy,
    conflictStrategyBrief: conflict.conflictStrategyBrief,
    ...repoEnvelopeVars(parsed.repo, headRef, baseRef, worldSha, headRef),
  };
  // Mark the PR run lock-aware before its instance starts (PR #1778 review): a run parked on its PR-claim
  // warning (before `lock-acquire`) must never count as an implicit legacy holder of the repo lock and
  // block exclusive runs. Inert: an admitted row grants nothing (mirrors `startFeature`).
  await admitRepoLock(data, { repo: parsed.repo, runKey: parsed.prKey });
  const { processInstanceKey } = await timeStep("engine-create", () => engine.createInstance({ processDefinitionId: PROCESS_ID, variables: seeded }));
  const processKey = processInstanceKey == null ? null : String(processInstanceKey);
  // The reopen row-reset, the `process_key` advance, and the adjudication reset below are the writes
  // that MAKE the new run authoritative. If ANY throws, the newly created instance is already live but
  // the reopen is only half-committed — and a retry would short-circuit at the `alreadyRunning`
  // idempotency gate (the new instance is ACTIVE, so `derived_status` is non-terminal), never
  // re-running them. A failed reset would then leave the fresh run replaying STALE adjudication memory
  // indefinitely (Copilot review). So roll the just-created run back on failure: terminate it and
  // rethrow, so the submission is NOT treated as started. Terminating flips the PR's derived tracking
  // status to a terminal edge (`abandoned`) via the `instanceTracking` reconciler, making the PR
  // resubmittable so a retry re-creates a fresh instance and re-runs everything cleanly — no orphaned
  // run auto-applies stale decisions, and (crucially) the row stays in its OLD terminal shape until
  // the atomic reopen write lands, so no straggler ever sees a fresh-run row still owned by the old
  // instance.
  let reopened = false;
  let rebound = false;
  let lockSnapshot: Awaited<ReturnType<typeof snapshotLockRowsIn>> | null = null;
  let adjudicationSnapshot: Record<string, unknown>[] | null = null;
  // Snapshot BEFORE the reopen write — the row object may be a live reference the update mutates.
  const prior = existing
    ? {
        status: existing.status,
        current_round: existing.current_round,
        process_key: existing.process_key,
        // `fresh_head_run_head` (nudge state) is deliberately NOT snapshotted: `reopenRow` never writes
        // it, so restoring a stale copy would erase a nudge completed while this submit was in flight
        // (PR #1791 review). The close+reopen intent lives in `pr_close_intents`, keyed by PR (#1782).
        // Restore the merge-policy projection WITH ownership (PR #950 review): a rollback that put the
        // old `process_key` back but kept the failed run's policy would serve a mismatched policy as
        // authoritative (`stale: false`) in `/status`.
        merge_requested: existing.merge_requested ?? null,
        merge_human_approval: existing.merge_human_approval ?? null,
        human_approval_submitted: existing.human_approval_submitted ?? null,
        max_rounds: existing.max_rounds ?? null,
        // The operator-steering projection (issue #956) rolls back with the same ownership.
        custom_instructions: existing.custom_instructions ?? null,
        custom_instructions_text: existing.custom_instructions_text ?? null,
      }
    : null;
  // Fence lock reconciliation across the whole reopen (owner reset → rebind → false-landing repair, or
  // the rollback): the read model reports the run terminal until all of it lands (PR #1331 review).
  // The fence covers EVERY lock identity of the reopening run: the PR key, its prior process key, and
  // any linked feature run's key + process key (a lock row may carry either alias). The repo is fenced
  // too, so a reopening run with no lock row (an implicit legacy holder) is never granted around.
  let entered = false;
  // Returns whether the rollback is CONFIRMED (no instance, or the cancel succeeded).
  const rollbackInstance = async (): Promise<boolean> => {
    if (processInstanceKey == null) return true;
    try {
      await engine.cancelInstance({ processInstanceKey: String(processInstanceKey) });
      return true;
    } catch (cancelErr) {
      // Best-effort: a failed rollback-cancel leaves the instance for the abandon/reconcile poller
      // to reap, but must not mask the original error that the caller needs to see and retry on.
      console.warn(`[submit] ${parsed.prKey} rollback-cancel of ${processInstanceKey} failed: ${cancelErr}`);
      return false;
    }
  };
  try {
    const fenceKeys: (string | null)[] = [];
    if (existing) {
      fenceKeys.push(parsed.prKey, prior?.process_key == null ? null : String(prior.process_key));
      for (const f of await data.table("feature_runs", "feature_key").find({ pr_key: parsed.prKey })) {
        fenceKeys.push(f.feature_key == null ? null : String(f.feature_key), f.process_key == null ? null : String(f.process_key));
      }
    }
    await withLockFence(data, existing ? parsed.repo : null, fenceKeys, async () => {
      entered = true;
      try {
        if (existing) {
          // ATOMIC REOPEN (Copilot review of #819): reset the row to the fresh run's shape AND publish the
          // new run identity (`process_key`) in a SINGLE write, so the row never presents as `converging`
          // round 1 while still owned by the OLD instance. A delayed old-run straggler is therefore never
          // accepted as the current owner of a row that already belongs to the fresh run.
          const reopenRow: Partial<PullRequest> = {
            status: "converging",
            current_round: 1,
            url: parsed.url,
            // Coalesce to the key so `pull_requests.title` stays non-blank for the title-led grids
            // (issue #248): a fresh fetch wins, else the prior title, else the `owner/repo#N` key.
            // A blank/whitespace title counts as missing (matches the 036 backfill), so an empty
            // external title never lands as an unlabeled row.
            title: coalesceTitle(title, existing.title, parsed.prKey),
            waiting_since: null,
            last_review_id: null,
            last_nudge_at: null,
            // Clear the no-progress head baseline: it is scoped to the PRIOR convergence run, and a fresh
            // run at round 1 must compare its first addressed round against a clean slate. Leaving a stale
            // `last_round_head` lets a resubmission whose branch changed read `currentHead !== previousHead`
            // on its first husked round, mis-route it as progress, and bypass the bounded husk retry (#786).
            last_round_head: null,
            // Clear the attempt watermark too: it is scoped to the prior convergence run's `review-round`
            // instances (Copilot #789). A fresh run mints new, higher-keyed instances so a carried-over
            // watermark would still be below them, but clearing keeps the per-run husk-correlation state
            // unambiguous and self-contained.
            last_progress_agent_watermark: null,
            // Clear the at-least-once REPLAY stamp too (Copilot PR #789). The idempotency guard replays a
            // recorded outcome whenever a redelivered job key matches this row; if the stamp survived a
            // re-open, an OLD `pr.progress-check` delivery redelivered after the NEW convergence instance
            // starts would still match its job key here and replay a stale escalation/progress effect into
            // the fresh run. Clearing it makes the new run treat any such straggler as an unknown key (a
            // normal, freshly-computed decision) rather than replaying the prior run's outcome.
            last_progress_job_key: null,
            last_progress_result: null,
            // Clear the run-scoped churn-reset watermark (issue #870): it names a round number in the
            // PRIOR convergence run's numbering. A fresh run restarts at round 1, so a carried-over
            // watermark could drop the new run's early rounds from the churn window (or, after the new
            // run passes that number, silently expire). Reset it so the new run's churn clock starts clean.
            churn_escalated_round: null,
            // Run-scoped termination provenance (issue #943): a prior run's cancel reason must not mask a
            // later orphaning of THIS run in `/status`.
            termination_reason: null,
            termination_process_key: null,
            // The operator Dismiss is run-scoped too (PR #944 review): a dismissal of the PRIOR run must not
            // count as acknowledging a later unexplained termination of THIS run.
            acknowledged_at: null,
            outcome: null,
            converged_at: null,
            merged_at: null,
            abandon_token: abandonToken,
            root_request_key: effectiveRoot,
            // Record the opt-in on the row (the durable source the steward's eligibility reads) so a
            // fresh run's flag is authoritative even across a reopen (issue #889).
            auto_resolve_escalations: autoResolveEscalations ? 1 : 0,
            // Merge-policy projection (issue #947): run-scoped like every other field in this reset —
            // the fresh run's intent wins, and the approval state mirrors the fresh loop's `humanApproval` seed.
            // An INTERNAL handoff (`handingBack`, e.g. `pr.reconverge`) carries the run's durable operator
            // hold (issue #1140): a `merge_requested = 0` the operator stamped must not be reset to 1 by the
            // handoff's stale `autoMerge=true` — only an explicit operator request restores it.
            // Keyed on `handoffFrom` (an internal caller), NOT `handingBack` (PR #1314 review): a keyless
            // handoff retry (first attempt wrote `process_key = null`) is no longer owner-matched, yet it is
            // still the internal handoff carrying the stale `autoMerge=true`. `isContinuation` also covers
            // the keyless POLLER recovery (`PERSISTED_MAX_ROUNDS`, null `handoffFrom`) — PR #1314 review.
            merge_requested: isContinuation && existing?.merge_requested === 0 ? 0 : mergeIntent ? 1 : 0,
            merge_human_approval: gated ? 1 : 0,
            // The SUBMITTED setting is the RUN's, not this call's: an internal merge->convergence handoff
            // (`handingBack`) passes `humanApproval=false` because the gate was already decided, so it must
            // keep the stamp the run was submitted with (else `/run` reports approval as disabled).
            human_approval_submitted: handingBack ? (existing?.human_approval_submitted ?? null) : humanApproval ? 1 : 0,
            // The run's round budget (issue #1088): run-scoped, the fresh run's (clamped) budget wins.
            max_rounds: clampRounds(maxRounds, MAX_ROUNDS),
            // Operator-steering projection (issue #956): run-scoped too — the fresh run's steering wins.
            custom_instructions: instructions != null ? 1 : 0,
            custom_instructions_text: instructions,
            // Publish the fresh run's identity in the SAME write as the status flip (may be null if the
            // instance could not be created — a phantom row a retry re-enrolls, as on first submit).
            process_key: processKey,
            // Nudge markers (head/toggle) carry over unchanged. The close+reopen intent is keyed by PR in
            // `pr_close_intents` (issue #1782), so replacing the owner never moves, clears or restores it.
            updated_at: ts,
          };
          // Issue #1319 (PR #1331 review): the reopen write and the lock rebind commit in ONE transaction.
          // Two separate writes left a crash window after `process_key` advanced but before the rebind, where
          // the replaced run's lock sat under an old process key no row resolves (`unknown` forever).
          // Rebind the replaced run's lock row from the old process key to the stable PR key in the SAME
          // tx, so no observer (or restart) ever sees one write without the other.
          // Read the PRE-reopen key from the snapshot: `existing` may be a live reference the write mutated.
          const priorKey = prior?.process_key ? String(prior.process_key) : null;
          // `table.update` runs on the same synchronous SQLite handle, so inside this tx it commits (or rolls
          // back) together with the rebind.
          await serialTx(data.open(), async (q) => {
            // Snapshot the rows the rebind moves, so a failed handoff restores each lock to its ORIGINAL
            // identity (issue #1366) instead of rekeying every PR-keyed hold onto the old process key.
            // A lock row may have appeared in another repo while `createInstance` awaited the engine (PR
            // #1613 review): never snapshot/rebind a row whose repo mutex is not held — fail BEFORE any
            // write (the catch cancels the new instance) so the outermost lock set re-takes the widened set.
            if (priorKey) await assertRepoLocksHeldIn(q, [priorKey, parsed.prKey, processKey ?? null]);
            if (priorKey) lockSnapshot = await snapshotLockRowsIn(q, [priorKey, parsed.prKey]);
            // Snapshot the replaced run's adjudications BEFORE the reset (PR #1809 review): a failure AFTER this
            // tx commits restores the prior owner, and must restore that owner's saved rulings with it.
            adjudicationSnapshot = (await data.table<Record<string, unknown>>("pr_adjudications", "id").find({ pr_key: parsed.prKey })).map((r) => ({ ...r }));
            await table.update(parsed.prKey, reopenRow);
            // PR #1809 review: clear the replaced run's adjudications in the SAME tx, right after it publishes the new
            // owner, so a crash between the two writes can never let the fresh run reuse an old approval.
            await resetAdjudications(data, parsed.prKey); // same synchronous handle → joins this tx
            if (priorKey) await rebindRepoLocksIn(q, priorKey, parsed.prKey, processKey ?? null);
          });
          // Set only AFTER the tx commits (PR #1809 review): a failed tx wrote nothing (it rolled back), so the
          // catch must not restore a stale snapshot over a concurrent writer (e.g. an abandon that won the queue).
          reopened = true;
          if (priorKey) rebound = true;
          await recordAutoResolveEscalationsSource(data, `pr:${parsed.prKey}`, autoResolve.source);
          // Issue #1222: a fresh loop on a PR recorded `merged` resets the terminal row. The reopen above
          // cleared `merged_at`, but a `merges` `merged` audit row would still pin `derived_status = merged`
          // (landed wins) for the whole live run, so retract it when GitHub confirms the PR is still open.
          // Only on a FRESH, bounded GitHub read that confirms OPEN: a public submit can restart a PR that
          // genuinely merged, and an unreadable state must never erase a valid landing from merge history.
          // The GitHub read is only paid when the PR actually carries a `merged` audit signal to retract.
          // The landed-state revision is captured BEFORE the GitHub read; the retraction aborts if a real
          // merge was recorded concurrently (a stale OPEN must never erase a newer landing).
          // Any prior landing signal counts — a `merges` audit row, the prior row's `merged` status /
          // `merged_at`, or a linked feature run still `merged` — so a feature-only false landing is repaired too.
          // An unknown GitHub read leaves the signals in place for the poller's self-heal (it selects them).
          const landedAudit = await data.table("merges", "id").find({ pr_key: parsed.prKey, outcome: "merged" });
          const landedFeature = await data.table("feature_runs", "feature_key").find({ pr_key: parsed.prKey, status: "merged" });
          const priorLanded = existing.status === "merged" || existing.merged_at != null;
          const revision =
            landedAudit.length > 0 || landedFeature.length > 0 || priorLanded ? await landedRevision(data, parsed.prKey) : undefined;
          if (revision !== undefined && (await lookupMissingPr(parsed.repo, parsed.number, process.env.GITHUB_TOKEN ?? "")) === "open") {
            await retractFalseMerge(data, parsed.prKey, "a new convergence loop started on the PR (issue #1222)", "converging", revision);
          }
        } else if (processKey != null) {
          // First submit: the row was INSERTED keyless before `createInstance` (the phantom-row pattern,
          // #704/#497); publish its `process_key` now that the instance exists.
          // Through the process-wide queue (PR #1791 review): an unqueued publish could land between an
          // owner-bound abandon's null-owner check and its terminal writes, so the abandon would retire this
          // newly enrolled run and its tasks. Serialised, the abandon wins wholly before (→ the row is already
          // `abandoned`: refuse to enrol onto it, and the catch below cancels the new instance) or wholly after
          // (→ its null-owner expectation no longer matches and it writes nothing).
          await serialTx(data.open(), async () => {
            const row = await table.get(parsed.prKey);
            if (row?.status === ABANDONED_STATUS) {
              throw new Error(`submitPr: ${parsed.prKey} was abandoned (closed on GitHub) before its run could enrol`);
            }
            await table.update(parsed.prKey, { process_key: processKey });
          });
        }
        // The fresh instance's `lock-acquire` is fenced on this PR's published `process_key` (issue #1316
        // review), so an acquire that ran before the publish was refused: wake it to re-acquire now instead
        // of on its re-check timer. Purely a wake-up (the acquire re-runs the fence); a lost publish only delays.
        if (processKey != null) await wakeLockWaiter(engine, parsed.prKey);
        // A (re)submitted run never inherits an earlier run's assessment wait (issue #1176): retire any
        // 'awaiting' row the new instance does not own (the per-head escalation record is kept).
        retireAssessmentWait(data, parsed.prKey, processKey == null ? null : String(processKey));
        // Invalidate this PR's durable adjudication memory for the fresh run (issue #806, Copilot review) —
        // deferred to HERE, after `process_key` is advanced to the new instance above, so the reset happens
        // UNDER the new run identity. On reopen (`existing`), any delayed old-instance answer job is now
        // rejected by the worker's staleness gate (its `processInstanceKey` no longer matches the advanced
        // `process_key`), so it cannot reinsert a stale adjudication after the reset; and the worker reads
        // `process_key` as late as possible so it observes this advance. The insert-if-absent record then
        // re-learns the operator's new answer for the new run. The wipe is a SINGLE atomic `DELETE`
        // (`resetAdjudications`), never a row-by-row loop, so a crash mid-reset cannot leave a partially
        // cleared memory (Copilot review of #806).
        if (existing) {
          await resetAdjudications(data, parsed.prKey);
        }
      } catch (err) {
        // Restore the prior row (#941 review): the atomic reopen already advanced `process_key` to the
        // instance we are about to cancel. Leaving that cancelled key on the row would make a dead run its
        // "owner" — once tracking derives `abandoned`, a retried merge-loop hand-off would be fenced as
        // stale (settled row) and the merge loop would end with no live convergence owner. Restoring the
        // pre-reopen shape (owner key + status) keeps the retry the owning hand-off, and a public retry
        // still sees the old terminal row as resubmittable.
        if (reopened && prior) {
          try {
            // Through the process-wide queue (PR #1791 review): an unqueued restore could re-point
            // `process_key` between an owner-bound abandon's ownership check and its terminal writes (or
            // join, and roll back with, that abandon's open transaction on the shared connection).
            const restoreRow = { ...prior, updated_at: now() };
            const savedRulings = adjudicationSnapshot ?? [];
            const savedLocks = rebound ? lockSnapshot : null;
            // ONE transaction for the PR row, its rulings and its locks (issue #1890), and only while the
            // row still matches what the reopen wrote: a concurrent writer (e.g. the wave poller abandoning
            // the PR, which also abandons its plan tasks) that committed after the reopen must win — restoring
            // the old owner over it would revive a run whose tasks are already abandoned.
            await serialTx(data.open(), async (q) => {
              const cur = await table.get(parsed.prKey);
              const stillOurs = cur != null && String(cur.process_key ?? "") === String(processKey ?? "") && cur.status !== ABANDONED_STATUS && cur.status !== "merged";
              if (!stillOurs) {
                console.warn(`[submit] ${parsed.prKey} rollback-restore skipped: the row changed after the reopen (status ${cur?.status ?? "missing"})`);
                return;
              }
              await table.update(parsed.prKey, restoreRow);
              // Restore the prior owner's adjudications with its ownership (PR #1809 review), keeping any
              // revocation recorded while the reopen had them deleted (issue #1890).
              await restoreAdjudications(data, parsed.prKey, savedRulings, q);
              // The restored row carries the OLD process key again, so the lock must follow it back —
              // left PR-keyed on a terminal row, the next poll would release the old owner's lock.
              if (savedLocks) await restoreLockRowsIn(q, savedLocks);
            });
          } catch (restoreErr) {
            console.warn(`[submit] ${parsed.prKey} rollback-restore failed: ${restoreErr}`);
          }
        }
        throw nonRetryableUnlessRolledBack(err, await rollbackInstance(), parsed.prKey);
      }
    });
  } catch (err) {
    // Fence entry (the identity lookup or the revision bump) failed BEFORE the callback ran: nothing
    // was written, but the new instance is live — cancel it so a retry cannot start a second run.
    if (!entered) await rollbackInstance();
    throw err;
  }
  return { prKey: parsed.prKey, processKey, effective: deriveEffectiveSettings(seeded) };
}

/** The conflict-strategy process variables (issue #1537) seeded onto the convergence and merge-loop
 * instances: the strategy itself plus the prompt brief the branch-updating agents' `appendPrompt`
 * carries. Detection reads the base branch's rules once at seed time; it never throws. */
export async function conflictStrategyVars(
  repo: string,
  baseRef: string | null,
  deps: Partial<ConflictStrategyDeps> = {},
): Promise<{ conflictStrategy: ConflictStrategy; conflictStrategyBrief: string }> {
  const token = process.env.GITHUB_TOKEN ?? "";
  const { strategy, source } = await resolveConflictStrategy(repo, baseRef, {
    requiresLinearHistory: deps.requiresLinearHistory ?? ((r, b) => fetchBaseRequiresLinearHistory(r, b, token)),
    ...(deps.env ? { env: deps.env } : {}),
  });
  console.log(`[conflict-strategy] ${repo}: ${strategy} (${source})`);
  return { conflictStrategy: strategy, conflictStrategyBrief: renderConflictStrategyBrief(strategy) };
}

/** Start the merge-loop for a converged PR (called by the `pr.finalize` worker when AUTO_MERGE
 * is on). Carries the same PR identity + the converged round so the merge stage can escalate
 * with a round number. Idempotent-ish: the caller only invokes this once per convergence. */
export type MergeStartInput = { repo: string; number: number; url: string; prKey: string; round: number };

/** The merge-loop start, prepared OUTSIDE every lock (issue #1366): the GitHub head read and the
 *  row/world reads are unbounded I/O that must never run under the repo mutex. */
export interface MergeStartPrep {
  pr: MergeStartInput;
  /** Create the merge-loop instance from the prepared seed — invoked UNDER the repo mutex. */
  create: (createTag?: string) => Promise<{ processInstanceKey?: string | null }>;
}

/** Row fields a caller commits ATOMICALLY with the ownership handoff (PR #1613 review): finalize's
 *  `waiting_deps` bookkeeping lands in the same write as the new owner, so a redelivered job can never
 *  find the successor installed while the row is still `converging` (which no pass would repair). */
export type MergeHandoffFields = Partial<Pick<PullRequest, "status" | "current_round" | "outcome" | "converged_at">>;

/** Raised (inside the ownership transaction) when the caller's `fence` reports that the facts the
 *  handoff was decided on moved while the instance was being created (issue #1821 review): the
 *  transaction commits nothing and the created successor is rolled back like any failed handoff. */
export class MergeHandoffFencedError extends Error {
  constructor(prKey: string) {
    super(`merge handoff for ${prKey} fenced: its decision inputs changed during the handoff`);
    this.name = "MergeHandoffFencedError";
  }
}

/** A last re-check run INSIDE the ownership transaction (serialised with every other DB writer):
 *  resolve `true` to abort the handoff with {@link MergeHandoffFencedError}. */
export type MergeHandoffFence = () => Promise<boolean>;

export async function startMerge(
  data: DataLayer,
  engine: EngineClient,
  pr: MergeStartInput,
  prep?: MergeStartPrep,
  handoffFields?: MergeHandoffFields,
  fence?: MergeHandoffFence,
) {
  return commitMergeStart(data, engine, prep ?? (await prepareMergeStart(data, engine, pr)), handoffFields, fence);
}

/** Whether a failed `createInstance` is a CONFIRMED rejection (PR #1613 review, issue #1963): a definite
 *  4xx refusal, or the engine's explicit backpressure / disk-pressure refusal (`RESOURCE_EXHAUSTED`, see
 *  {@link classifyCreateFailure}). A transport error, a timeout or an unexplained 5xx may arrive AFTER
 *  the engine committed the instance, so it is ambiguous — fail closed. Exported for tests. */
export function isConfirmedCreateRejection(err: unknown): boolean {
  return classifyCreateFailure(err) !== "ambiguous";
}

export async function prepareMergeStart(data: DataLayer, engine: EngineClient, pr: MergeStartInput): Promise<MergeStartPrep> {
  // Issue #1369: check `prKey` when the merge loop starts — every merge-loop wait correlates on it,
  // so a null/blank key would only surface later as a persist NOT NULL or a correlation incident.
  // Fail fast here with an error that names the run, before any persist or correlation.
  if (isMissing(pr.prKey)) {
    throw new MissingRequiredVariableError(
      `startMerge(${pr.repo}#${pr.number}, round ${pr.round})`,
      "prKey",
      pr.prKey,
    );
  }
  // Cooperative abandon check (#76): reuse the token minted at submit so the merge agents
  // (fix-ci, rebase) share the PR's abandon URL; mint one if an older row predates the column.
  const existing = await prs(data).get(pr.prKey);
  const prepToken = existing?.abandon_token ?? mintAbandonToken();
  // Persisted only at CREATE time, under the repo mutex after the caller's ownership check (issue #1366
  // review): preparation runs outside every lock and must stay side-effect-free, or a stale run could
  // overwrite a replacement run's freshly seeded token.
  // Lineage (issue #245): the origin identity was persisted on the PR row at submit; carry it onto
  // the merge instance too so the merge stage stays stitched to the originating request. A
  // self-rooted PR carries its own `pr_key`; `?? null` only tolerates a legacy row predating the
  // column.
  // Read at CREATE time, under the commit mutex (issue #1366 review): `submitPr` can adopt the owner
  // into an epic (re-rooting it) while preparation awaits GitHub, so a prep-time capture goes stale.
  const fallbackRootRequestKey = existing?.root_request_key ?? null;
  // Operator steering (issue #956 review): re-seed the merge-loop instance with the run's durable
  // custom instructions. The convergence instance's own copy dies with it at the merge handoff, and
  // the merge stage's `pr.reconverge` re-entry is one of the paths that must not drop the steering —
  // carrying it here keeps the merge-stage agents (and any reconverge fallback) steered.
  const customInstructions =
    typeof existing?.custom_instructions_text === "string" && existing.custom_instructions_text.trim() !== ""
      ? existing.custom_instructions_text.trim()
      : null;
  // Per-run agent SLA (issue #1160): re-seed the budget the PR was submitted with (the merge-loop's
  // fix-ci / rebase boundaries are armed off it); a PR predating #1160 falls back to the default.
  const agentSla = (await getRunAgentSla(data, pr.prKey)) ?? { timeout: AGENT_SLA_TIMEOUT, source: "default" };
  // Resolve the PR head branch so the merge agents (fix-ci, rebase) get an isolated clone checked
  // out on it (same host-git provisioning path as review-round). Best-effort: an unresolved head
  // means the envelope is omitted and the agent falls back to the worker's launch dir.
  const token = process.env.GITHUB_TOKEN ?? "";
  let head: Awaited<ReturnType<typeof fetchPrHead>> = null;
  try {
    head = await fetchPrHead(pr.repo, pr.number, token);
  } catch (err) {
    console.warn(`[startMerge] ${pr.prKey} head branch fetch: ${err}`);
  }
  const headRef = head?.headRef ?? null;
  const baseRef = head?.baseRef ?? null;
  if (!headRef) {
    console.warn(`[startMerge] ${pr.prKey} head branch unresolved — merge-agent workspace won't be provisioned`);
  }
  // World-restore (issue #324): the merge stage runs on the same durable working tree; carry the
  // last push-checkpoint so a replacement fix-ci/rebase activation reconstructs the exact SHA. GATED
  // (issue #325, Slice 5/5) on the fleet advertising `durable-resume` — otherwise null, so the merge
  // agents redrive from scratch (graceful degradation).
  const worldSha = await worldRestoreSha(data, pr.prKey);
  // Issue #1441: a fork PR's fix-ci/rebase agents clone (and push to) the fork's head branch; fails
  // closed for a fork the loop can no longer push to.
  const cloneRepo = mergeAgentCloneRepo(pr.repo, pr.number, head);
  const conflict = await conflictStrategyVars(pr.repo, baseRef);
  return {
    pr,
    create: async (createTag?: string) => {
      // Read at creation, so a change made while the merge was prepared still counts.
      const priority = (await getRunPriority(data, pr.prKey))?.priority ?? DEFAULT_PRIORITY;
      const createRow = await prs(data).get(pr.prKey);
      const rootRequestKey = createRow?.root_request_key ?? fallbackRootRequestKey;
      const runToken = createRow?.abandon_token ?? prepToken;
      if (!createRow?.abandon_token) await prs(data).update(pr.prKey, { abandon_token: runToken, updated_at: now() });
      // Issue #1189: the merge stage continues the PR's submission — seed the recorded ownership so
      // merge escalations stay assigned to the submitter and offered to the repo's team.
      // Scoped to the predecessor convergence instance (issue #1189 review): a stale row from another launch reads as unknown.
      const owner = recordedOwnership(data, { kind: "pr", subjectKey: pr.prKey, processKey: createRow?.process_key != null ? String(createRow.process_key) : null }, pr.repo);
      const abUrl = abandonUrl(runToken);
      return engine.createInstance({
        processDefinitionId: MERGE_PROCESS_ID,
        variables: {
      repo: pr.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prKey: pr.prKey,
      round: pr.round,
      ciFixRound: 0,
      ciFixMax: MAX_CI_FIX_ROUNDS,
      rebaseRound: 0,
      rebaseMax: MAX_REBASE_ROUNDS,
      // Per-repo conflict strategy (issue #1537): handed to the rebase / fix-ci agents, never chosen by them.
      conflictStrategy: conflict.conflictStrategy,
      conflictStrategyBrief: conflict.conflictStrategyBrief,
      mergeRetryRound: 0,
      mergeRetryMax: MAX_MERGE_RETRIES,
      agentSlaTimeout: agentSla.timeout,
      agentSlaSource: agentSla.source,
      priority,
      landedWaitTimeout: MERGE_LANDED_WAIT_TIMEOUT,
      mergeableWaitTimeout: MERGEABLE_WAIT_TIMEOUT,
      depsWaitTimeout: DEPS_WAIT_TIMEOUT,
      mergeableRepollInterval: MERGEABLE_REPOLL_INTERVAL,
      mergeStallRounds: 0,
      mergeStallMax: MAX_MERGE_STALL_ROUNDS,
      // Defined from the start (PR #1137 review): the FIRST dependency-wait timeout reaches
      // `record-merge-answer`, whose output mappings read `mergeState`, before any probe has set it —
      // an undefined variable there raises an incident instead of resuming on `retry`.
      mergeState: null,
      // Pending-checks clock (issue #1215): the probe tracks the head it last saw and when its checks
      // were first seen pending; both reset when the head moves.
      checksPendingTimeout: CHECKS_PENDING_TIMEOUT,
      stallHead: null,
      checksPendingSince: null,
      stallRoundsNext: null,
      // Head-current review request budget (issue #939): see REVIEW_REQUEST_WAIT.
      reviewRequestRound: 0,
      reviewRequestMax: MAX_REVIEW_REQUESTS,
      reviewRequestWait: REVIEW_REQUEST_WAIT,
      reviewRequest: null,
      // The head the backstop found unreviewed (issue #1034) — named in the review escalation question.
      reviewHead: null,
      // Lineage (issue #245): thread the origin identity onto the merge instance (see startMerge).
      rootRequestKey,
      submittedBy: owner.submittedBy,
      escalationAssignee: owner.escalationAssignee,
      escalationCandidateGroup: owner.escalationCandidateGroup,
      // Operator steering (issue #956 review): the run's durable custom instructions, so the merge
      // stage's agents and a `pr.reconverge` re-entry keep the steering the convergence loop ran with.
      customInstructions,
      // Merge policy (issue #936): a merge loop only starts for a requested, approved merge. Seeding
      // the policy triple keeps it in /status's batched reads (no per-instance probes). Inert here —
      // the merge-loop process reads none of them.
      autoMerge: true,
      convergeOnly: false,
      humanApproval: false,
      abandonUrl: abUrl,
      abandonBrief: renderAbandonBrief(abUrl),
      // Host-git provisioning (c8ctl): same repository envelope as the convergence loop, so the
      // fix-ci/rebase agents operate on an isolated checkout of the PR head branch. `headRef` is
      // passed as `branch.create` (5th arg) so the harness commits/pushes to the PR head branch
      // instead of cutting a `nano/agent-work/*` fallback (jwulf/c8ctl-plugin-nano#231); see submitPr.
      ...repoEnvelopeVars(pr.repo, headRef, baseRef, worldSha, headRef, cloneRepo),
      // Issue #1963: the unique tag of this create, so an ambiguous create is found (or proven absent).
      ...(createTag !== undefined ? { [MERGE_CREATE_TAG_VARIABLE]: createTag } : {}),
        },
      });
    },
  };
}

/** A {@link RepoLockSetWidenedError} asks the outermost lock set to RE-RUN the critical section, which
 *  creates another instance (PR #1613 review). That is only safe once the first instance's rollback is
 *  CONFIRMED: with the cancel failed it may still be live under the same PR correlation key, so a retry
 *  would run two owners. An unconfirmed rollback therefore turns the widening into a plain,
 *  non-retryable error; every other error passes through unchanged. Exported for tests. */
export function nonRetryableUnlessRolledBack(err: unknown, rolledBack: boolean, prKey: string): unknown {
  if (rolledBack || !(err instanceof RepoLockSetWidenedError)) return err;
  return new Error(`${prKey}: lock set widened but the new instance's rollback-cancel failed; not retrying (${err.message})`, { cause: err });
}

/** A merge handoff failed AND the new merge-loop instance's rollback-cancel did not land (PR #1613
 *  review), or an earlier such instance is still awaiting its durable cancel. The successor may still be
 *  running, so callers must NOT treat the PR as terminal (no `converged` bookkeeping, no lock release)
 *  and must not start another instance: they fail and retry once the poller's retirement pass
 *  (`retryPendingRollbacks`, keyed on the durable `rollback_pending_key`) confirms the cleanup. */
export class MergeRollbackUnconfirmedError extends Error {
  readonly successorKey: string;
  /** Retry-later (issue #1963): the poller resolves the pending rollback on its own, so a job that
   *  rethrows this waits for it with back-off instead of spending retries into an incident. */
  readonly backoffMs = ENGINE_BACKPRESSURE_BACKOFF_MS;
  constructor(prKey: string, successorKey: string, detail: string, options?: { cause?: unknown }) {
    super(`${prKey}: merge-loop instance ${successorKey} ${detail}`, options);
    this.name = "MergeRollbackUnconfirmedError";
    this.successorKey = successorKey;
  }
}

/** The `rollback_pending_key` sentinel written before the engine create (PR #1613 review): an instance
 *  may exist but its key is unknown, so nothing can cancel it automatically — it blocks further merge
 *  starts until an operator confirms the cleanup. */
export const ROLLBACK_PENDING_CREATING = "creating";

/** The process variable carrying a merge-loop create's unique tag (issue #1963). */
export const MERGE_CREATE_TAG_VARIABLE = "mergeCreateTag";

/** The tagged creation intent: `creating:<tag>:<epoch ms>` (issue #1963). The poller searches the
 *  engine for the tag, adopts/cancels a found instance and clears an intent whose instance stays absent
 *  past `CREATE_TAG_SETTLE_MS` (app/engineCreate.ts). A bare legacy `creating` carries neither. */
export function creatingIntent(tag: string, at: number): string {
  return `${ROLLBACK_PENDING_CREATING}:${tag}:${at}`;
}

/** Parse a creation intent; `null` when `value` names a created instance key instead. */
export function parseCreatingIntent(value: string): { tag: string | null; at: number | null } | null {
  if (value === ROLLBACK_PENDING_CREATING) return { tag: null, at: null };
  const m = /^creating:([^:]+):(\d+)$/.exec(value);
  return m ? { tag: m[1], at: Number(m[2]) } : null;
}

/** Clear a resolved creation intent, fenced on its value(s) IN the UPDATE predicate (PR #1613 review):
 *  the compare and the clear are ONE atomic statement, so a delayed caller holding a stale value can
 *  never wipe a newer intent written in between. Best-effort: a failed clear only leaves the PR blocked
 *  (fail closed), never untracked. */
export async function clearRollbackPending(data: DataLayer, prKey: string, ...values: string[]): Promise<void> {
  if (values.length === 0) return;
  try {
    await data
      .open()
      .exec(
        `UPDATE "pull_requests" SET "rollback_pending_key" = NULL, "updated_at" = ? WHERE "pr_key" = ? AND "rollback_pending_key" IN (${values.map(() => "?").join(",")})`,
        [now(), prKey, ...values],
      );
  } catch (err) {
    console.error(`[merge] ${prKey}: clear rollback-pending ${values.join("/")} failed: ${err}`);
  }
}

/** Create the merge-loop instance and hand the PR's ownership (and lock binding) to it. The repo mutex
 *  is held across the instance creation, the ownership transaction AND the rollback (issue #1366): the
 *  lock reconciler can never release the old owner's exclusive hold and grant a waiter while the
 *  successor is being created, only to have the rebind then skip the released row. */
async function commitMergeStart(data: DataLayer, engine: EngineClient, prep: MergeStartPrep, handoffFields?: MergeHandoffFields, fence?: MergeHandoffFence) {
  const pr = prep.pr;
  // Every repo a lock row keyed by the PR or its current owner lives in (issue #1366 review): the
  // rebind moves rows across repos, so all those mutexes are held (sorted) across the creation.
  const affectedKeys = async () => {
    const row = await prs(data).get(pr.prKey);
    return [pr.prKey, row?.process_key != null ? String(row.process_key) : null];
  };
  return withRepoLocksOf(data, pr.repo, affectedKeys, () => withRunStart([pr.prKey], async () => {
  // An earlier attempt's successor whose rollback-cancel failed is durably pending retirement (PR #1613
  // review): never create ANOTHER instance until the poller confirms that one is gone.
  const pendingRow = await prs(data).get(pr.prKey);
  const pending = pendingRow?.rollback_pending_key;
  if (pending != null && pending !== "") {
    throw new MergeRollbackUnconfirmedError(pr.prKey, String(pending), "is still pending rollback; not starting another merge loop");
  }
  // Persist the recoverable intent BEFORE creating the instance (PR #1613 review): if every later write
  // fails, the sentinel still blocks further starts instead of leaving a live successor untracked. It
  // names the create's unique tag (issue #1963) so the poller resolves an ambiguous create on its own.
  const createTag = newCreateTag();
  const intent = creatingIntent(createTag, Date.now());
  await prs(data).update(pr.prKey, { rollback_pending_key: intent, updated_at: now() });
  let processInstanceKey: string | null | undefined;
  // The convergence instance the merge loop succeeds: the attribution rebinds only from it.
  let predecessorKey: string | null = null;
  try {
    ({ processInstanceKey } = await prep.create(createTag));
  } catch (err) {
    const kind = classifyCreateFailure(err);
    console.error(`[merge] ${pr.prKey}: merge-loop create failed (${kind}): ${describeCreateFailure(err)}`);
    // Only a CONFIRMED refusal voids the intent (PR #1613 review): an ambiguous failure (transport, timeout,
    // 5xx) can follow an engine-side commit, so the tagged intent stays and blocks every later start until
    // the poller's `retryPendingRollbacks` finds the tagged instance or proves it absent (issue #1963).
    if (kind !== "ambiguous") {
      await clearRollbackPending(data, pr.prKey, intent);
      // Backpressure / disk pressure (issue #1963): nothing was created — retry later, spending no retry.
      if (kind === "refused-backpressure") throw new EngineBackpressureError(`${pr.prKey}: merge-loop create`, { cause: err });
      throw err;
    }
    throw new MergeRollbackUnconfirmedError(pr.prKey, intent, "creation failed ambiguously; it may exist untracked", { cause: err });
  }
  if (processInstanceKey == null) await clearRollbackPending(data, pr.prKey, intent);
  if (processInstanceKey != null) {
    // Name the created instance on the intent so the poller can cancel it if nothing below confirms it.
    try {
      await prs(data).update(pr.prKey, { rollback_pending_key: String(processInstanceKey), updated_at: now() });
    } catch (err) {
      console.error(`[merge] ${pr.prKey} record created ${processInstanceKey} on rollback intent failed: ${err}`);
    }
    // A repo lock keyed by the convergence loop's process key would become unresolvable once the key
    // is re-pointed at the merge loop: rebind it to the stable PR identity first (#1319).
    // A failed handoff must not leave an untracked merge instance running (PR #1331 review): the
    // caller marks the PR `converged`, so reconciliation would release its lock under it. Cancel it.
    try {
      // The rebind and the owner update commit in ONE transaction under the repo mutex (PR #1331
      // review): reconciliation (which decides each repo under the same mutex) can never observe the
      // successor-bound hold with the old, terminated owner still on the PR row.
      await serialTx(data.open(), async (q) => {
      // The caller's decision fence (issue #1821 review), re-checked under the DB queue so no
      // concurrent writer (e.g. a ruling revert) can land between this check and the owner commit.
      if (fence !== undefined && (await fence())) throw new MergeHandoffFencedError(pr.prKey);
      const priorRow = await prs(data).get(pr.prKey);
      const prior = priorRow?.process_key;
      predecessorKey = prior != null ? String(prior) : null;
      // A lock row may have appeared in another repo while `prep.create()` awaited the engine (PR #1613
      // review): never rebind a row whose repo mutex is not held — fail (rolling the instance back) so
      // the outermost lock set re-takes the widened set and retries.
      await assertRepoLocksHeldIn(q, [pr.prKey, prior != null ? String(prior) : null, String(processInstanceKey)]);
      if (prior) await rebindRepoLocksIn(q, String(prior), pr.prKey, String(processInstanceKey));
      await prs(data).update(pr.prKey, {
        process_key: String(processInstanceKey),
        // Merge-policy projection (issue #947): a merge loop only starts for a requested, approved
        // merge (`pr.finalize`'s gate), so the merge-stage policy is known here — stamp it and the
        // merge stage of `/status` never pays an engine read either. A DURABLE operator hold (issue #1140:
        // `merge_requested = 0` carried across an internal reconverge handoff) survives this restart —
        // only an explicit operator `autoMerge=true` resubmit releases it.
        merge_requested: priorRow?.merge_requested === 0 ? 0 : 1,
        merge_human_approval: 0,
        // Published: the instance owns the row, so the creation intent is resolved in the same commit.
        rollback_pending_key: null,
        ...handoffFields,
        updated_at: now(),
      });
      });
    } catch (err) {
      let rolledBack = true;
      try {
        await engine.cancelInstance({ processInstanceKey: String(processInstanceKey) });
      } catch (cancelErr) {
        rolledBack = false;
        console.warn(`[merge] ${pr.prKey} rollback-cancel of ${processInstanceKey} failed: ${cancelErr}`);
      }
      if (!rolledBack) {
        // The intent (written before the create, keyed above) keeps the possibly-live successor tracked:
        // the poller's `retryPendingRollbacks` cancels it and no retry creates a second one. Surface a
        // distinct error so the caller never ends the PR as terminal.
        try {
          await prs(data).update(pr.prKey, { rollback_pending_key: String(processInstanceKey), updated_at: now() });
        } catch (persistErr) {
          console.error(`[merge] ${pr.prKey} re-persist rollback-pending ${processInstanceKey} failed (intent still blocks): ${persistErr}`);
        }
        throw new MergeRollbackUnconfirmedError(pr.prKey, String(processInstanceKey), "could not be rolled back after a failed handoff", { cause: err });
      }
      // Confirmed cleanup: clear this attempt's intent whether it was named or (a failed key write above)
      // is still the unnamed `creating` sentinel — still under the repo locks (PR #1613 review).
      await clearRollbackPending(data, pr.prKey, String(processInstanceKey), intent);
      throw err;
    }
  }
  // Issue #1189: the attribution follows the PR's live owner across the handoff (the same submission).
  if (processInstanceKey != null) await rebindSubmitter(data, { kind: "pr", subjectKey: pr.prKey, processKey: predecessorKey }, String(processInstanceKey));
  return { prKey: pr.prKey, mergeProcessKey: processInstanceKey };
  }), "merge-handoff");
}

/** The effective merge policy for a PR run, surfaced on every `/status` row (issue #916). */
export interface MergePolicy {
  /** The run's merge intent: the canonical positive `autoMerge` process variable when present,
   * else the inverse of the legacy `convergeOnly` variable (in-flight compat), else the historical
   * default `true` when the instance key is unreadable or carries neither. */
  requested: boolean;
  /** The deployment's global `NANO_PR_AUTO_MERGE` switch. */
  enabled: boolean;
  /** `requested && enabled && !humanApproval` — the run merges with no further gate. */
  effective: boolean;
  /** WHY a requested merge will not proceed: the global env switch is off, or a human merge
   * approval is outstanding. Null when the merge is effective or none was requested. The
   * `merge-approval` task clears the loop's `humanApproval` variable on an explicit "approve"
   * (convergence-loop.bpmn), so the blocker lifts as soon as approval is complete — even while
   * the `pr.finalize` handoff is still queued or incidented. */
  blockedBy: "env" | "human-approval" | null;
  /** The timing-guard marker (issue #947): `true` when the policy could not be verified and the row
   *  was served from the historical default instead of blocking the serve (a legacy row — written
   *  before the durable projection existed — whose fallback engine read failed). Rows served from
   *  the `pull_requests` projection always read `false`. */
  stale: boolean;
}

/** The status `/status` reports for a run whose instance is parked on an ACTIVE engine incident
 * (issue #931). Derived at READ time from the mirrored `incident_*` columns — the base `status`
 * workflow transient is never overwritten, so the overlay can never wedge the status machine and
 * lifts the moment the incident clears. */
export const INCIDENT_STATUS = "incident";

/** The incident block every `/status` row carries (issue #931): the ACTIVE engine incident the
 * poller mirrored onto the record, else null. `key` is the engine incidentKey (the handle the
 * `retryIncident` action resolves), `type` the errorType (e.g. `JOB_NO_RETRIES`), `message` the
 * errorMessage, `since` the incident's creationTime. */
export interface StatusIncident {
  key: string;
  type: string | null;
  message: string | null;
  since: string | null;
}

/** Derive the `/status` incident block from a row's mirrored incident columns (issue #931). Null
 * when the row carries no active incident. */
export function statusIncidentFor(row: {
  incident_key: string | null;
  incident_type: string | null;
  incident_message: string | null;
  incident_since: string | null;
}): StatusIncident | null {
  if (!row.incident_key) return null;
  return {
    key: row.incident_key,
    type: row.incident_type ?? null,
    message: row.incident_message ?? null,
    since: row.incident_since ?? null,
  };
}
