// nano-workforce — PR / delivery row projection and tracked-PR read helpers.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { isSettleClaim } from "./deliveredIssue.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { DELIVERY_GRAPH_TERMINAL_STATUSES, deliveryGraphRunsTracking, effectiveDeliveryRunStatus, type TrackedDeliveryGraphRun } from "./deliveryGraphRun.ts";
import { PR_ACTIVE_STATUSES } from "./deliveryPasses.ts";
import { fleetSupportsDurableResume } from "./durableResume.ts";
import { nativeMergeArmed } from "./github.ts";
import { assessmentHeadFromQuestion } from "./humanAssessment.ts";
import { activeStatusesFor, trackingTargetFor } from "./instanceTracking.ts";
import type { NativeArmProbe } from "./mergeAudit.ts";
import { mergeGroupWaitReason } from "./mergeGroupSkew.ts";
import { mergeProtocolWarnings } from "./mergeProtocol.ts";
import { enrollingByRepo, lastPushedSha } from "./overlapOrdering.ts";
import { type OverlapRelation, overlapStatusReason, type PrOverlap, readOverlapsByPr } from "./prOverlap.ts";
import { parsePr } from "./prParse.ts";
import { type AdoptionSnapshot, INCIDENT_STATUS, type MergePolicy, prsTracking, type StatusIncident, statusIncidentFor, type TrackedPullRequest } from "./prSubmit.ts";
import { escalatedWaitReason, REVIEW_WAIT_STATUSES, reviewWaitReason } from "./reviewWait.ts";
import { clampRounds } from "./rounds.ts";
import { AUTO_MERGE, MAX_ROUNDS } from "./serviceConfig.ts";
import { type OpenEscalation, toOpenEscalation, userTasks } from "./userTasks.ts";


/** The GitHub-backed {@link NativeArmProbe} for `prKey` (issue #1140): asked before an expired native
 * merge reservation may be reclaimed. An unparseable key answers unknown (fail closed). */
export function nativeArmProbeFor(prKey: string, token: string): NativeArmProbe {
  return async () => {
    const p = parsePr(prKey);
    return p === null ? null : nativeMergeArmed(p.repo, p.number, token);
  };
}

/** The round budget persisted on a PR row (`max_rounds`, issue #1088), clamped; the default when
 *  absent (no row, or a pre-154 row). The ONE reader handoffs, re-enrolls and `/run` share. */
export function persistedMaxRounds(row: { max_rounds?: number | null } | null | undefined): number {
  const v = row?.max_rounds;
  return typeof v === "number" && v > 0 ? clampRounds(v, MAX_ROUNDS) : MAX_ROUNDS;
}

/** The world-restore SHA to emit into the repo-provisioning envelope for a PR, GATED on the
 * `durable-resume` enrolment (issue #325, ADR 0062 Slice 5/5). Only when the enrolled fleet includes a
 * durable-resume participant (`fleetSupportsDurableResume`) do we hand the harness the last
 * push-checkpoint so a replacement activation RESUMES by reconstructing the exact pushed tree
 * (inverting `git push` → `git fetch && git checkout <sha>`). With no participant the marker is
 * omitted (`null`), so the round redrives from scratch — graceful degradation, exactly as today.
 * Resume is purely additive: gating on the enrolment attribute, not a sequence flow, keeps the
 * engine/C8 job protocol untouched (ADR 0056 boundary). */
export async function worldRestoreSha(data: DataLayer, prKey: string): Promise<string | null> {
  if (!(await fleetSupportsDurableResume(data))) return null;
  return lastPushedSha(data, prKey);
}

/** Whether the `pull_requests` row for `prKey` already exists AND is in a TERMINAL state
 * (`converged`/`merged`/`abandoned`). Reads the ADR-0065 derived tracking VIEW's `derived_status`
 * (via `prsTracking`), NOT the base `status`, so an out-of-band-terminated PR — whose base row is
 * still `converging` but whose reconciled edge is `abandoned` — is correctly seen as settled. The
 * delivery-connector's converge-enrollment action guards on this so a crash-window RESUME (a
 * `claimed`-but-not-`delivered` ledger row whose first attempt already enrolled the PR and let it
 * settle) never re-runs `submitPr` against a settled PR — `submitPr` deliberately RE-OPENS a terminal
 * row, so an unconditional re-perform would flip the PR back to `converging`, regressing a settled PR.
 * Reuses the canonical `TERMINAL_STATUSES` so the terminal-safety check can't drift from the one the
 * loop/incident logic uses. */
export async function isPrSettled(data: DataLayer, prKey: string): Promise<boolean> {
  const existing = await prsTracking(data).get(prKey);
  return !!existing && TERMINAL_STATUSES.includes(existing.derived_status);
}

/** Whether `prKey` is mid-(re)enrollment: its overlap edges are published but its row may still read
 * terminal until the atomic reopen. The poller must not waive an overlap edge onto such a leader. */
export function isEnrolling(prKey: string): boolean {
  const repo = parsePr(prKey)?.repo;
  return repo !== undefined && (enrollingByRepo.get(repo)?.has(prKey) ?? false);
}

export function adoptionSnapshotOf(row: {
  merge_requested?: number | null;
  auto_resolve_escalations?: number | null;
  max_rounds?: number | null;
  custom_instructions?: number | null;
  custom_instructions_text?: string | null;
}): AdoptionSnapshot {
  return {
    autoMerge: row.merge_requested == null ? null : row.merge_requested === 1,
    autoResolveEscalations: row.auto_resolve_escalations === 1,
    maxRounds: persistedMaxRounds(row),
    maxRoundsSource: typeof row.max_rounds === "number" && row.max_rounds > 0 ? "explicit" : "legacy-default",
    hasCustomInstructions:
      row.custom_instructions === 1 ||
      (typeof row.custom_instructions_text === "string" && row.custom_instructions_text.trim() !== ""),
    customInstructionsLength: typeof row.custom_instructions_text === "string" ? row.custom_instructions_text.trim().length : 0,
  };
}

/** A PR currently in flight, as reported by the status endpoint. */
export interface ActivePr {
  prKey: string;
  repo: string;
  number: number;
  url: string;
  title: string | null;
  status: string;
  round: number;
  processKey: string | null;
  waitingSince: string | null;
  openEscalation: OpenEscalation | null;
  updatedAt: string;
  /** Leasing worker while an agent is actively working the review round; null when queued
   * (job created, not yet activated) or not at the review-round task. */
  activeWorker: string | null;
  /** ISO ts the current activation lease expires; null when not activated. */
  leaseUntil: string | null;
  /** Whether this PR opted in to the escalation steward (issue #889) — its open escalations are
   * eligible for steward auto-resolution. Shown in `/status` per PR. */
  autoResolveEscalations: boolean;
  /** Whether this run's converge agents carry operator custom instructions (issue #956), served
   * from the durable `custom_instructions` row projection — the operator can see a loop is being
   * steered with no engine read. */
  hasCustomInstructions: boolean;
  /** The effective merge policy (issue #916): what the run intends (`requested`), what the
   * deployment allows (`enabled`), and what will actually happen (`effective`/`blockedBy`). */
  merge: MergePolicy;
  /** The ACTIVE engine incident parking this PR's instance (issue #931), mirrored by the poller's
   * `pollIncidents` pass; null when none. While set, `status` reads `incident`. */
  incident: StatusIncident | null;
  /** Why the app last cancelled this PR's loop (issue #943), naming the successor/outcome; null when
   * never. An `orphaned` status means the loop ended with no reason, successor, or escalation. */
  terminationReason: string | null;
  /** Why a merge-stage PR is waiting (issue #1034): `waiting_review(<sha7>)` while the merge loop
   * waits on a Copilot review of that head (derived from the newest `merges` audit rows); null
   * otherwise — so a review wait no longer reads identically to "waiting for CI". */
  waitReason: string | null;
  /** Other in-flight PRs that change the same files (issue #1134). `waits-on`: this PR merges after
   * that one; `leads`: that one waits on this PR. */
  /** `reason`: why the edge currently holds (issue #1397) — `leader ready` / `follower not ready`. */
  overlaps: {
    prKey: string;
    relation: OverlapRelation;
    files: string[];
    reason: string;
    /** The other PR's status and round (#1279), when tracked. */
    otherStatus: string | null;
    otherRound: number | null;
    /** `waits-on` only: since when this PR has waited in `waiting_deps`. */
    waitingSince: string | null;
  }[];
  /** The repo's merge-protocol descriptor warnings (issue #1293: invalid area/editAnywhere globs,
   * ignored). Present only when non-empty. */
  overlapPolicyWarnings?: string[];
}

/** Every tracked PR not in a terminal state (converged/abandoned), newest-updated first. Backs
 * the GET status endpoint so an operator or an external harness can see what is in flight
 * without reading the datasource directly. The structured `openEscalation` pointer (issue #666:
 * `{ userTaskKey, kind, summary }`) is derived from the canonical `user_tasks` read model — the SAME
 * user-task surface `listEscalations` and the Convergence/Tasks page consume, so `/status` carries the
 * completable `userTaskKey` without a denormalised PR-row pointer or a second source of truth. A
 * `user_tasks` row for a PR subject exists iff its review/merge-loop escalation task is currently OPEN
 * (parked awaiting a human answer) — the same live-escalation signal a `status="escalated"` PR carries.
 * Both loops park on a native user task answered through the one canonical `completeUserTask` door
 * (#256), so deriving from the read model surfaces BOTH loops' escalations uniformly. Once the task is
 * completed its row is removed, so `openEscalation` derives back to null. */
export async function activePrs(
  data: DataLayer,
  engine?: Pick<EngineClient, "searchVariables">,
): Promise<ActivePr[]> {
  const all = await prsTracking(data).all();
  return projectPrRows(data, engine, all

    // ADR-0065: classify "in flight" on the DERIVED terminal edge, not the base transient. A PR whose
    // engine instance was terminated out-of-band (or by an ordinary in-app cancel — derive-only under
    // urban 0.81.0) keeps its base `status` frozen at the last worker transient but reads `abandoned`
    // on `pull_requests__tracking.derived_status`; filtering on the base `status` here left the
    // Convergence tab showing a cancelled PR active indefinitely (the #497 phantom). The base
    // `status`/worker-owned transient columns are still surfaced on each row below (the view re-exports
    // `base.*`), and `pull_requests` has no `onWaitingHuman` edge, so for a still-active PR
    // `derived_status === status`.
    .filter((p) => !TERMINAL_STATUSES.includes(p.derived_status) || isOrphanedPr(p))
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0)));
}

/** The ONE `/status` PR-row projection (issue #1054): `activePrs` feeds it the in-flight set, and the
 *  single-run lookup (`GET /run?key=<key>`, app/runLookup.ts) feeds it one tracked row at ANY stage, so
 *  both reads share a single derivation of status/overlay/escalation/merge policy/wait reason. */
export async function projectPrRows(
  data: DataLayer,
  engine: Pick<EngineClient, "searchVariables"> | undefined,
  active: readonly TrackedPullRequest[],
): Promise<ActivePr[]> {
  // Derive the STRUCTURED open-escalation pointer from the ONE `user_tasks` read model (issue #666) —
  // the same user-task surface `listEscalations` and the Convergence/Tasks page consume — so `/status`
  // carries the completable `userTaskKey` (plus the escalation `kind` and a one-line `summary`) without
  // a second source of truth. A `user_tasks` row for a PR subject exists iff its review/merge-loop
  // escalation task is currently OPEN (parked awaiting a human answer), so its presence is exactly the
  // live-escalation signal the old `escalations`-table derivation computed — now unified across BOTH
  // loops. Keep the newest per PR (a PR parks on at most one such task at a time; order by recency for
  // determinism).
  const openEscByPr = new Map<string, OpenEscalation>();
  for (const t of (await userTasks(data).find({ subject_type: "pr" })).sort((a, b) =>
    a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0,
  )) {
    if (openEscByPr.has(t.subject_key)) continue;
    openEscByPr.set(t.subject_key, toOpenEscalation(t));
  }
  // Merge intent (issue #916): read the loop's `autoMerge` / `convergeOnly` / `humanApproval`
  // variables per PR so the effective merge policy is visible without opening the engine.
  //
  // Issue #947: the policy is served from the app's OWN projection — the `merge_requested` /
  // `merge_human_approval` columns `submitPr`/`startMerge` stamp on the row (the writers already
  // know the policy) — so the hot read path pays ZERO engine round-trips. The #937 batched engine
  // read below is kept ONLY for legacy rows (`merge_requested` NULL — written before the projection
  // existed): it is a CONSTANT 3 name-filtered reads for the whole legacy set, never a per-row
  // fan-out, and it shrinks to the empty set as rows reopen onto the projection. See
  // `readMergePolicyVars` for the legacy completeness contract (single-page seam, root scope only,
  // one per-name root probe only for a page cut or legacy instance). Best-effort: a failed batched
  // read degrades every legacy row to the historical default (merge requested, flagged `stale`); a
  // failed per-instance fallback degrades only that row.
  const mergeByPr = new Map<string, MergePolicy>();
  const legacyKeys: string[] = [];
  for (const p of active) {
    const projected = mergePolicyFromRow(p);
    if (projected) {
      mergeByPr.set(p.pr_key, projected);
    } else if (p.process_key != null && p.process_key !== "") {
      legacyKeys.push(p.process_key);
    }
  }
  const varsByInstance = await readMergePolicyVars(engine, legacyKeys);
  for (const p of active) {
    if (mergeByPr.has(p.pr_key)) continue;
    const vars = varsByInstance?.get(p.process_key ?? "");
    mergeByPr.set(p.pr_key, mergePolicyFromVars(vars));
    // Self-healing hydration (PR #950 review): a legacy row whose policy the engine just proved is
    // written back onto the projection, so it pays the engine read at most ONCE — the legacy set
    // drains on the first serves after upgrade instead of keeping every /status on the slow path.
    await hydrateLegacyMergePolicy(data, p, vars);
  }
  // Issue #1034: name a merge-stage review wait. Only merge-stage rows read their audit trail (a
  // local indexed `merges(pr_key)` read), so the hot path stays engine-free.
  const waitReasonByPr = new Map<string, string | null>();
  const mergeAudit = data.table("merges", "id");
  for (const p of active) {
    if (p.status === "queued") {
      // Issue #1391: a queued PR re-enqueued after a merge-group failure names it.
      const rows = await mergeAudit.find({ pr_key: p.pr_key }).catch(() => []);
      waitReasonByPr.set(p.pr_key, mergeGroupWaitReason(rows));
      continue;
    }
    if (!REVIEW_WAIT_STATUSES.includes(p.status)) continue;
    if (p.status === "escalated") {
      // An escalation's wait reason comes from its CURRENT open user task, not merge-audit history.
      const tasks = await data
        .table("user_tasks", "user_task_key")
        .find({ subject_key: p.pr_key })
        .catch(() => []);
      waitReasonByPr.set(
        p.pr_key,
        escalatedWaitReason(
          tasks.map((t) => (typeof t.question === "string" ? t.question : null)),
          assessmentHeadFromQuestion,
        ),
      );
      continue;
    }
    const rows = await mergeAudit.find({ pr_key: p.pr_key }).catch(() => []);
    waitReasonByPr.set(
      p.pr_key,
      reviewWaitReason(
        rows.map((r) => ({
          id: typeof r.id === "number" ? r.id : Number(r.id),
          outcome: String(r.outcome ?? ""),
          detail: typeof r.detail === "string" ? r.detail : null,
        })),
      ) ?? mergeGroupWaitReason(rows),
    );
  }
  // Issue #1134: the PR's recorded overlaps with other in-flight PRs (one local read).
  // Best-effort for the read-only status view: an unreadable projection shows no overlaps here.
  const overlapsByPr = await readOverlapsByPr(data).catch(() => new Map<string, PrOverlap[]>());
  // Issue #1397: each overlap edge's hold reason is derived from both PRs' current status.
  const statusByPr = new Map<string, string | null>();
  if (overlapsByPr.size > 0) {
    for (const r of await prsTracking(data).all())
      statusByPr.set(r.pr_key, TERMINAL_STATUSES.includes(r.derived_status) ? null : r.status);
  }
  return active.map((p) => {
    // Issue #931: an ACTIVE engine incident parked on the loop's instance must be VISIBLE — the row
    // kept reading `converging` for hours while nothing ran. Overlay the derived `incident` status
    // (the base `status` column is never touched) and carry the mirrored incident block.
    const incident = statusIncidentFor(p);
    const orphaned = isOrphanedPr(p);
    return {
      prKey: p.pr_key,
      repo: p.repo,
      number: p.number,
      url: p.url,
      title: p.title ?? null,
      status: orphaned ? ORPHANED_PR_STATUS : incident ? INCIDENT_STATUS : p.status,
      round: p.current_round,
      processKey: p.process_key ?? null,
      waitingSince: p.waiting_since ?? null,
      openEscalation: openEscByPr.get(p.pr_key) ?? null,
      updatedAt: p.updated_at,
      activeWorker: p.active_worker ?? null,
      leaseUntil: p.lease_until ?? null,
      autoResolveEscalations: p.auto_resolve_escalations === 1,
      hasCustomInstructions: p.custom_instructions === 1,
      merge: mergeByPr.get(p.pr_key) ?? mergePolicyDefault(),
      incident,
      terminationReason: p.termination_reason ?? null,
      waitReason: waitReasonByPr.get(p.pr_key) ?? null,
      overlaps: (overlapsByPr.get(p.pr_key) ?? []).map((o) => {
        const [follower, leader] = o.relation === "waits-on" ? [p.pr_key, o.other] : [o.other, p.pr_key];
        const reason =
          o.relation === "informational"
            ? "no merge order enforced (no wait)"
            : o.relation === "released"
              ? "released by the head-of-line cap"
              : overlapStatusReason(statusByPr.get(follower), statusByPr.get(leader), o.hard === true);
        return {
          prKey: o.other,
          relation: o.relation,
          files: o.files,
          reason,
          otherStatus: o.otherState?.status ?? null,
          otherRound: o.otherState?.round ?? null,
          waitingSince: o.waitingSince ?? null,
        };
      }),
      ...policyWarningsField(p.repo),
    };
  });
}

/** `/status` field carrying the repo's descriptor warnings (#1293), only when there are any. */
function policyWarningsField(repo: string): { overlapPolicyWarnings?: string[] } {
  const w = mergeProtocolWarnings(repo);
  return w.length > 0 ? { overlapPolicyWarnings: [...w] } : {};
}

/** `/status` overlay for an ORPHANED PR (issue #943): its loop instance ended (derived tracking edge
 * folded to `abandoned`) while the base row still sits at an in-flight stage — no worker or human
 * settled it — and no termination reason was recorded (every app-initiated cancel records one via
 * {@link terminatePrLoop}, and the operator cancel door records one too), no merge landed, and no
 * successor took over. Cleared by an operator Dismiss (`acknowledged_at`). That is exactly the
 * silently-dropped nanobpm/nano-bpm#1452 shape; it must be visible, not filtered out. */
export const ORPHANED_PR_STATUS = "orphaned";

/** Issue #1252: the root process instances this app owns and that are still live — active PR loops
 *  plus every not-yet-settled delivery unit (feature, epic/plan, plan-task, delivery-graph, bugfix,
 *  chore) and live release gates. Children (call activities, implement cells) are covered by the revival pass's parent/root
 *  check. The ownership boundary for incident revival; exported for tests. */
export function workforceOwnedProcessKeys(data: DataLayer): string[] {
  const db = data.source().db;
  const prs = db.all<{ k: string }>(
    `SELECT DISTINCT process_key AS k FROM pull_requests WHERE process_key IS NOT NULL AND status IN (${PR_ACTIVE_STATUSES.map(() => "?").join(",")})`,
    [...PR_ACTIVE_STATUSES],
  );
  const units = db.all<{ k: string }>(
    "SELECT DISTINCT process_key AS k FROM delivery_units WHERE process_key IS NOT NULL AND (dispatch_status IS NULL OR dispatch_status != 'settled')",
  );
  // Issue #1511: an unsettled issue-delivery-settle instance is Workforce-owned too — a settle job that
  // exhausts its retries on a GitHub-transient failure must stay revivable. Claims and the pre-1511
  // sentinel are not instance keys; settled rows hold no live instance.
  const settles = db
    .all<{ k: string }>("SELECT DISTINCT settle_key AS k FROM feature_issue_settles WHERE settled_at IS NULL AND settle_key <> 'pre-1511'")
    .filter((r) => !isSettleClaim(r.k));
  // Release gates (issue #1359 review): a transient GitHub incident on the collect step must stay
  // revivable. Selected by the ADR-0065 DERIVED status so a terminated gate is never revived.
  const gateActive = activeStatusesFor("release_gates");
  const gates = db.all<{ k: string }>(
    `SELECT DISTINCT process_key AS k FROM "${trackingTargetFor("release_gates").view}" WHERE process_key IS NOT NULL AND derived_status IN (${gateActive.map(() => "?").join(",")})`,
    [...gateActive],
  );
  return [...new Set([...prs, ...units, ...settles, ...gates].map((r) => r.k))];
}

/** Issue #1344: the PRs this pass's stages will read — every PR row on an active status. */
/** Issue #1421: the PRs a review-only sweep needs — exactly the `waiting_review` rows pollReviews visits. */
export function reviewWaiterRefs(data: DataLayer): { repo: string; number: number }[] {
  const rows = data.source().db.all<{ pr_key: string }>("SELECT pr_key FROM pull_requests WHERE status = 'waiting_review'");
  return rows.flatMap((r) => {
    const p = parsePr(r.pr_key);
    return p ? [{ repo: p.repo, number: p.number }] : [];
  });
}

export function trackedPrRefs(data: DataLayer): { repo: string; number: number }[] {
  return data.source().db.all<{ repo: string; number: number }>(
    `SELECT DISTINCT repo, number FROM pull_requests WHERE status IN (${PR_ACTIVE_STATUSES.map(() => "?").join(",")})`,
    [...PR_ACTIVE_STATUSES],
  );
}

/** Whether a tracked PR row is orphaned (see {@link ORPHANED_PR_STATUS}). Exported for tests. */
export function isOrphanedPr(p: {
  status: string;
  derived_status: string;
  process_key?: string | null;
  termination_reason?: string | null;
  termination_process_key?: string | null;
  merged_at: string | null;
  acknowledged_at?: string | null;
}): boolean {
  return (
    TERMINAL_STATUSES.includes(p.derived_status) &&
    // An operator Dismiss (`acknowledged_at`) clears the overlay once a human has seen it.
    !p.acknowledged_at &&
    // The BASE row is still at an in-flight stage of the loop (the manifest's active set): nothing
    // settled it. This base-vs-derived divergence IS the orphan signal.
    activeStatusesFor("pull_requests").includes(p.status) &&
    // Provenance only explains the CURRENT owner's termination: a reason bound to a different
    // (predecessor) instance never masks an orphaned successor.
    !hasOwnTerminationReason(p) &&
    p.merged_at == null &&
    // #959: a landing recorded only in the merge audit derives `merged` (base still `merging`,
    // `merged_at` NULL) — that PR landed, it is not orphaned.
    p.derived_status !== "merged"
  );
}

/** Whether the row carries a termination reason recorded for the instance that currently owns it. */
function hasOwnTerminationReason(p: {
  process_key?: string | null;
  termination_reason?: string | null;
  termination_process_key?: string | null;
}): boolean {
  return (
    !!p.termination_reason &&
    p.termination_process_key != null &&
    p.process_key != null &&
    String(p.termination_process_key) === String(p.process_key)
  );
}

/** The default merge policy when no instance variables are readable (mid-handoff row, engine
 * unreachable, or a legacy loop carrying neither variable): the pre-#916 behaviour merged by
 * default, so the projection must NOT read such a PR as review-only. Flagged `stale` (issue #947):
 * the policy could not be verified — the row was served from the default rather than blocking. */
function mergePolicyDefault(): MergePolicy {
  return { ...mergePolicyFrom(true, false), stale: true };
}

/** Derive a PR's effective merge policy from its DURABLE row projection (issue #947) — the
 *  `merge_requested` / `merge_human_approval` columns `submitPr`/`startMerge` stamp. Returns
 *  `undefined` for a legacy row (`merge_requested` NULL — written before the projection existed),
 *  which the caller falls back to the #937 batched engine read. `merge_human_approval` NULL means
 *  the approval is outstanding/undecided (the gate still holds); 0|1 is the decided state the
 *  `merge-approval` task's `humanApproval` variable write mirrors. A projected policy is always
 *  fresh (`stale: false`) — it never blocks the serve on an engine round-trip. */
function mergePolicyFromRow(p: {
  merge_requested?: number | null;
  merge_human_approval?: number | null;
}): MergePolicy | undefined {
  if (p.merge_requested == null) return undefined;
  return { ...mergePolicyFrom(p.merge_requested === 1, p.merge_human_approval !== 0), stale: false };
}

/** Combine a merge intent + human-approval gate with the global switch into the effective policy.
 *  `humanApproval` is the OUTSTANDING-approval signal: the loop seeds it when approval is required
 *  and the `merge-approval` user task clears it on an explicit "approve", so an approved PR whose
 *  finalization is still queued/incidented reads `effective` with no blocker rather than a stale
 *  `blockedBy: "human-approval"`. */
function mergePolicyFrom(requested: boolean, humanApproval: boolean): Omit<MergePolicy, "stale"> {
  const enabled = AUTO_MERGE;
  const effective = requested && enabled && !humanApproval;
  const blockedBy = !requested ? null : !enabled ? "env" : humanApproval ? "human-approval" : null;
  return { requested, enabled, effective, blockedBy };
}

/** The merge-policy variable triple for one instance: the values of `autoMerge`, `convergeOnly`,
 *  and `humanApproval`, each `undefined` when the instance does not carry it (or it is not a
 *  boolean). */
type MergePolicyVars = {
  autoMerge: boolean | undefined;
  convergeOnly: boolean | undefined;
  humanApproval: boolean | undefined;
  /** True once every policy name for this instance was either seen or proven absent by an
   *  untruncatable root probe — absence of a name is then real, not a page cut. */
  proven?: boolean;
};

function emptyMergePolicyVars(): MergePolicyVars {
  return { autoMerge: undefined, convergeOnly: undefined, humanApproval: undefined };
}

function parseBoolValue(value: string): boolean | undefined {
  try {
    const v: unknown = JSON.parse(value);
    return typeof v === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
}

const MERGE_POLICY_NAMES = ["autoMerge", "convergeOnly", "humanApproval"] as const;
type MergePolicyName = (typeof MERGE_POLICY_NAMES)[number];

function isMergePolicyName(name: string): name is MergePolicyName {
  return MERGE_POLICY_NAMES.some((n) => n === name);
}

/** Write a legacy row's engine-proven merge policy back onto its `pull_requests` projection (PR #950
 *  review). Only a COMPLETE read is persisted — a known intent (`autoMerge`, or the legacy inverted
 *  `convergeOnly`) AND a known `humanApproval` — so a guess is never made authoritative. The UPDATE is
 *  guarded on the row still being unstamped AND still owned by the instance read, so a concurrent
 *  submit/reopen stamp always wins. Best-effort: a failed write just leaves the row legacy. */
export async function hydrateLegacyMergePolicy(
  data: DataLayer,
  row: { pr_key: string; process_key?: string | null },
  vars: MergePolicyVars | undefined,
): Promise<void> {
  if (!vars || !row.process_key) return;
  // A legacy loop that predates `humanApproval` legitimately lacks it; once a COMPLETE read proved
  // that absence it reads as "no outstanding approval", so the row can leave the probe queue
  // instead of starving later legacy rows (PR #950 review).
  const humanApproval = vars.humanApproval ?? (vars.proven ? false : undefined);
  if (humanApproval === undefined) return;
  const requested = vars.autoMerge ?? (vars.convergeOnly === undefined ? undefined : !vars.convergeOnly);
  if (requested === undefined) return;
  try {
    // `COALESCE` preserves an approval stamp written concurrently (approval / gated adoption leave
    // `merge_requested` NULL), so a hydration that read the engine BEFORE that decision can never
    // overwrite it with the older value (PR #950 review).
    await data.open().exec(
      `UPDATE "pull_requests" SET "merge_requested" = ?, "merge_human_approval" = COALESCE("merge_human_approval", ?) WHERE "pr_key" = ? AND "process_key" = ? AND "merge_requested" IS NULL`,
      [requested ? 1 : 0, humanApproval ? 1 : 0, row.pr_key, row.process_key],
    );
  } catch {
    // swallow — hydration is an optimisation; the row simply stays on the legacy read
  }
}

/** Upper bound on legacy instances that may pay per-instance root probes in ONE /status serve (PR
 *  #950 review). Beyond it, an instance missing from the batched pages degrades to the stale default
 *  for this serve (and is hydrated on a later one), so request-time engine calls stay bounded at
 *  `3 + 3 * MAX_PROBED_LEGACY_INSTANCES` regardless of how many legacy PRs exist. */
export const MAX_PROBED_LEGACY_INSTANCES = 4;

/** Rotating start offset into the legacy probe queue (see {@link readMergePolicyVars}). */
let legacyProbeCursor = 0;

/** The `maxRounds` a legacy (pre-`max_rounds`) loop instance was seeded with; `null` when the instance
 *  has no such variable (the default budget applies); `{ error }` when the read FAILED — a failed read
 *  is an error to propagate, never silently the legacy default. */
export async function readLegacyMaxRounds(
  engine: Pick<EngineClient, "searchVariables"> | undefined,
  processKey: string | null | undefined,
): Promise<{ value: number } | { error: string } | null> {
  if (!engine || typeof engine.searchVariables !== "function" || !processKey) return null;
  try {
    const rows = await engine.searchVariables({ processInstanceKey: processKey, scopeKey: processKey, name: "maxRounds" });
    for (const row of rows) {
      if (row.name !== "maxRounds" || String(row.processInstanceKey) !== processKey || String(row.scopeKey) !== processKey) continue;
      const v: unknown = JSON.parse(row.value);
      if (typeof v === "number" && Number.isInteger(v) && v > 0) return { value: clampRounds(v, MAX_ROUNDS) };
      return { error: `the live instance's maxRounds variable is not a positive integer: ${row.value}` };
    }
  } catch (err) {
    return { error: `engine read of the live instance's maxRounds failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  return null;
}


/** Batched merge-policy read (issue #936): ONE name-filtered engine-wide read per policy variable
 *  (3 concurrent calls, independent of row count), bucketed by owning instance.
 *
 *  Completeness: the engine seam returns a single page with no cursor, so an engine-wide read can
 *  silently omit rows, and the three name pages truncate independently. Completeness is therefore
 *  tracked per (instance, name): every name an active instance is missing from is re-probed with a
 *  name-filtered root read (<=1 row, cannot be truncated). Every loop seeds all three names at
 *  creation (submitPr for the review loop, startMerge for the merge loop), so the steady state is a
 *  constant 3 calls; probes are paid only for genuine page cuts or legacy instances.
 *
 *  Scope: only the PROCESS-ROOT variable (`scopeKey === processInstanceKey`) is the loop's policy; a
 *  same-named child-scope variable is ignored so it can never overwrite the root value.
 *
 *  Failure isolation: a failed BATCH read rejects the whole projection (its page is partial, so
 *  absence can no longer be distinguished from a page cut) and the caller degrades every row to
 *  the default. A failed TARGETED read degrades only its own instance (its partial entry is dropped,
 *  so it projects the default, never a half-read policy) — the policies already
 *  fetched for every other PR are preserved (a rejected fallback must not discard a sibling's
 *  `autoMerge:false` or `humanApproval:true` and silently un-block its merge).
 *
 *  Skips the engine entirely when no active row carries a process key. Returns `undefined` when no
 *  engine was handed in or a batched read fails — the caller degrades every row to the default. */
export async function readMergePolicyVars(
  engine: Pick<EngineClient, "searchVariables"> | undefined,
  activeKeys: readonly string[],
): Promise<Map<string, MergePolicyVars> | undefined> {
  if (!engine || activeKeys.length === 0) return undefined;
  const wanted = new Set(activeKeys);
  try {
    const byInstance = new Map<string, MergePolicyVars>();
    const seen = new Map<string, Set<MergePolicyName>>();
    const record = (row: { name: string; processInstanceKey: string; scopeKey: string; value: string }) => {
      const pk = String(row.processInstanceKey);
      if (!wanted.has(pk) || String(row.scopeKey) !== pk) return;
      if (!isMergePolicyName(row.name)) return;
      const vars = byInstance.get(pk) ?? emptyMergePolicyVars();
      vars[row.name] = parseBoolValue(row.value);
      byInstance.set(pk, vars);
      const names = seen.get(pk) ?? new Set<MergePolicyName>();
      names.add(row.name);
      seen.set(pk, names);
    };
    await Promise.all(
      MERGE_POLICY_NAMES.map(async (name) => {
        for (const row of await engine.searchVariables({ name })) if (row.name === name) record(row);
      }),
    );
    // Completeness is tracked per (instance, NAME), not per instance: the three name pages truncate
    // independently, so an instance present in one page (e.g. `autoMerge`) may still have been cut
    // from another (e.g. `humanApproval`). Each name an instance is missing from is re-probed with a
    // name-filtered ROOT read — a <=1-row result that cannot be truncated, so it proves absence.
    // `convergeOnly` is skipped once a usable boolean `autoMerge` is known (the canonical intent wins). Every loop
    // seeds all three names at creation (submitPr; startMerge seeds the merge loop's policy too), so
    // the steady state is exactly 3 calls; probes are only paid for page cuts and legacy instances.
    const needsProbe = (pk: string) =>
      MERGE_POLICY_NAMES.filter(
        (name) => !seen.get(pk)?.has(name) && !(name === "convergeOnly" && byInstance.get(pk)?.autoMerge !== undefined),
      );
    // Bound the request-time fallback (PR #950 review): only the first MAX_PROBED_LEGACY_INSTANCES
    // instances (callers pass them most-recently-updated first) are probed; the rest degrade fully to
    // the stale default for this serve — never a half-read policy.
    for (const pk of wanted) {
      const vars = byInstance.get(pk);
      if (vars && needsProbe(pk).length === 0) vars.proven = true;
    }
    const probing = [...wanted].filter((pk) => needsProbe(pk).length > 0);
    // Rotate the probe window across serves (PR #950 review) so a leading row that can never be
    // hydrated cannot permanently starve the rows behind it.
    const offset = probing.length > 0 ? legacyProbeCursor % probing.length : 0;
    const rotated = [...probing.slice(offset), ...probing.slice(0, offset)];
    legacyProbeCursor += MAX_PROBED_LEGACY_INSTANCES;
    for (const pk of rotated.slice(MAX_PROBED_LEGACY_INSTANCES)) byInstance.delete(pk);
    await Promise.all(
      rotated.slice(0, MAX_PROBED_LEGACY_INSTANCES).map(async (pk) => {
        const probe = needsProbe(pk);
        try {
          // Collect ALL probe results first and record only once every probe succeeded: recording
          // inside each probe would let a slower successful sibling re-create the entry the catch
          // below deleted after an earlier rejection, exposing a half-read policy.
          const results = await Promise.all(
            probe.map(async (name) =>
              (await engine.searchVariables({ processInstanceKey: pk, scopeKey: pk, name })).filter(
                (row) => row.name === name,
              ),
            ),
          );
          for (const rows of results) for (const row of rows) record(row);
          const vars = byInstance.get(pk) ?? emptyMergePolicyVars();
          vars.proven = true;
          byInstance.set(pk, vars);
        } catch {
          // Degrade ONLY this instance — and fully: drop any partial entry the batch recorded so
          // the caller projects the default for it, never a half-read policy.
          byInstance.delete(pk);
        }
      }),
    );
    return byInstance;
  } catch {
    return undefined;
  }
}

/** Derive a PR's effective merge policy from an already-read variable triple (issue #916). The
 * canonical positive `autoMerge` wins; the legacy inverted `convergeOnly` is the fallback for
 * in-flight loops seeded before `autoMerge` existed; an instance carrying neither (or absent from
 * the batch — mid-handoff row, instance gone) degrades to the historical default (merge
 * requested, flagged `stale`) rather than failing the status read. */
function mergePolicyFromVars(vars: MergePolicyVars | undefined): MergePolicy {
  if (!vars) return mergePolicyDefault();
  if (vars.autoMerge === undefined && vars.convergeOnly === undefined && vars.humanApproval === undefined) {
    return mergePolicyDefault();
  }
  const requested = vars.autoMerge ?? (vars.convergeOnly === undefined ? true : !vars.convergeOnly);
  return { ...mergePolicyFrom(requested, vars.humanApproval === true), stale: false };
}

/** A delivery-graph run currently in flight, as reported by the status endpoint (issue #889 §1 —
 *  "Show it in `/status` for each PR or delivery"). Mirrors {@link ActivePr} for the delivery side. */
export interface ActiveDelivery {
  runKey: string;
  title: string | null;
  status: string;
  phase: string | null;
  processKey: string | null;
  openEscalation: OpenEscalation | null;
  updatedAt: string;
  /** Whether this run opted in to the escalation steward (issue #889) — its open escalations are
   * eligible for steward auto-resolution. Derived from the durable `auto_resolve_escalations` flag,
   * never a clobbered process variable. Shown in `/status` per delivery. */
  autoResolveEscalations: boolean;
  /** The ACTIVE engine incident parking this run's instance (issue #931), mirrored by the poller's
   * `pollIncidents` pass; null when none. While set, `status` reads `incident`. */
  incident: StatusIncident | null;
}

/** Every delivery-graph run not in a terminal state (done/failed/abandoned), newest-updated first.
 *  Backs the delivery half of the GET status endpoint (issue #889 §1): a delivery run that opted in to
 *  the escalation steward must surface that durable flag alongside its live escalation, exactly as a PR
 *  does. The structured `openEscalation` pointer is derived from the SAME `user_tasks` read model as
 *  `activePrs` (subject_type `delivery`, keyed by `run_key`), so a delivery node's parked human/escalation
 *  task carries its completable `userTaskKey` here too. */
export async function activeDeliveries(data: DataLayer): Promise<ActiveDelivery[]> {
  // `derived_status` is a plain `string` (the tracking VIEW's fold column), while the terminal set is
  // the narrow `DeliveryGraphRunStatus` union — classify via a `readonly string[]` view (the SAME
  // idiom `TERMINAL_STATUSES: readonly string[]` gives the PR side) rather than a banned `as` cast.
  const terminal: readonly string[] = DELIVERY_GRAPH_TERMINAL_STATUSES;
  const active = (await deliveryGraphRunsTracking(data).all())
    .filter((r) => !terminal.includes(effectiveDeliveryRunStatus(r)))
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
  return projectDeliveryRows(data, active);
}

/** The ONE `/status` delivery-row projection, shared by `activeDeliveries` and the single-run lookup
 *  (issue #1054) — see {@link projectPrRows}. */
export async function projectDeliveryRows(
  data: DataLayer,
  active: readonly TrackedDeliveryGraphRun[],
): Promise<ActiveDelivery[]> {
  const openEscByRun = new Map<string, OpenEscalation>();
  for (const t of (await userTasks(data).find({ subject_type: "delivery" })).sort((a, b) =>
    a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0,
  )) {
    if (openEscByRun.has(t.subject_key)) continue;
    openEscByRun.set(t.subject_key, toOpenEscalation(t));
  }
  return active.map((r) => {
    // Issue #931: same incident overlay as the PR rows — a delivery run parked on an engine
    // incident must not keep reading `running`.
    const incident = statusIncidentFor(r);
    return {
      runKey: r.run_key,
      title: r.title ?? null,
      status: incident ? INCIDENT_STATUS : r.status,
      phase: r.phase ?? null,
      processKey: r.process_key ?? null,
      openEscalation: openEscByRun.get(r.run_key) ?? null,
      updatedAt: r.updated_at,
      autoResolveEscalations: r.auto_resolve_escalations === 1,
      incident,
    };
  });
}
