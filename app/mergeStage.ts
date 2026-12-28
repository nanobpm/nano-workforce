// nano-workforce — The merge stage of the poller (pollMerges, merge-lane decisions, queue eviction).
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { isBehindBaseUpdatePending, maybeUpdateBehindBranch } from "./behindBaseRemedy.ts";
import {
  type CloseEvidence,
  classifyClosedObservation,
  closeIntentGuard,
  completeNudge,
  confirmClosed,
  type EvidenceReopen,
  LIVE_OWNER,
  newCloseRequestId,
  observeOpen,
  readCloseIntent,
  recordCompletedToggleNudge,
  reopenNwfClosed,
  requestClose,
  settleCloseIntent,
} from "./closeIntent.ts";
import { fileHotspotIssues, recordConflictObservation } from "./conflictHotspots.ts";
import { resolveConvergedPrThreads, threadHealRoute } from "./convergedThreads.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { convergedDraftVerdict, keepsDraftUntilConverged, tiedPostReadyChecks } from "./draftUntilConverged.ts";
import { type EngineRest, engineHeaderSource } from "./engineAuth.ts";
import { holdForForkCiApproval } from "./forkPr.ts";
import { messageSubscriptionOpen } from "./gatePasses.ts";
import { cancelPendingAutoMerge, classifyMergeability, classifyPrLiveness, createIssue, dequeuePr, enqueueViaComment, ensureFreshHeadRun, type FreshHeadRunResult, fetchCommitFailingChecks, fetchDraftHold, fetchDraftTransitionCount, fetchLinkedCheckFailures, fetchMergeGroupFailures, fetchMergeQueueRemovals, fetchPrFiles, fetchPrMeta, fetchPrState, fetchTrialMergeAlone, fetchViewerLogin, findIssuesByMarker, markPullRequestReady, nativeMergeArmed, type PrState, reopenPullRequestWithRetry, withoutNonRequiredCancelled } from "./github.ts";
import { listIssueComments } from "./issuePrLink.ts";
import { DEPENDENCY_WITHDRAWAL_PREFIX, DEQUEUED_OUTCOME, hasOutstandingQueueEntry, outstandingQueueEntry, queueObservationGeneration, recordDequeued, unpublishedDependencyWithdrawal } from "./mergeAudit.ts";
import { mergeLanes, readExclusions } from "./mergeExclusion.ts";
import { type EvictionOutcome, evictAndRecordUnderLock, isManualRemovalVetoed, isMergeGroupPending, MANUAL_DEQUEUE_STATE, MERGE_GROUP_PENDING, pendingSkewRoute, recordManualRemoval, recordMergeGroupEviction, recordUnmetCondition, routedMergeState, routedRow, skewRouteOverride } from "./mergeGroupSkew.ts";
import { DEFAULT_MERGE_PROTOCOL, draftPromotionReady, type FreshHeadRunAction, freshHeadRunAction, headRunPresenceCount, loadMergeProtocolChecked, type MergeProtocol, withGithubRequiredChecks } from "./mergeProtocol.ts";
import { classifyQueueRemoval, dequeuedMergeStatus, latestRemovalSince, type QueueRemovalEvent, type QueueRemovalKind } from "./mergeQueueRemoval.ts";
import { type PrLaneDecision, planPrLane, taskDependencyDepths } from "./mergeTrain.ts";
import { conflictingFilesAgainstBase } from "./mergeTreeCheck.ts";
import { type MergifyDeparture, observeMergifyDeparture, postLoopDequeue } from "./mergifyDeparture.ts";
import { firstPendingDependency, newOverlapPassCache, reconcileOverlapLeaders, reconcileStrandedDepsWaiters, reevaluateOverlapOrdering, withDependencyLock } from "./overlapOrdering.ts";
import { planTaskDeps, planTasks } from "./plan.ts";
import { nativeArmProbeFor } from "./prProjection.ts";
import { type PullRequest, prs, prsTracking, submitPr } from "./prSubmit.ts";
import { headReviewConvergence, retryPendingRetirements, retryPendingRollbacks, terminatePrLoop } from "./prTermination.ts";
import { evictFromLandingQueue } from "./queueEviction.ts";
import { transitionWithReadinessWait } from "./readinessWait.ts";
import { parkPrRunSharedHold, reacquireParkedPrRunLock } from "./repoLockStore.ts";
import { ensureHeadReviewRequested, readCurrentHead } from "./reviewStage.ts";
import { serialSection } from "./serialTx.ts";
import { MAX_MERGE_RETRIES, now, PERSISTED_MAX_ROUNDS } from "./serviceConfig.ts";


/** Flip a PR into the transient `merging` status and publish the correlating message, reverting
 * to `prevStatus` if the publish fails. `merging` is deliberately a status no poll branch scans
 * (so a slow pass can't double-signal), which means a publish failure *after* the flip would
 * otherwise wedge the PR there forever — the next pass would never pick it back up. Reverting on
 * failure keeps the PR on a pollable status so the next pass retries. Single source of truth for
 * the flip-then-publish handoff shared by all merge-stage waits below. */
export async function flipToMergingThenPublish(
  data: DataLayer,
  engine: EngineClient,
  prKey: string,
  prevStatus: string,
  message: Parameters<EngineClient["publishMessage"]>[0],
): Promise<boolean> {
  // Compare-and-set (#935 review): the flip only wins if the row is STILL on the status this pass
  // read. A pass that read `queued`, then stalled on GitHub while the process's own timeout path
  // completed `mark-merged`, must not clobber the terminal `merged` with `merging` (no pass scans
  // `merging`, and the completed loop has no worker left to restore it) nor publish a message whose
  // subscription is gone. A lost race skips the publish entirely.
  const db = data.open();
  const flipped = await db.exec(
    "UPDATE pull_requests SET status = ?, updated_at = ? WHERE pr_key = ? AND status = ?",
    ["merging", now(), prKey, prevStatus],
  );
  if (flipped.changed === 0) {
    console.log(`[poller] ${prKey} left ${prevStatus} concurrently — skipping ${message.name}`);
    return false;
  }
  try {
    await engine.publishMessage(message);
  } catch (err) {
    try {
      // Conditional revert too: only undo OUR `merging`, never a status another actor wrote since.
      await db.exec("UPDATE pull_requests SET status = ?, updated_at = ? WHERE pr_key = ? AND status = ?", [
        prevStatus,
        now(),
        prKey,
        "merging",
      ]);
    } catch (revertErr) {
      console.error(`[poller] revert ${prKey} -> ${prevStatus} failed: ${revertErr}`);
    }
    throw err;
  }
  return true;
}

/** `rejoining` (issue #1246) yields the PROSPECTIVE lane order: a member mid-(re)enrollment is
 * counted live even while its row still derives `abandoned`, so cycle checks and pair suppression
 * see the order that will hold once its atomic reopen lands — not the current one. */
export async function mergeLaneDecisionForPr(
  data: DataLayer,
  prKey: string,
  rejoining: (prKey: string) => boolean = () => false,
): Promise<PrLaneDecision | null> {
  const taskRows = await planTasks(data).find({ pr_key: prKey });
  const task = taskRows[0];
  if (!task) return null;
  const planKey = task.plan_key;
  const allTasks = await planTasks(data).find({ plan_key: planKey });
  const taskToPr = new Map<string, string>();
  const laneTasks: string[] = [];
  for (const t of allTasks) {
    laneTasks.push(t.task_id);
    if (t.pr_key) taskToPr.set(t.task_id, t.pr_key);
  }
  const edges = await readExclusions(data, planKey);
  if (edges.length === 0) return null;
  const lanes = mergeLanes(edges, laneTasks);
  const lanePrKeys = new Set([...taskToPr.values()]);
  const completedPrKeys = new Set<string>();
  for (const lanePrKey of lanePrKeys) {
    const lanePr = await prsTracking(data).get(lanePrKey);
    // ADR-0065: a lane member is complete when it MERGED (worker-owned terminal, base `status`) OR was
    // cancelled/terminated (derive-only terminal → `derived_status === "abandoned"`; the base row is
    // still frozen at its transient). Reading only base `status` here missed a cancelled member and
    // stalled/misrouted the lane.
    // #959: an audit-only landing (merge recorded, `pr.mark-merged` never ran) derives `merged` while
    // the base row is still `merging` — it is just as complete as a base `merged` row.
    if (
      lanePr &&
      !(lanePr.status !== "merged" && lanePr.derived_status !== "merged" && rejoining(lanePr.pr_key)) &&
      (lanePr.status === "merged" || lanePr.derived_status === "merged" || lanePr.derived_status === "abandoned")
    ) {
      completedPrKeys.add(lanePr.pr_key);
    }
  }
  const depths = taskDependencyDepths(await planTaskDeps(data).find({ plan_key: planKey }));
  return planPrLane(lanes, taskToPr, completedPrKeys, prKey, depths);
}

async function mirrorTaskStatusForPr(data: DataLayer, prKey: string, status: "opened" | "waiting-for-lane") {
  const ts = now();
  for (const t of await planTasks(data).find({ pr_key: prKey })) {
    await planTasks(data).update(t.id, { status, updated_at: ts });
  }
}

/** The escape message a merge-stage durable wait must publish when its PR has gone terminal
 * (merged/closed) OUT-OF-BAND — i.e. someone landed or closed it on GitHub while the process was
 * parked, so the wait's own declared trigger (deps clearing, a mergeable verdict, a lane release, a
 * queue landing) may never fire. Each wait subscribes to a DIFFERENT message, so the escape MUST be
 * the one its parked catch actually correlates to (publishing any other name is dropped by the
 * engine and re-wedges the PR in the transient `merging` status). All roads lead to the same proven
 * terminal path — `attempt-merge`'s idempotent already-merged / closed short-circuits (#368):
 *   • waiting_deps  → parked at `wait-deps`, subscribes ONLY `deps-cleared`. Deps are moot once the
 *     PR itself landed, so clear them regardless of liveness; `deps-cleared` → `arm-merge` →
 *     `wait-mergeable`, where block 2 (below) reads the terminal state and drives merged→mark-merged
 *     / closed→abandon. This is the gap the incident hit — `wait-deps` had NO self-merged escape.
 *   • waiting_merge / waiting_lane → both parked at `wait-mergeable` (waiting_lane is an app-internal
 *     hold that leaves the process on `wait-mergeable`), which subscribes `merge-ready`. Route a
 *     `ready` verdict through `gw-mergeable → attempt-merge`, whose short-circuits complete/abandon.
 *   • queued → parked at `wait-landed`, subscribes `merge-landed` (→ mark-merged) and `merge-evicted`
 *     (→ arm-merge). A merged queue PR lands (`merge-landed`); a closed-unmerged one can NEVER land,
 *     so publishing `merge-landed` would falsely mark it merged — re-arm via `merge-evicted` instead
 *     and let block 2 abandon it on the next pass. */
function outOfBandEscapeMessage(
  status: string,
  liveness: "merged" | "closed",
  prKey: string,
): Parameters<EngineClient["publishMessage"]>[0] {
  switch (status) {
    case "waiting_deps":
      return { name: "deps-cleared", correlationKey: prKey, variables: {} };
    case "waiting_merge":
    case "waiting_lane":
      return {
        name: "merge-ready",
        correlationKey: prKey,
        variables: { mergeState: "ready", failingChecks: 0, failingChecksList: "" },
      };
    case "queued":
      return liveness === "merged"
        ? { name: "merge-landed", correlationKey: prKey, variables: {} }
        : { name: "merge-evicted", correlationKey: prKey, variables: {} };
    default:
      // Unreachable: only the four merge-stage durable waits call this. Fail loud rather than
      // mis-route a message the parked catch can't correlate (which would silently re-wedge the PR).
      throw new Error(`outOfBandEscapeMessage: unexpected merge-stage status ${JSON.stringify(status)}`);
  }
}

/** ONE shared out-of-band terminal pre-check for EVERY merge-stage durable wait (#368). A PR parked
 * at any durable GitHub wait can be merged or closed out-of-band; without a per-branch check on the
 * PR's OWN state, a wait that keys only off its declared trigger (e.g. `waiting_deps`' declared
 * deps) strands its instance forever — ACTIVE, no incident, no timer boundary. `waiting_merge`
 * already guarded this; centralising the check here closes the whole class so no merge stage can
 * silently wedge on an out-of-band terminal transition.
 *
 * Reads the PR's live state (reusing an already-fetched `st` when the caller has one, e.g. block 2)
 * and, if terminal, publishes the escape message its parked catch subscribes to via
 * {@link flipToMergingThenPublish} — flipping to the transient `merging` so a slow pass can't
 * double-signal, reverting on a failed publish. Returns `true` when it advanced the PR (the caller
 * must `continue`), `false` when the PR is still live / unreadable and the caller should run its
 * normal per-status logic. Conservative: an unreadable (`null`) or ambiguous (`unknown`/open) state
 * never resolves terminal, so a false negative only costs a retry while dropping a live PR is
 * impossible. */
export async function advanceIfTerminalOutOfBand(
  data: DataLayer,
  engine: EngineClient,
  pr: { repo: string; number: number | string; pr_key: string; status: string; fresh_head_run_head?: string | null },
  token: string,
  st?: PrState | null,
  reopen: EvidenceReopen = (r, n, closedSinceMs, closedEventId, stillOwns) => reopenPullRequestWithRetry(r, n, { closedSinceMs, ...(closedEventId !== undefined ? { closedEventId } : {}), ...(stillOwns ? { stillOwns } : {}) }),
): Promise<boolean> {
  const state = st !== undefined ? st : await fetchPrState(pr.repo, pr.number, token);
  const liveness = classifyPrLiveness(state);
  if (liveness !== "merged" && liveness !== "closed") return false;
  // Issue #1257 / #1782: a PR nwf closed itself (close+reopen nudge, reopen unconfirmed) is not a terminal
  // out-of-band close. Only a CONFIRMED close (`closed-observed`) WITH its close evidence (PR #1780) proves
  // nwf closed it, and only a LIVE owner gets its PR reopened. The intent is read fresh here, never from the scan row, so an intent settled while
  // this pass awaited GitHub can never reopen a PR a person closed afterwards. If it won't reopen, the
  // escape below hands the PR to the merge path, which escalates.
  const intent = liveness === "closed" ? await readCloseIntent(data, pr.pr_key) : null;
  if (intent !== null && classifyClosedObservation(intent) === "reopen") {
    const owner = await prsTracking(data).get(pr.pr_key);
    const ownerLive = owner != null && !TERMINAL_STATUSES.includes(owner.derived_status);
    if (ownerLive && (await reopenNwfClosed(data, intent, reopen, pr.repo, Number(pr.number), LIVE_OWNER))) {
      console.log(`[poller] reopened nwf-closed PR -> ${pr.pr_key}`);
      return true;
    }
  }
  const fromStatus = pr.status; // capture before flip: flipToMergingThenPublish mutates it to `merging`
  await flipToMergingThenPublish(
    data,
    engine,
    pr.pr_key,
    fromStatus,
    outOfBandEscapeMessage(fromStatus, liveness, pr.pr_key),
  );
  console.log(`[poller] out-of-band ${liveness} (${fromStatus}) -> ${pr.pr_key}`);
  return true;
}

/** Reads a PR's human draft hold: `true` held, `false` not held, `null` unreadable (callers fail closed). */
export type DraftHoldReader = (repo: string, number: number) => Promise<boolean | null>;

/** The ONE draft-promotion decision of the merge poller's `"draft"` arm (issue #1140, PR #1314 review).
 * The hold is consulted FIRST and fails closed (`null` = held), so no path reaches `markReady` for a
 * PR a person converted back to draft. Returns `"held"` (publish nothing; the human's ready-for-review
 * releases it), `"promoted"` (re-poll), or `"unpromoted"` (not validated, or the mark-ready was refused).
 * Deps are injectable for tests. */
export async function promoteDraftUnlessHeld(
  repo: string,
  number: number,
  st: PrState,
  protocol: MergeProtocol | undefined,
  deps: {
    readDraftHold: DraftHoldReader;
    markReady: (repo: string, number: number) => Promise<boolean>;
    /** PR #1480 review: an app-owned, same-head pending draft toggle is reconciled BEFORE the hold
     * guard — the app's own ConvertToDraftEvent must never read as a human hold that strands the PR in
     * draft. Returns `true` when the restore was applied. Absent/`false` → the normal hold-aware path. */
    reconcilePendingToggle?: () => Promise<boolean>;
  },
): Promise<"held" | "promoted" | "unpromoted"> {
  if (deps.reconcilePendingToggle && (await deps.reconcilePendingToggle())) return "promoted";
  if ((await deps.readDraftHold(repo, number)) !== false) return "held";
  if (!draftPromotionReady(st, protocol)) return "unpromoted";
  return (await deps.markReady(repo, number).catch(() => false)) ? "promoted" : "unpromoted";
}

/** Issue #2051: the merge poller's step for a draft in a repo that keeps drafts until review converges.
 * `"repoll"`: nothing to do or publish this pass. `"draft"`: the mark-ready was refused, so take the ordinary
 * draft arm (which escalates). Anything else is the verdict to route while the PR stays a draft;
 * `"review-findings"` is a head-current review whose summary still reports findings, for convergence.
 * The human hold is read first and fails closed. The promotion is the ONE ready transition: it needs review
 * converged on the current head. `recordPromotion` stops the fresh-head-run nudge from toggling the PR again
 * while the CI run it started is still registering. It is written BEFORE the mutation, so a stop or a lost
 * response in between can't lose it, and it is kept on a refusal: this step ignores it, so a PR that is still
 * a draft is promoted on the next pass. Both writes are fenced: a pass whose run was superseded, or whose head
 * moved, does neither and re-polls. The hold is read again right before the mutation, because a person can
 * mark the PR ready and draft it again without moving its head. Deps are injectable for tests. */
export async function routeConvergedDraft(
  repo: string,
  number: number,
  st: PrState,
  protocol: MergeProtocol,
  deps: {
    readDraftHold: DraftHoldReader;
    review: () => ReturnType<typeof headReviewConvergence>;
    askReview: () => Promise<unknown>;
    /** Does this pass's run still own the PR, on the head it read? Re-read right before the mutation. */
    stillCurrent: () => Promise<boolean>;
    markReady: (repo: string, number: number, beforeMutate: () => Promise<boolean>) => Promise<boolean>;
    /** Records the head, only while this run owns the row; `false` = it no longer does. */
    recordPromotion: () => Promise<boolean>;
  },
): Promise<"repoll" | "draft" | "conflict" | "blocked" | "review-threads" | "review-findings"> {
  if ((await deps.readDraftHold(repo, number)) !== false) return "repoll";
  const next = convergedDraftVerdict(st, protocol);
  if (next === "waiting") return "repoll";
  if (next !== "promote") return next;
  const review = await deps.review();
  if (review === "findings") return "review-findings";
  if (review !== "converged") {
    if (review === "stale") await deps.askReview();
    return "repoll";
  }
  let current = await deps.stillCurrent();
  if (!current || !(await deps.recordPromotion())) return "repoll";
  const beforeMutate = async (): Promise<boolean> =>
    (current = await deps
      .readDraftHold(repo, number)
      .then(async (hold) => hold === false && (await deps.stillCurrent()))
      .catch(() => false));
  const marked = await deps.markReady(repo, number, beforeMutate).catch(() => false);
  return marked || !current ? "repoll" : "draft";
}

/** Frugal-CI fresh-head-run self-heal, shared by the `"waiting"` and `"draft"` merge verdicts
 * (issue #454). Both verdicts feed the same {@link freshHeadRunAction} decision — when the repo's
 * merge protocol wants a fresh head run and this head has not been nudged yet, produce one
 * (mark-ready / reopen) and record the head so we fire at most once per landing attempt. Returns
 * `true` only when the self-heal was **actually applied** (the caller should re-poll); returns
 * `false` when no self-heal applies **or** the action was selected but failed (`ok === false`, e.g.
 * missing permission / repo policy) — so a caller that gates escalation on this (the `"draft"`
 * branch) falls through to the actionable escalation instead of `continue`-looping forever on a
 * self-heal that can never succeed. One implementation so the two verdicts can never drift (attempt
 * de-dupe, persistence, logging). `ensure` is injectable for tests; production uses the real
 * {@link ensureFreshHeadRun}. */
/** Prefix of the `fresh_head_run_head` value recording an app-owned draft toggle INTENT for a head,
 * persisted BEFORE converting (PR #1480 review). It proves nothing about who converted the PR. */
export const TOGGLE_PENDING_PREFIX = "toggle-pending:";
/** Prefix recording that the app's convert-to-draft for a head actually HAPPENED (persisted right after
 * the convert succeeds, before the mark-ready). Only this phase may bypass the human-hold read. */
export const TOGGLE_CONVERTED_PREFIX = "toggle-converted:";

/** Prefix recording that the app is marking a converged draft ready on a head (issue #2063):
 * `promoted:<head>@<epoch ms>`. The promotion itself starts CI, so the fresh-head-run nudge holds off for
 * {@link PROMOTION_RUN_GRACE_MS} while that run registers. After that, a head still without a run (a repo
 * whose CI doesn't start on `ready_for_review`) gets its one ordinary nudge. */
export const PROMOTED_PREFIX = "promoted:";
export const PROMOTION_RUN_GRACE_MS = 5 * 60_000;

export function promotedMarker(head: string, atMs: number): string {
  return `${PROMOTED_PREFIX}${head}@${atMs}`;
}

/** Pure: what a `fresh_head_run_head` value tells the nudge about `head`. `holdOff`: a promotion's run may still
 * be registering. `nudgedHead`: the head that already got its nudge (a promotion is not one). A marker whose
 * time is unreadable or in the future never holds off, so it can't block a needed nudge. */
export function readNudgeMarker(value: string | null | undefined, head: string | null | undefined, nowMs: number): { holdOff: boolean; nudgedHead: string | null } {
  if (!value?.startsWith(PROMOTED_PREFIX)) return { holdOff: false, nudgedHead: value ?? null };
  const at = value.lastIndexOf("@");
  const age = nowMs - Number(at < 0 ? Number.NaN : value.slice(at + 1));
  return { holdOff: value.slice(PROMOTED_PREFIX.length, at) === head && age >= 0 && age < PROMOTION_RUN_GRACE_MS, nudgedHead: null };
}

/** Reads a PR's total draft-state transition count, `null` when unreadable (PR #1480 review). */
export type DraftTransitionCounter = (repo: string, number: number) => Promise<number | null>;

/** The persisted restore marker: `toggle-pending:<head>@<before>` (intent) or
 * `toggle-converted:<head>@<before>` (the app's convert is confirmed). */
/** Pure: whether the draft path should hand a pending restore marker to `maybeEnsureFreshHeadRun`.
 * Deliberately head-agnostic (issue #1594): after h0→h1 the app's own convert must still be restored;
 * ownership is proven by the transition-count snapshot there, not by the marker's head. */
export function hasPendingToggle(protocol: unknown, marker: string | null | undefined): boolean {
  return protocol !== null && protocol !== undefined && parseTogglePending(marker) !== null;
}

export function togglePendingMarker(head: string, transitionsBefore: number, converted = false): string {
  return `${converted ? TOGGLE_CONVERTED_PREFIX : TOGGLE_PENDING_PREFIX}${head}@${transitionsBefore}`;
}

/** Pure: parse a restore marker. A marker without a valid snapshot (`before: null`) can never prove the
 * current draft is the app's own convert, so its restore fails CLOSED into the hold-aware path. */
export function parseTogglePending(value: string | null | undefined): { head: string; before: number | null; converted: boolean } | null {
  const converted = value?.startsWith(TOGGLE_CONVERTED_PREFIX) === true;
  if (!converted && !value?.startsWith(TOGGLE_PENDING_PREFIX)) return null;
  const rest = (value ?? "").slice((converted ? TOGGLE_CONVERTED_PREFIX : TOGGLE_PENDING_PREFIX).length);
  const at = rest.lastIndexOf("@");
  if (at < 0) return { head: rest, before: null, converted };
  const n = Number(rest.slice(at + 1));
  return { head: rest.slice(0, at), before: rest.slice(at + 1) !== "" && Number.isInteger(n) && n >= 0 ? n : null, converted };
}

/**
 * The `waiting` verdict's two remedies, in their load-bearing order (issue #1478): the CI self-heal
 * runs FIRST and the head-current review ask is isolated, so a failing review request can never
 * starve the head run the required checks are waiting on (nor vice versa).
 */
export async function runWaitingRemedies(
  prKey: string,
  deps: { nudgeCi: (() => Promise<unknown>) | null; askReview: () => Promise<string> },
): Promise<void> {
  if (deps.nudgeCi) {
    try {
      await deps.nudgeCi();
    } catch (err) {
      console.warn(`[poller] fresh-head-run self-heal failed -> ${prKey}: ${err}`);
    }
  }
  try {
    const asked = await deps.askReview();
    if (asked !== "none" && asked !== "skipped") {
      console.log(`[poller] no head-current review while waiting -> review ${asked} -> ${prKey}`);
    }
  } catch (err) {
    console.warn(`[poller] head-current review ask failed -> ${prKey}: ${err}`);
  }
}

/** Records a `fresh_head_run_head` value for a GitHub mutation this run is ABOUT to make, only while the run
 * still owns a live row that wants the merge: one conditional write, so a replacement run never inherits a
 * predecessor's intent. `false` = nothing written, so don't mutate. Queued, so it is committed before the
 * mutation and can't be rolled back with another handler's suspended transaction. */
async function recordOwnedMarker(data: DataLayer, prKey: string, owner: string | null, marker: string | null): Promise<boolean> {
  const written = await serialSection(() =>
    data
      .open()
      .exec(
        `UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "process_key" IS ? AND "status" = 'waiting_merge' AND "merge_requested" IS NOT 0`,
        [marker, now(), prKey, owner],
      ),
  );
  return written.changed > 0;
}

/** Moves OUR marker `from` on to `to`, whichever run owns the row now: the marker describes the PR, not the
 * run, so a resubmission in between must neither keep a dead intent nor lose the proof that the app converted
 * the PR. A row holding any other value (a replacement's own marker) is left alone. */
async function replaceMarker(data: DataLayer, prKey: string, from: string, to: string | null): Promise<void> {
  await serialSection(() =>
    data.open().exec(`UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "fresh_head_run_head" IS ?`, [to, now(), prKey, from]),
  );
}

export async function maybeEnsureFreshHeadRun(
  data: DataLayer,
  repo: string,
  number: number,
  prKey: string,
  protocol: MergeProtocol,
  verdict: "ready" | "waiting" | "conflict" | "blocked" | "draft",
  st: PrState,
  pr: PullRequest,
  ensure: typeof ensureFreshHeadRun = ensureFreshHeadRun,
  readDraftHold: DraftHoldReader = (r, n) => fetchDraftHold(r, n, process.env.GITHUB_TOKEN ?? ""),
  readTransitionCount: DraftTransitionCounter = (r, n) => fetchDraftTransitionCount(r, n, process.env.GITHUB_TOKEN ?? ""),
  reopen: EvidenceReopen = (r, n, closedSinceMs, closedEventId, stillOwns) => reopenPullRequestWithRetry(r, n, { closedSinceMs, ...(closedEventId !== undefined ? { closedEventId } : {}), ...(stillOwns ? { stillOwns } : {}) }),
  /** A FRESH read of whether the PR is open, taken after the close intent is sampled (PR #1791 review). */
  readOpen: (repo: string, number: number) => Promise<boolean> = async (r, n) => classifyPrLiveness(await fetchPrState(r, n, process.env.GITHUB_TOKEN ?? "", { fresh: true })) === "open",
  /** Issue #2051: is the PR still on `st`'s head and owned by this run? Checked before the toggle marker and
   * right before the first GitHub mutation, so an unreviewed push never gets the CI run meant for `st`'s head.
   * Not applied to the restore of the app's own convert, which puts back the state the PR was in. */
  stillCurrent?: () => Promise<boolean>,
): Promise<boolean> {
  // APP-OWNED RESTORE INTENT (PR #1480 review): a draft toggle persists `toggle-pending:<head>` BEFORE
  // converting, so a convert whose mark-ready failed is reconciled on a later pass / after a restart —
  // and our own ConvertToDraftEvent is never misread as a human hold that wedges the PR in draft.
  let lastAction = pr.fresh_head_run_head;
  // NWF-CLOSED PR (issues #1257, #1782): a close+reopen nudge is in flight or closed this PR without
  // confirming the reopen. Reconcile its close intent; never re-nudge or read it as terminal while it stands.
  const intent = await readCloseIntent(data, prKey);
  if (intent !== null) {
    if (st.state === "open") {
      // Confirmed close and open again → the nudge ran: record its head. A request past its lease on an
      // open PR never landed → dropped, so the next pass re-nudges. A request inside its lease may still be
      // in flight (GitHub has not applied the close yet), so it is kept.
      // A completed nudge's head is recorded by `observeOpen` itself, before the intent is settled.
      await observeOpen(data, prKey, () => readOpen(repo, number));
      return false;
    }
    if (st.state !== "closed") return false;
    // An unconfirmed request on a closed PR is an UNKNOWN outcome (the close may have landed, or a person
    // closed it). Never reopen on its authority and never drop it: the merge path escalates on it.
    // A confirmed close without its close evidence (PR #1780) never reopens either: the merge path escalates.
    if (classifyClosedObservation(intent) !== "reopen") return false;
    const reopened = await reopenNwfClosed(data, intent, reopen, repo, number, LIVE_OWNER);
    console.log(`[poller] ${verdict} -> reopen of nwf-closed PR ${reopened ? "applied" : "FAILED (merge path escalates)"} -> ${prKey}`);
    return reopened;
  }
  // No intent on an OPEN PR (PR #1791 review): reconcile a stale terminal claim (a wave-gate abandonment
  // that never finished on a PR reopened under the same live owner) BEFORE nudging, or its tombstone
  // would veto every later close request. `observeOpen` revokes only a claim past its lease.
  if (st.state === "open") await observeOpen(data, prKey, () => readOpen(repo, number));
  const pending = parseTogglePending(lastAction);
  if (pending) {
    const pendingHead = pending.head;
    if (!st.isDraft) {
      if (!pending.converted) {
        // Intent only: the poller may have stopped BEFORE converting, so the nudge may never have
        // happened. Settle only on proof the toggle ran (transitions moved); an untouched count means
        // the toggle never happened → drop the intent and retry the nudge below; unreadable → retry later.
        const count = pending.before === null ? null : await readTransitionCount(repo, number).catch(() => null);
        if (count === null) return false;
        if (count === pending.before) {
          if (lastAction) await replaceMarker(data, prKey, lastAction, null);
          lastAction = null;
        } else {
          await recordRecoveredToggle(data, prKey, pendingHead);
          return false;
        }
      } else {
        // The app's convert happened and the PR is ready again (by us or a human): the nudge fired.
        await recordRecoveredToggle(data, prKey, pendingHead);
        return false;
      }
    } else {
      // Bind the bypass to the app's OWN, CONFIRMED convert: the marker must record that our convert
      // happened AND the timeline must hold exactly one more transition than before it. An intent-only
      // marker (interrupted before/around the convert — a person may have made this draft), a later
      // human convert, or an unreadable count → the hold-aware path, never override it.
      // HEAD CHANGE (issue #1594): the transition count does not depend on the head, so a CONFIRMED convert
      // for an older head still proves ownership when the count is exactly before+1 (a push landed between
      // our convert and mark-ready). Restore it and record the OLD head: the caller re-polls and the next
      // pass re-evaluates the fresh-head-run step for the new head (its head ≠ the recorded one).
      const ownConvert =
        pending.converted &&
        pending.before !== null &&
        (await readTransitionCount(repo, number).catch(() => null)) === pending.before + 1;
      if (ownConvert) {
        const restored = (await ensure(repo, number, "ready").catch(() => false)) === true;
        if (restored) await recordRecoveredToggle(data, prKey, pendingHead);
        console.log(`[poller] ${verdict} -> pending draft toggle restore ${restored ? "applied" : "failed"} -> ${prKey}`);
        return restored;
      }
    }
  }
  const nudge = readNudgeMarker(lastAction, st.headRefOid, Date.now());
  if (nudge.holdOff) return false;
  const tiedRun = tiedPostReadyChecks(st, protocol).length > 0;
  // A tie overrides the once-per-head rule, but only by a toggle: a repeated close+reopen could loop.
  const repeatedTie = tiedRun && st.headRefOid !== null && nudge.nudgedHead === st.headRefOid;
  const action = freshHeadRunAction(protocol, verdict, headRunPresenceCount(protocol, st), st.isDraft, {
    headRefOid: st.headRefOid,
    lastActionHeadRefOid: nudge.nudgedHead,
    tiedRun,
  });
  if (!action) return false;
  // HUMAN DRAFT HOLD (issue #1140, PR #1314 review): a `"ready"` self-heal UN-DRAFTS the PR, so it is a
  // promotion like any other and must honour the hold on EVERY caller, not only the ones that checked
  // first. Fails closed: an unreadable timeline (`null`) counts as held.
  if (action === "ready" && st.isDraft && (await readDraftHold(repo, number)) !== false) {
    console.log(`[poller] ${verdict} -> fresh head run (ready) refused: draft is on a human hold -> ${prKey}`);
    return false;
  }
  const beforeMutate = stillCurrent
    ? async (): Promise<boolean> => (action !== "ready" || !st.isDraft || (await readDraftHold(repo, number)) === false) && (await stillCurrent())
    : undefined;
  const owner = pr.process_key ?? null;
  let intentMarker: string | null = null;
  let toggleUnprovable = false;
  let onConverted: (() => Promise<void>) | undefined;
  let verifyConverted: (() => Promise<boolean | null>) | undefined;
  if (action === "toggle" && st.headRefOid) {
    // Snapshot the transition count BEFORE converting; unreadable → don't toggle (the restore could not
    // be proven app-owned later), fall back below like a refused toggle.
    const before = await readTransitionCount(repo, number).catch(() => null);
    if (before === null) {
      toggleUnprovable = true;
      console.log(`[poller] ${verdict} -> fresh head run (toggle) skipped: draft transitions unreadable -> ${prKey}`);
    } else {
      const head = st.headRefOid;
      if (stillCurrent && !(await stillCurrent())) {
        console.log(`[poller] ${verdict} -> fresh head run (toggle) skipped: head or owner changed -> ${prKey}`);
        return false;
      }
      const marker = togglePendingMarker(head, before);
      if (!(await recordOwnedMarker(data, prKey, owner, marker))) {
        console.log(`[poller] ${verdict} -> fresh head run (toggle) skipped: run no longer owns the PR -> ${prKey}`);
        return false;
      }
      intentMarker = marker;
      onConverted = () => replaceMarker(data, prKey, marker, togglePendingMarker(head, before, true));
      // The convert is ours only if it added exactly one transition to the pre-convert snapshot.
      // Unreadable → `null` (unknown, not disproven) so the convert evidence is still persisted.
      verifyConverted = async () => {
        const count = await readTransitionCount(repo, number).catch(() => null);
        return count === null ? null : count === before + 1;
      };
    }
  }
  const first = action === "reopen" ? false : toggleUnprovable ? false : await ensure(repo, number, action, onConverted, verifyConverted, undefined, undefined, undefined, beforeMutate).catch((): FreshHeadRunResult => false);
  if (first === "held") {
    // The PR was already draft (or the convert could not be proven ours): a person may be holding it.
    // Never un-draft or reopen it. Closer-look fix: "held" also covers an unreadable/ambiguous gh failure
    // where the draft state is UNKNOWN (possibly the app's own convert), so KEEP the toggle-pending marker:
    // its fail-closed restore (intent-only → hold-aware path) is the recovery intent; never record success.
    console.log(`[poller] ${verdict} -> fresh head run (toggle) left a draft alone: not provably the app's own convert -> ${prKey}`);
    return false;
  }
  if (first === "stranded") {
    console.log(`[poller] ${verdict} -> fresh head run (toggle) stranded the PR in draft; restore pending -> ${prKey}`);
    return false;
  }
  // Issues #1257, #1782: a close+reopen records a `close-requested` intent BEFORE closing and confirms it
  // once the close lands, so the next pass / the merge path reopens (or escalates) instead of abandoning.
  const reopenHeadNow = st.headRefOid;
  let closingStarted = false;
  let closedPersisted = false;
  // The generation of THIS close attempt (PR #1791 review): a fresh one per attempt, so a same-head retry's
  // intent is never confirmed, settled or reopened on by an earlier attempt's late cleanup.
  let requestId: string | undefined;
  // With no head SHA there is no intent to record, so the destructive close is vetoed outright. A run that
  // lost the row, or is no longer live, vetoes too (checked in the same statement as the intent write).
  const onClosing = !reopenHeadNow
    ? async () => {
        throw new Error(`reopen refused: no head SHA to record recovery evidence for ${prKey}`);
      }
    : async () => {
        if (stillCurrent && !(await stillCurrent())) throw new Error(`reopen refused: head or owner of ${prKey} changed`);
        requestId = newCloseRequestId();
        const requested = await requestClose(data, prKey, reopenHeadNow, { owner, requireLiveOwner: LIVE_OWNER, requestId });
        if (!requested) throw new Error(`close intent not recorded: run no longer owns ${prKey}, is no longer live, or another close is pending`);
        closingStarted = true;
      };
  // PR #1780: this operation's close evidence, recorded with the confirmed close so every recovery reopen
  // is bound to nwf's own close, never to a later same-account manual re-close.
  let evidence: CloseEvidence | undefined;
  const onClosed = reopenHeadNow
    ? async (closedSinceMs: number, closedEventId?: number, observedAt?: string) => {
        evidence = { closedSinceMs, ...(closedEventId !== undefined ? { closedEventId } : {}), ...(observedAt !== undefined ? { observedAt } : {}) };
        if (await confirmClosed(data, prKey, reopenHeadNow, evidence, requestId)) closedPersisted = true;
      }
    : undefined;
  // PR #1780: re-prove this operation's intent and the owner's liveness after the closer read, right before
  // the reopen — a run cancelled (or an intent settled) meanwhile never reopens the PR.
  const stillOwns = reopenHeadNow ? closeIntentGuard(data, prKey, reopenHeadNow, ["close-requested", "closed-observed"], LIVE_OWNER, () => requestId) : async () => false;
  const runReopen = async (): Promise<FreshHeadRunResult> => await ensure(repo, number, "reopen", undefined, undefined, onClosing, { stillOwns }, onClosed).catch((): FreshHeadRunResult => false);
  let result: FreshHeadRunResult = first;
  let applied: FreshHeadRunAction = action;
  if (action === "reopen") result = await runReopen();
  // Issue #1478: a refused draft toggle falls back to close+reopen where the protocol allows it.
  if (result === false && action === "toggle" && protocol.freshHeadRun === "ready-or-reopen" && !repeatedTie) {
    applied = "reopen";
    result = await runReopen();
  }
  if (result === "unconfirmed") {
    // An ambiguous close whose outcome is unreadable MAY have landed. Keep the `close-requested` intent:
    // the merge path escalates a closed PR carrying it rather than abandoning it as a human close.
    console.warn(`[poller] ${verdict} -> fresh head run (reopen) close outcome unknown; reconciliation pending -> ${prKey}`);
    return false;
  }
  if (result === false && applied === "reopen" && closingStarted && reopenHeadNow) {
    // The close was DISPROVEN (refused, no-op, or provably not landed): drop this request so a later human
    // close is not mistaken for ours. Conditional on state and head: a confirmed close is never dropped.
    await settleCloseIntent(data, prKey, reopenHeadNow, ["close-requested"], requestId).catch(() => false);
  }
  if (result === "closed") {
    // "closed" means the close was CONFIRMED. Make sure the intent says so (retrying a failed write), so
    // the app's own close is never mistaken for a human one.
    // With no evidence (onClosed never ran) the close is still recorded, evidence-less: recovery then refuses
    // to reopen and the merge path escalates — never abandoned, never reopened unbound (PR #1780).
    for (let i = 0; reopenHeadNow && !closedPersisted && i < 3; i++) {
      if (await confirmClosed(data, prKey, reopenHeadNow, evidence, requestId).catch(() => false)) closedPersisted = true;
    }
    if (reopenHeadNow && !closedPersisted) console.error(`[poller] ${verdict} -> nwf closed the PR but could not record the confirmed close -> ${prKey}`);
    console.warn(`[poller] ${verdict} -> fresh head run (reopen) closed the PR but could not reopen it; reopen pending -> ${prKey}`);
    return false;
  }
  const ok = result === true;
  const restoreMarker = async (): Promise<void> => {
    if (intentMarker !== null) await replaceMarker(data, prKey, intentMarker, lastAction ?? null).catch(() => undefined);
  };
  // A failed close+reopen keeps its intent (the close may have landed on a timeout).
  if (st.headRefOid && ok && applied === "reopen" && closingStarted && reopenHeadNow) {
    // Settle this operation's intent (either phase) and record the head the nudge ran for.
    // Recorded and settled together, head first (PR #1791 review), bound to this attempt's generation.
    await completeNudge(data, prKey, reopenHeadNow, ["close-requested", "closed-observed"], requestId);
  } else if (st.headRefOid && !ok && action === "toggle" && applied === "reopen" && !closingStarted) {
    // The reopen fallback never started closing (refused, or VETOED because a resubmission took the row). Restore the
    // pre-toggle value over our own intent only, never over a replacement's recovery marker.
    await restoreMarker();
  } else if (st.headRefOid && ok) {
    // A completed toggle/ready nudge supersedes any older close attempt (PR #1791 review), so that attempt's
    // delayed confirmation can never resurrect an intent that would overwrite this head.
    await recordRecoveredToggle(data, prKey, st.headRefOid);
  } else if (st.headRefOid && action === "toggle" && applied !== "reopen" && !closingStarted) {
    // A refused toggle (nothing converted) clears the pending intent.
    await restoreMarker();
  }
  console.log(`[poller] ${verdict} -> fresh head run (${applied}) ${ok ? "requested" : "skipped"} -> ${prKey}`);
  return ok;
}

/** How long a TERMINAL (`converged`/`abandoned`) held row stays eligible for the held-queue withdrawal
 * pass after its last update. Live rows are always eligible. */
export const HELD_WITHDRAWAL_TERMINAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The held (`merge_requested = 0`) rows whose landing-queue entry may still be outstanding (issue #1140,
 * PR #1314 review). Bounded so the per-pass cost tracks the LIVE workload, not the ever-growing history
 * of review-only loops: (1) one SQL read selects held, unmerged rows that ever recorded a queue attempt
 * (`EXISTS` on the indexed `merges.pr_key`) and are either non-terminal or updated within
 * {@link HELD_WITHDRAWAL_TERMINAL_WINDOW_MS}; (2) ONE batched ledger read for those keys (no N+1); (3)
 * only rows with an {@link outstandingQueueEntry} are returned. Exported for tests. */
export async function heldQueueWithdrawalCandidates(data: DataLayer, nowMs: number = Date.now()): Promise<PullRequest[]> {
  const cutoff = new Date(nowMs - HELD_WITHDRAWAL_TERMINAL_WINDOW_MS).toISOString();
  const db = data.open();
  const rows = await db.query<PullRequest>(
    `SELECT p.* FROM "pull_requests" p WHERE p."merge_requested" = 0 AND p."status" <> 'merged'
       AND (p."status" NOT IN ('converged', 'abandoned') OR p."updated_at" >= ?)
       AND EXISTS (SELECT 1 FROM "merges" m WHERE m."pr_key" = p."pr_key" AND m."outcome" IN ('queued', 'enqueue-posted'))
     ORDER BY p."pr_key"`,
    [cutoff],
  );
  if (rows.length === 0) return [];
  const keys = rows.map((r) => r.pr_key);
  const ledger = await db.query<{ id: number; pr_key: string; outcome: string; at: string; detail: string | null }>(
    `SELECT "id", "pr_key", "outcome", "at", "detail" FROM "merges" WHERE "pr_key" IN (${keys.map(() => "?").join(", ")})`,
    keys,
  );
  const byKey = new Map<string, typeof ledger>();
  for (const m of ledger) {
    const list = byKey.get(m.pr_key) ?? [];
    list.push(m);
    byKey.set(m.pr_key, list);
  }
  // Expired reservations are NOT reclaimed here (issue #1140): this is a superset pre-filter; the
  // locked per-PR {@link hasOutstandingQueueEntry} asks GitHub before reclaiming one.
  return rows.filter((r) => outstandingQueueEntry(byKey.get(r.pr_key) ?? [], nowMs, { reclaimExpired: false }) !== null);
}

/** Merge-stage poll pass (SPEC §11). Four durable waits, each keyed off the PR's `status`, are
 * advanced by correlating a message — mirroring the review-ready pattern so the process owns
 * the wait and this glue only signals when a GitHub condition is met:
 *   • waiting_deps  → every declared dependency has merged        → `deps-cleared`
 *   • waiting_merge → GitHub settled the PR as mergeable/blocked  → `merge-ready` {mergeState}
 *   • waiting_lane  → predecessor in same exclusion lane merged    → re-arm `waiting_merge`
 *   • queued        → the queued PR landed → `merge-landed`; or it conflicts (DIRTY) → `merge-evicted`
 * On publish we flip status to the transient `merging` (which no branch scans) so a slow pass
 * can't double-signal, exactly as `pollReviews` flips to `converging`; `flipToMergingThenPublish`
 * reverts the flip if the publish fails so a failed handoff can't wedge the PR.
 *
 * EVERY branch first runs {@link advanceIfTerminalOutOfBand} — one shared "is this PR already
 * terminal (merged/closed) out-of-band?" pre-check — so no merge stage can silently strand when a PR
 * is landed/closed outside the loop (the `waiting_deps` self-merged wedge, #368). */
/** Durably hand a `waiting_merge` PR back into the canonical convergence loop (issue #921, PR #922
 * review): flip the row to `waiting_review` FIRST (so a review landing in the start window is still
 * collected by `pollReviews` — it scans on `waiting_review`, not on instance liveness), RETIRE the
 * live merge instance (while the row's `process_key` names a non-terminal merge instance, `submitPr`'s
 * idempotency gate classifies the PR `alreadyRunning` and starts NOTHING — the cancel flips the derived
 * tracking status terminal so the gate falls through), then `submitPr` re-opens the PR into a fresh
 * convergence instance (round 1). The review-round agent's backlog IS the open threads: it fixes or
 * pushes back, replies, and resolves them; on `converged` the converge-gate re-verifies zero
 * unresolved threads and `pr.finalize` re-enters the merge stage — merging resumes automatically.
 *
 * The escalation-steward opt-in is carried through the resubmission (PR #922 review): `submitPr`
 * defaults `autoResolveEscalations` to false and overwrites the row's flag on reopen, so an opted-in PR
 * would silently lose automated escalation resolution merely because late review threads appeared.
 *
 * RETRYABLE on failure, with creation and retirement recovered SEPARATELY (PR #944 review): if no
 * successor is created, the row is restored to `waiting_merge` naming the still-LIVE merge owner, so
 * the next pass simply retries. Once a successor is published the row is never demoted; retiring the
 * captured merge key is retried by {@link retireHandedOffMergeLoop}. Exported for tests. */
export async function handoffWaitingMergeToConvergence(
  data: DataLayer,
  engine: EngineClient,
  pr: PullRequest,
  logContext: string,
) {
  const prKey = pr.pr_key;
  const mergeKey = pr.process_key != null ? String(pr.process_key) : null;
  try {
    // `waiting_since` stamps the review-wait start (the review freshness itself is `last_review_id` +
    // the stale-head guard, issue #920 — an unconsumed review on the CURRENT head is a valid verdict).
    // FENCE the staging write on the captured owner (PR #944 review): if a cancel/resubmit replaced the
    // owner while this pass awaited GitHub, the replacement owns the row (possibly parked on a stage such
    // as `waiting_deps`) — re-staging it to `waiting_review` would strand it outside its stage's scan.
    // The STAGE side of the fence is an allowlist (PR #944 round-6 review), not "unchanged since this
    // pass read the row": a restart mid-handoff can strand the row at a handoff-transient stage
    // (`waiting_review`, or keyless at `converging` after a phantom null-key publish) outside the
    // `waiting_merge` recovery scan, and an unchanged-stage fence would skip it forever. The fence
    // admits (a) the LIVE merge stages the merge poller scans (`waiting_merge`, `waiting_lane`) and
    // (b) a KEYLESS row at a handoff-transient stage — there is no live owner to protect, and the
    // rollback below restores the live merge stage so the next pass re-drives the handoff. A
    // successor-owned row (`converging` naming the fresh convergence instance) still fails the OWNER
    // check and is never demoted; a predecessor-owned `waiting_review` row is mid-handoff and is left
    // for `retryPendingRetirements`, not re-staged.
    const fresh = await prs(data).get(prKey);
    const freshOwner = fresh?.process_key != null ? String(fresh.process_key) : null;
    const HANDOFFABLE_STAGES = new Set(["waiting_merge", "waiting_lane"]);
    const HANDOFF_TRANSIENT_STAGES = new Set(["waiting_review", "converging"]);
    const stageOk =
      HANDOFFABLE_STAGES.has(String(fresh?.status)) ||
      (freshOwner == null && HANDOFF_TRANSIENT_STAGES.has(String(fresh?.status)));
    if (!fresh || freshOwner !== mergeKey || !stageOk) {
      console.log(`[poller] ${logContext} handoff ${prKey}: owner/stage changed (${freshOwner}/${fresh?.status}); skipping`);
      return;
    }
    // ONE pending predecessor retirement at a time (PR #944 review): while an earlier predecessor's
    // retirement is unconfirmed, never start another handoff — a second key would overwrite the first
    // and leave that live loop untracked. `retryPendingRetirements` clears it first. A KEYLESS owner
    // row is exempt (PR #944 round-6 review): there is no live owner to protect — the pending key names
    // the predecessor the ORIGINAL handoff stranded, and this recovery handoff re-stages against THAT
    // SAME key, so nothing is overwritten.
    const pendingKey = fresh.retire_pending_key != null ? String(fresh.retire_pending_key) : "";
    if (pendingKey !== "" && mergeKey != null && pendingKey !== mergeKey) {
      console.log(`[poller] ${logContext} handoff ${prKey}: predecessor ${pendingKey} retirement pending; deferring`);
      return;
    }
    const handoffTs = now();
    // Persist the retirement INTENT in the same write that stages the handoff (PR #944 review), so a
    // restart after successor publication can never lose the predecessor's key. The retry pass only
    // acts once the row's owner is no longer this key (i.e. the successor is published); a rollback
    // clears it.
    // The successor loop arms its own waits (issue #1407): drop the predecessor's key — in ONE
    // transaction with the staging write, fenced on the owner/stage read above (#1593 review), so a
    // cancel/resubmit that replaced the owner and armed K2 since that read keeps K2.
    const staged = await transitionWithReadinessWait(
      data,
      prKey,
      { owner: freshOwner, strict: true, status: String(fresh.status) },
      "",
      {
        status: "waiting_review",
        waiting_since: handoffTs,
        updated_at: handoffTs,
        ...(mergeKey != null ? { retire_pending_key: mergeKey } : {}),
      },
    );
    if (!staged) {
      console.log(`[poller] ${logContext} handoff ${prKey}: owner/stage changed before staging; skipping`);
      return;
    }
    // SUCCESSOR FIRST, then retire (issue #943). The old order — cancel the merge instance, THEN
    // `submitPr` — orphaned nanobpm/nano-bpm#1452: the derived tracking status folds the cancel in
    // asynchronously, so `submitPr` still read the row's `process_key` as a LIVE owner, returned
    // `alreadyRunning`, and started NOTHING — the merge loop was gone, no convergence loop took over,
    // no human was told. Now the live merge instance hands back as the exact owner (`handoffFrom`, the
    // #939 channel), so the successor exists before the predecessor is retired.
    const res = await submitPr(
      data,
      engine,
      { repo: pr.repo, number: pr.number, url: pr.url, prKey },
      [],
      // The run's persisted round budget (issue #1088), resolved under the submit lock.
      PERSISTED_MAX_ROUNDS,
      false,
      null,
      false,
      pr.auto_resolve_escalations === 1,
      undefined,
      mergeKey,
      // Operator steering (issue #956 review): re-supply the run's durable instruction text so the
      // merge→convergence handoff never starts an unsteered replacement loop.
      null,
      typeof pr.custom_instructions_text === "string" ? pr.custom_instructions_text : null,
    );
    const successor = "processKey" in res ? res.processKey : null;
    if (successor == null) {
      // Deduped against a REPLACEMENT owner (a cancel/resubmit landed while this pass awaited GitHub):
      // the live replacement owns the row now — never overwrite its key with the stale merge key.
      const current = await prs(data).get(prKey);
      if (current?.process_key != null && String(current.process_key) !== mergeKey) {
        console.log(`[poller] ${logContext} handoff ${prKey}: replaced by ${current.process_key}; leaving it as owner`);
        return;
      }
      // No successor was started — never retire the merge loop into nothing.
      throw new Error("convergence hand-off started no successor instance");
    }
    // The successor is PUBLISHED: from here on the row is convergence-owned and must never be demoted
    // back to `waiting_merge` (PR #944 review) — a retirement failure is recovered separately, against
    // the CAPTURED merge key, without touching the successor's row.
    if (mergeKey != null) await retireHandedOffMergeLoop(data, engine, prKey, mergeKey, successor, logContext);
    console.log(`[poller] ${logContext} -> handed back into convergence (${successor}) -> ${prKey}`);
  } catch (err) {
    // CREATION failed (submitPr threw or started nothing): roll back to the prior owner. The merge
    // instance was NOT retired, so it stays LIVE and keeps owning the PR — restore BOTH the stage and
    // its `process_key` (a null-successor reopen may already have overwritten the key with NULL), so
    // the next pass re-attempts the handoff against the right instance. A row that had no owner key
    // (an earlier unfinished handoff) stays keyless: the NULL key is the durable "unfinished handoff"
    // marker the dead-owner guard in `pollMerges` keys on. Best-effort: a failed restore is only logged.
    console.error(`[poller] ${logContext} handoff ${prKey}: ${err}`);
    try {
      // FENCE the rollback on the captured owner (PR #944 review): if a replacement took the row while
      // we awaited, it owns the PR — restoring the stale merge key would point tracking at a retired loop.
      const current = await prs(data).get(prKey);
      if (current?.process_key != null && String(current.process_key) !== mergeKey) {
        console.log(`[poller] ${logContext} handoff ${prKey}: owner changed to ${current.process_key}; no rollback`);
        return;
      }
      await prs(data).update(prKey, {
        status: "waiting_merge",
        ...(mergeKey != null ? { process_key: mergeKey, retire_pending_key: null } : {}),
        updated_at: now(),
      });
    } catch (restoreErr) {
      console.error(`[poller] ${logContext} handoff ${prKey}: restore waiting_merge: ${restoreErr}`);
    }
  }
}

/** Retire the predecessor merge loop after its convergence successor is published (issue #943, PR #944
 * review). Bounded retry against the CAPTURED merge key; a persistent failure is logged loudly but never
 * rolls the successor-owned row back. Exported for tests. */
export async function retireHandedOffMergeLoop(
  data: DataLayer,
  engine: Pick<EngineClient, "cancelInstance">,
  prKey: string,
  mergeKey: string,
  successor: string,
  logContext: string,
  attempts = 2,
): Promise<boolean> {
  const reason = `merge loop handed back to convergence (${logContext}) -> successor ${successor}`;
  for (let i = 1; i <= attempts; i++) {
    try {
      await terminatePrLoop(data, engine, prKey, mergeKey, reason, true);
      await setRetirePending(data, prKey, mergeKey, false);
      return true;
    } catch (err) {
      console.error(`[poller] ${logContext} handoff ${prKey}: retire merge ${mergeKey} attempt ${i}/${attempts}: ${err}`);
    }
  }
  // Persist the pending retirement so later passes keep retrying it (never drop the predecessor key —
  // a live merge loop could fire its timeout and overwrite the successor-owned row).
  await setRetirePending(data, prKey, mergeKey, true);
  return false;
}

/** Durably mark/clear a pending predecessor retirement. Clearing is fenced on the key so a newer
 * pending retirement is never wiped by an older one's success. Best-effort (logged). */
async function setRetirePending(data: DataLayer, prKey: string, mergeKey: string, pending: boolean): Promise<void> {
  try {
    const row = await prs(data).get(prKey);
    if (!row) return;
    if (pending) await prs(data).update(prKey, { retire_pending_key: mergeKey, updated_at: now() });
    else if (row.retire_pending_key != null && String(row.retire_pending_key) === mergeKey)
      await prs(data).update(prKey, { retire_pending_key: null, updated_at: now() });
  } catch (err) {
    console.error(`[poller] ${prKey}: persist retire-pending ${mergeKey}: ${err}`);
  }
}

/** Record a merge-loop conflict episode and file split issues for hot files (issue #1498). Never throws. */
export async function trackConflictHotspot(data: DataLayer, repo: string, number: number, headSha: string, token: string): Promise<void> {
  try {
    // The base ref is resolved lazily inside the recorder's first-observation guard (PR #1506 review), so a
    // repeat observation of an already-recorded DIRTY head makes no metadata request.
    const baseRef = async () => (await fetchPrMeta(repo, number, token).catch(() => null))?.baseRef ?? null;
    const recorded = await recordConflictObservation(
      data,
      { repo, prNumber: number, headSha, baseRef },
      (r, n, base, sha) => conflictingFilesAgainstBase(r, n, base, sha, token),
    );
    // Filing is NOT gated on a new episode: it runs as its own poller pass (fileConflictHotspotIssues).
    // Not awaited (PR #1506 review): advisory filing must never delay the poller's merge work.
    if (recorded) void fileConflictHotspotIssues(data, token);
  } catch (err) {
    console.warn(`[hotspots] ${repo}#${number}: ${err}`);
  }
}

/** The independent, idempotent split-issue filing pass (issue #1498): every poll, so a failed or
 * interrupted filing is retried even when no new conflict episode is recorded. Never throws. */
let filingInFlight = false;
export async function fileConflictHotspotIssues(data: DataLayer, token: string): Promise<void> {
  if (filingInFlight) return;
  filingInFlight = true;
  try {
    await fileHotspotIssues(
      data,
      (r, title, body) => createIssue(r, title, body, token),
      (r, marker) => findIssuesByMarker(r, marker, token),
      { nowMs: Date.now(), filerLogin: () => fetchViewerLogin(token) },
    );
  } catch (err) {
    console.warn(`[hotspots] filing pass: ${err}`);
  } finally {
    filingInFlight = false;
  }
}

export async function pollMerges(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  engineRest?: EngineRest,
  opts: { forkCiApproved?: ReadonlySet<string> } = {},
) {
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;
  // 0) Pending predecessor retirements from earlier hand-offs (PR #944 review).
  try {
    await retryPendingRetirements(data, engine);
    await retryPendingRollbacks(data, engine);
  } catch (err) {
    console.error(`[poller] retire-retry: ${err}`);
  }
  // 0a) Conflict hot-spot split issues (issue #1498): its own idempotent pass, independent of episodes.
  // Started, NOT awaited (PR #1506 review): the advisory GitHub writes/searches are unbounded in
  // count, so awaiting them could starve merge/dependency reconciliation. The in-flight guard keeps
  // at most one pass running; it never throws.
  void fileConflictHotspotIssues(data, token);
  // 0b) Overlap ordering is soft (issue #1397): re-evaluate it by readiness BEFORE the dependency
  // check, so a ready follower behind a not-ready leader is released (the edge reversed) this pass.
  try {
    await reevaluateOverlapOrdering(data, token);
  } catch (err) {
    console.error(`[poller] overlap re-evaluate: ${err}`);
  }
  // One overlap cache for the whole pass (issue #1416): policy + projection read once, not per PR.
  const overlapPass = newOverlapPassCache();
  // 1) Dependencies merged?
  const depsVisited = new Set<string>();
  for (const pr of await prs(data).find({ status: "waiting_deps" })) {
    const prKey = pr.pr_key;
    // Marked visited only once block 1 has DECIDED (no throw): a waiter whose own GitHub read fails
    // stays eligible for the engine-side reconcile below in this same pass (issue #1489 review).
    depsVisited.add(prKey);
    try {
      // Out-of-band terminal FIRST: a PR merged/closed outside the loop while parked at `wait-deps`
      // must converge even if its declared deps never clear (the #368 wedge). `wait-deps` subscribes
      // only `deps-cleared`, so the shared pre-check publishes exactly that.
      // Publish only into an OPEN `wait-deps` subscription (PR #1137 review) — on BOTH `deps-cleared`
      // paths, the out-of-band-terminal one included. `pr.merge` writes `waiting_deps` BEFORE its job
      // completes and the token reaches `wait-deps`; publishing in that window drops `deps-cleared`
      // and flips the row to `merging`, which no pass scans, so the PR would sit until the 24h
      // dependency timeout. Unknown (transport) → retry next pass. The terminal path still bypasses
      // the dependency check below (a landed/closed PR's deps are moot).
      const depsWaitOpen = async (): Promise<boolean> => {
        if (!rest) return true;
        const owner = pr.process_key != null ? String(pr.process_key) : "";
        if (owner === "") return false;
        return (await messageSubscriptionOpen(rest.base, rest.headers, owner, "deps-cleared", prKey)) === true;
      };
      // A failed owner/subscription check (null or stale `process_key`, e.g. a row rebuilt by
      // `ensurePr`) is NOT a decision: leave the row to the engine-derived reconcile below, which
      // keys on the live subscription instead of the read model (PR #1492 review).
      if (!(await depsWaitOpen())) {
        depsVisited.delete(prKey);
        continue;
      }
      if (await advanceIfTerminalOutOfBand(data, engine, pr, token)) continue;
      // Readiness-first leaders + head-of-line cap (issue #1279): re-evaluate this PR's automatic
      // overlap edges now that it is ready, before the dependency check below reads them.
      await reconcileOverlapLeaders(data, prKey, token, { pass: overlapPass }).catch((err) => console.warn(`[overlap] ${prKey}: ${err}`));
      // Read + publish under the PR's dependency lock so a concurrent adoption's prerequisite
      // additions land wholly before or wholly after this decision (issue #1007 review, round 6).
      // Re-check the subscription INSIDE the lock (PR #1400 review): a dependency-wait timeout that
      // fired after the outer check closed `wait-deps`; publishing now would drop `deps-cleared` and
      // strand the row at `merging`. The timeout's restoration holds this same lock, so it and this
      // publish are serialised — whichever runs second sees the other's effect.
      const cleared = await withDependencyLock(prKey, async () => {
        if (!(await depsWaitOpen())) {
          depsVisited.delete(prKey);
          return false;
        }
        if ((await firstPendingDependency(data, prKey, token)) !== null) {
          // Waiting on another PR must not keep a SHARED repo-lock hold (issue #1316 review): A holding
          // while it waits on B, with an exclusive run X queued behind A and B queued behind X, is a
          // cycle no re-check breaks. Park it; it is taken back below once the deps clear.
          await parkPrRunSharedHold(data, engine, prKey, { status: "waiting_deps", processKey: pr.process_key });
          return false;
        }
        // Leave `waiting_deps` only once the hold is back; otherwise stay parked (the request keeps its place).
        if (!(await reacquireParkedPrRunLock(data, engine, prKey, undefined, { status: "waiting_deps", processKey: pr.process_key }))) return false;
        await flipToMergingThenPublish(data, engine, prKey, "waiting_deps", {
          name: "deps-cleared",
          correlationKey: prKey,
          variables: {},
        });
        return true;
      });
      if (!cleared) continue;
      console.log(`[poller] deps cleared -> ${prKey}`);
    } catch (err) {
      depsVisited.delete(prKey);
      console.error(`[poller] deps ${prKey}: ${err}`);
    }
  }

  // 1b) Engine-side reconcile (issue #1489): wake every merge loop parked at `wait-deps` whose
  // dependencies are all satisfied, even when its read-model row is not `waiting_deps` (so block 1
  // never visits it). Derived from the ENGINE's open `deps-cleared` subscriptions, not the read model.
  if (rest) {
    try {
      await reconcileStrandedDepsWaiters(data, engine, token, rest.base, rest.headers, depsVisited);
    } catch (err) {
      console.error(`[poller] deps reconcile: ${err}`);
    }
  }

  // 2) Mergeable / blocked?
  for (const pr of await prs(data).find({ status: "waiting_merge" })) {
    const { repo, number, pr_key: prKey } = pr;
    try {
      // Opt into the review-threads probe so a `BLOCKED` merge state is classified by its real
      // cause (issue #921): unresolved review threads (branch protection
      // `required_conversation_resolution`) surface as the `review-threads` verdict below instead
      // of polling as "waiting" until the mergeable-wait timer escalates the misleading
      // "mergeability never settled". One extra GraphQL read per pass per waiting PR.
      let st = await fetchPrState(repo, number, token, { withReviewThreads: true });
      if (st === null) continue; // no transport → skip this PR (others may still advance)
      // Out-of-band terminal (merged/closed) → the shared pre-check publishes `merge-ready {ready}`,
      // routing through `gw-mergeable → attempt-merge` whose idempotent already-merged check completes
      // the loop (`mark-merged`) and whose closed short-circuit abandons a PR closed without merging
      // (#342/#350). Reuse the `st` we just read so we don't double-fetch. This is the proven terminal
      // path the whole class (#368) now shares.
      if (await advanceIfTerminalOutOfBand(data, engine, pr, token, st)) continue;
      // DEAD-OWNER guard (PR #922 review, round 5): a `waiting_merge` row with `process_key === null`
      // has NO live owner — the unfinished-handoff shape {@link handoffWaitingMergeToConvergence}
      // leaves when its `submitPr` failed after the merge instance was retired (the restore nulls the
      // key to mark exactly this). The verdict switch below must NOT run against it: every arm ends in
      // `flipToMergingThenPublish`, which would publish `merge-ready`/`merge-evicted`/remediation
      // correlated to a merge instance that no longer exists — the message is dropped and the row wedges
      // at the transient `merging` with no live owner (a fresh `ready`/`conflict`/`blocked` verdict after
      // the threads cleared is exactly the case the retry-restore leaves behind). Persist the handoff
      // INDEPENDENTLY of the current GitHub verdict: re-establish a live convergence owner FIRST,
      // publishing nothing. Keying on the NULL key — not on the terminal `derived_status` — is what
      // keeps a HUMAN cancel of a parked merge wait (which leaves `process_key` naming the terminated
      // instance) OUT of this path: a cancelled run must stay cancelled, never auto-resurrected. A
      // normal merge wait always carries a live `process_key`, so this fires only on the
      // ownerless-handoff shape. Placed after the out-of-band terminal pre-check so a merged/closed PR
      // still takes the proven terminal path first.
      if (pr.process_key == null) {
        await handoffWaitingMergeToConvergence(data, engine, pr, "dead merge owner (unfinished handoff)");
        continue;
      }
      // HUMAN-CANCEL guard (PR #922 review, round 5): a `waiting_merge` row whose `process_key` names a
      // TERMINAL merge instance (`derived_status` folded to `abandoned`) was cancelled out-of-band. The
      // verdict switch must NOT run against it either — publishing `merge-ready`/`merge-evicted`/
      // remediation to the dead instance is dropped and wedges the row at `merging` (the reviewer's "a
      // new conflict or check failure likewise sends remediation to the dead owner"). Unlike the
      // unfinished-handoff shape above, a cancelled run must NOT be resurrected into convergence — the
      // abandon protocol exists to stop exactly that orphaned side effect — so it is simply SKIPPED
      // (left cancelled) with nothing published. A LIVE parked merge wait reads a non-terminal
      // `derived_status` (`waiting_merge` ∈ activeStatuses), so this fires only on the cancelled shape.
      const trackedMerge = await prsTracking(data).get(prKey);
      if (trackedMerge && TERMINAL_STATUSES.includes(trackedMerge.derived_status)) {
        console.log(`[poller] merge owner terminal (cancelled) — leaving ${prKey} abandoned, no merge message published`);
        continue;
      }
      // MERGE-INTENT HOLD (issue #1140): an operator who re-ran `converge --autoMerge=false` against a
      // loop already in its merge stage withdrew merge intent (`submitPrCritical` stamps
      // `merge_requested = 0` on the adopted merge-loop row). Publish nothing that could advance it to
      // `attempt-merge`; the land-time worker refuses it too (workers/merge), so the stall-probe path
      // cannot land it either. The row stays scanned, so a later `--autoMerge=true` resubmit resumes it.
      if (pr.merge_requested === 0) {
        console.log(`[poller] merge intent withdrawn (autoMerge=false) -> holding, not merging -> ${prKey}`);
        continue;
      }
      // Gate on GitHub's DIRTY state, not the routing verdict: a DIRTY head with a red required check
      // classifies as `blocked`, yet it is still a conflict episode (PR #1506 review).
      // Recorded BEFORE the lock gate (PR #1506 review): a failed reacquire must not drop an episode
      // GitHub already reported — the head may move before the lock is back.
      if (st.mergeStateStatus === "DIRTY" && st.headRefOid) {
        // Issue #1498: record the conflict episode with its files (once per head) and file a split
        // issue for any file that crossed the hot-spot threshold. Fire-and-forget — it never delays
        // or changes the merge routing below.
        void trackConflictHotspot(data, repo, Number(number), st.headRefOid, token);
      }
      // LOCK GATE (issue #1316 review): a PR whose shared hold was parked in `waiting_deps` can reach this
      // wait WITHOUT the deps-cleared reacquire — a human answer after `wait-deps-timeout` routes straight
      // to `arm-merge`. Every merge verdict below dispatches work (merge, fix-ci, rebase), so none is
      // published until the hold is back; the request keeps its place and is retried next pass.
      if (!(await reacquireParkedPrRunLock(data, engine, prKey, undefined, { status: "waiting_merge", processKey: pr.process_key }))) {
        console.log(`[poller] ${prKey} waiting to take back its repo lock before any merge work`);
        continue;
      }
      // Load the repo's merge protocol ONCE per PR iteration and pass it into the classifier so the
      // protocol-aware backstop (#392) can gate a red DECLARED-required check even when GitHub reports
      // the PR as UNSTABLE. The same handle is reused by the frugal-CI fresh-head-run branch below.
      const policy = await loadMergeProtocolChecked(repo, token).catch(() => null);
      // An unreadable descriptor gates like the default one, but proves no check optional (issue #2064).
      const protocol = (await withGithubRequiredChecks(policy, repo, token)) ?? DEFAULT_MERGE_PROTOCOL;
      // Issue #2064: the `merge-ready` payload must not list a cancelled check that is not required.
      st = withoutNonRequiredCancelled(st, protocol);
      let verdict = classifyMergeability(st, protocol);
      // Issue #1465: a person's pending queue removal takes precedence over EVERY mergeability-specific
      // remedy (branch update, fix-ci, rebase, waiting) — escalate, never act behind them. Check-failure
      // routes stay `ready`-only (below).
      {
        const auditRows = await data.table("merges", "id").find({ pr_key: prKey });
        const manual = pendingSkewRoute(auditRows, st.headRefOid);
        // A CONFIRMED own failure likewise routes to its fix round before the `waiting` early return
        // (a token-mode read can classify a red head `waiting`), but never behind a draft or a pending
        // behind-base update (issue #1465 review).
        const ownFailure =
          manual?.decision === "own-failure" && verdict === "waiting" && !(st.headRefOid !== null && isBehindBaseUpdatePending(repo, Number(number), st.headRefOid));
        if (manual?.decision === "manual" || ownFailure) {
          const brief = skewRouteOverride(auditRows, st.headRefOid, "the base branch");
          if (brief !== null) {
            const handedOff = await flipToMergingThenPublish(data, engine, prKey, "waiting_merge", {
              name: "merge-ready",
              correlationKey: prKey,
              variables: {
                mergeState: ownFailure ? "blocked" : MANUAL_DEQUEUE_STATE,
                failingChecks: brief.failingChecks,
                failingChecksList: brief.failingChecksList,
                reviewThreads: st.unresolvedThreads,
                pendingChecks: st.pendingCheckNames.length,
              },
            });
            if (handedOff) {
              await data.table("merges", "id").insert({ pr_key: prKey, ...routedRow(st.headRefOid, manual), at: now() });
              console.log(`[poller] ${ownFailure ? "merge group own failure -> fix round" : "merge queue removed by a person -> escalate"} -> ${prKey}`);
            }
            continue;
          }
        }
      }
      // Issue #2051: an unreadable policy may be an opted-in one, so neither promote a draft nor land on
      // checks that may be draft-era. The next pass reads it again; the stall probe bounds the wait.
      if (policy === null && (verdict === "draft" || verdict === "ready")) {
        console.warn(`[poller] merge protocol unreadable -> holding ${verdict} -> ${prKey}`);
        continue;
      }
      // Issue #2051: a repo that keeps drafts until review converges promotes on review state, not on the
      // draft-era checks. A pending app-owned toggle keeps the ordinary arm, which proves and restores it.
      const draftPolicy = keepsDraftUntilConverged(protocol) ? protocol : null;
      const headReview = () => headReviewConvergence(data, prKey, repo, Number(number), token, st.headRefOid);
      // GitHub mutations are fenced on the CAPTURED owner: a pass superseded mid-way (cancelled,
      // resubmitted, merge intent withdrawn) must not act with app credentials.
      const capturedOwner = pr.process_key;
      const stillOwns = async (): Promise<boolean> => {
        const row = await prs(data).get(prKey);
        if (row?.status !== "waiting_merge" || row.merge_requested === 0 || row.process_key !== capturedOwner) return false;
        const tracked = await prsTracking(data).get(prKey);
        return !(tracked && TERMINAL_STATUSES.includes(tracked.derived_status));
      };
      const stillCurrent = async (): Promise<boolean> =>
        st.headRefOid !== null && (await readCurrentHead(repo, Number(number), token).catch(() => null)) === st.headRefOid && (await stillOwns());
      const FINDINGS_HANDOFF = "head-current review reports open findings";
      if (draftPolicy && verdict === "draft" && !hasPendingToggle(draftPolicy, pr.fresh_head_run_head)) {
        const routed = await routeConvergedDraft(repo, Number(number), st, draftPolicy, {
          readDraftHold: (r, n) => fetchDraftHold(r, n, token),
          review: headReview,
          askReview: () => ensureHeadReviewRequested(data, prKey, repo, number, token),
          stillCurrent,
          markReady: (r, n, beforeMutate) => markPullRequestReady(r, n, token, undefined, beforeMutate),
          recordPromotion: async () =>
            st.headRefOid !== null && (await recordOwnedMarker(data, prKey, capturedOwner ?? null, promotedMarker(st.headRefOid, Date.now()))),
        });
        console.log(`[poller] draft until converged -> ${routed} -> ${prKey}`);
        if (routed === "repoll") continue;
        if (routed === "review-findings") {
          await handoffWaitingMergeToConvergence(data, engine, pr, FINDINGS_HANDOFF);
          continue;
        }
        verdict = routed;
      }
      // Open threads mean another push, so don't wait for (or start) a CI run on this head first.
      if (draftPolicy && verdict === "waiting" && st.unresolvedThreads > 0) verdict = "review-threads";
      if (verdict === "draft") {
        // A draft PR is never landable — GitHub refuses the merge outright (issue #454). Three
        // remedies, in order: (1) PROMOTE-AFTER-VALIDATION — a draft that has already passed every
        // validation the merge contract applies to a non-draft (green checks, no conflict, zero
        // unresolved threads) is a `ready` PR still flagged draft, so mark it ready ourselves and
        // re-poll (issue #967, PR #968 review). This is what lets a *recovered* PR — opened as a
        // draft because the agent never vouched for it, but since converged and green — land
        // without a human on a repo whose protocol has no mark-ready self-heal (the default
        // `freshHeadRun: "none"`) or once a head run already exists (`ready-or-reopen` skips
        // promotion there). `draftPromotionReady` is conservative: it never promotes a draft whose
        // validation is unknown (token-mode checks, an unprobed/failed thread read) or failing.
        // (2) self-heal — when the repo's merge protocol has a mark-ready capability
        // (`freshHeadRun: "ready"`/`"ready-or-reopen"`), mark the PR ready ourselves (the frugal-CI
        // path), which both un-drafts it and produces the required run, then re-poll; a `"reopen"`-only
        // protocol has NO mark-ready capability, so `freshHeadRunAction` returns null for a draft (a
        // reopen can't un-draft) and this falls straight through to (3). (3) otherwise — the draft is
        // NOT yet validated (red/pending checks, open threads, a conflict, or an unreadable state) —
        // escalate with an ACTIONABLE "mark it ready" message, instead of `continue`-looping forever
        // or surfacing GitHub's opaque "blocked" refusal.
        // HUMAN DRAFT HOLD (issue #1140): a PR a person converted back to draft is a merge hold, never
        // a recovered draft awaiting promotion. Neither remedy (1) nor (2) may un-draft it, and nothing
        // is published: the row stays `waiting_merge` (still scanned every pass), so marking it ready
        // again — the human's release of the hold — resumes the normal merge arm. An unreadable
        // timeline fails CLOSED (treated as held): auto-promoting a draft we cannot prove is ours is
        // exactly how camunda-schema-bundler#67 was merged out from under its operator.
        // One timeline read per pass, shared by the promotion and the fresh-head-run self-heal.
        let holdRead: Promise<boolean | null> | null = null;
        // Issue #2051: an opted-in repo reads it again before each mutation, so a hold set mid-pass counts.
        const readDraftHold: DraftHoldReader = (r, n) => {
          if (draftPolicy) return fetchDraftHold(r, n, token);
          holdRead ??= fetchDraftHold(r, n, token);
          return holdRead;
        };
        const mayMarkReady = async (): Promise<boolean> => (await readDraftHold(repo, Number(number))) === false && (await stillCurrent());
        const promotion = await promoteDraftUnlessHeld(repo, Number(number), st, protocol ?? undefined, {
          readDraftHold,
          markReady: (r, n) => markPullRequestReady(r, n, token, undefined, draftPolicy ? mayMarkReady : undefined),
          // Any app-owned pending toggle (even one recorded on an OLDER head, issue #1594) may bypass
          // the hold; `maybeEnsureFreshHeadRun` validates ownership via the transition-count snapshot.
          reconcilePendingToggle: async () =>
            hasPendingToggle(protocol, pr.fresh_head_run_head) &&
            protocol !== null &&
            (await maybeEnsureFreshHeadRun(data, repo, Number(number), prKey, protocol, verdict, st, pr, ensureFreshHeadRun, readDraftHold, (r, n) => fetchDraftTransitionCount(r, n, token), undefined, undefined, draftPolicy ? stillCurrent : undefined)),
        });
        if (promotion === "held") {
          console.log(`[poller] draft is on a human hold (converted to draft) -> not promoting, not merging -> ${prKey}`);
          continue;
        }
        // Promote WITHOUT touching `fresh_head_run_head` (PR #968 review): that column is
        // `maybeEnsureFreshHeadRun`'s one-shot de-dupe for the close/reopen CI-start, NOT a
        // promotion marker. Recording the head here would make the NEXT `waiting` pass's
        // `freshHeadRunAction` see "this head already nudged" and suppress the close/reopen a
        // `freshHeadRun: "reopen"` repo needs to start CI on `opened`/`reopened`-only workflows —
        // leaving branch-protection checks missing until escalation. No separate de-dupe is
        // needed: a successful mark-ready flips `isDraft` false, so the next pass re-classifies
        // the PR `waiting`/`ready` (never `draft`) and this branch is not re-entered; a REFUSED
        // promotion falls through to the escalation below rather than looping.
        if (promotion === "promoted") {
          console.log(`[poller] draft validated (green, no conflict, no open threads) -> promoted to ready -> ${prKey}`);
          continue; // re-poll: the now-ready PR re-classifies and lands through the normal merge arm
        }
        // Not validated, or promotion refused (missing permission / repo policy) — fall through to the
        // actionable escalation rather than looping forever.
        if (protocol) {
          if (await maybeEnsureFreshHeadRun(data, repo, number, prKey, protocol, verdict, st, pr, ensureFreshHeadRun, readDraftHold, (r, n) => fetchDraftTransitionCount(r, n, token), undefined, undefined, draftPolicy ? stillCurrent : undefined)) {
            continue; // re-poll: the mark-ready both un-drafts the PR and produces the required run
          }
        }
        // No applicable (or successful) promotion/self-heal → escalate so a human marks it ready.
        await flipToMergingThenPublish(data, engine, prKey, "waiting_merge", {
          name: "merge-ready",
          correlationKey: prKey,
          variables: {
            mergeState: verdict, // "draft" → gw-mergeable default → merge-esc-conflict (draft-aware FEEL)
            failingChecks: st.failingChecks,
            failingChecksList: st.failingCheckNames.join("\n"),
          },
        });
        console.log(`[poller] draft (not validated / no self-heal) -> escalate mark-ready -> ${prKey}`);
        continue;
      }
      if (verdict === "waiting") {
        // Frugal-CI remedy (#43): when the repo publishes a merge protocol that wants a fresh
        // head run and the PR has NO required head run yet, review has converged but the last push
        // produced no CI run — so branch protection's required checks read as "expected" forever
        // and this PR would wait indefinitely. Judge "no run yet" by the protocol's *required*
        // checks (headRunPresenceCount), not the raw rollup length, so an incidental always-on
        // check (e.g. Mergify's "Merge Queue") doesn't mask a missing run. Produce a fresh
        // `pull_request` run once per head (mark ready / close+reopen); rebases change
        // `headRefOid`, so downstream merge-train PRs get a new nudge after every post-rebase
        // landing attempt.
        // Issue #1043: a head that moved AFTER the last review (an out-of-band force-push following
        // approval) leaves no head-current Copilot review, and nothing in this stage asked for one.
        // Ask (or adopt an in-flight ask) once per head — review-only: no `merge-ready`, no status
        // flip, so every landing gate still runs on the next normal verdict.
        // The CI self-heal runs FIRST and the review ask is isolated (issue #1478): a failing review
        // request must never starve the head run that the required checks are waiting on.
        // Issue #2051: an opted-in repo starts CI only on a head whose review has converged; summary-only
        // findings (no thread to route on) go back to convergence instead.
        const review = draftPolicy ? await headReview() : null;
        if (review === "findings") {
          await handoffWaitingMergeToConvergence(data, engine, pr, FINDINGS_HANDOFF);
          continue;
        }
        await runWaitingRemedies(prKey, {
          nudgeCi: protocol && (review === null || review === "converged")
            ? () => maybeEnsureFreshHeadRun(data, repo, number, prKey, protocol, verdict, st, pr, ensureFreshHeadRun, (r, n) => fetchDraftHold(r, n, token), (r, n) => fetchDraftTransitionCount(r, n, token), undefined, undefined, draftPolicy ? stillCurrent : undefined)
            : null,
          askReview: () => ensureHeadReviewRequested(data, prKey, repo, number, token),
        });
        continue; // GitHub still computing / checks pending
      }
      if (verdict === "review-threads") {
        // Issue #1629: resolve the threads the loop already dispositioned (agent reply, nothing since)
        // before handing back. If no unresolved thread remains (resolved by us OR by anyone since the
        // mergeability probe), re-poll next pass instead of re-entering convergence; threads with no
        // recorded disposition still hand off below.
        // Every mutation is fenced on the captured owner (`stillOwns`).
        // A transient GitHub failure re-polls next pass instead of handing off (issue #1661).
        if ((await threadHealRoute(() => resolveConvergedPrThreads(repo, number, token, stillOwns))) === "repoll") continue;
        // BLOCKED by unresolved review threads with every check green (issue #921): the threads are
        // findings from the reviewer this loop converges with, so route them back into convergence
        // rather than escalating to a human. Requesting another Copilot review alone does NOT
        // remediate them: `pollReviews` only scans `waiting_review` rows, so a review landing while
        // the PR sits in `waiting_merge` is never picked up and no review-fix agent ever activates
        // (PR #922 review). The handoff is a DURABLE re-entry into the canonical convergence loop
        // (see {@link handoffWaitingMergeToConvergence}). Once the fresh convergence instance exists,
        // `pr.progress-check` parks the row back in `waiting_merge` after the round, where this
        // block's verdict has by then flipped off `review-threads` (the gate guarantees it) — so this
        // fires at most once per thread-blocked episode.
        await handoffWaitingMergeToConvergence(
          data,
          engine,
          pr,
          `blocked by ${st.unresolvedThreads} unresolved review thread(s)`,
        );
        continue;
      }
      if (holdForForkCiApproval(verdict, prKey, opts.forkCiApproved)) {
        // Issue #1606: this pass just approved the fork's parked workflow runs, so a `blocked` verdict
        // may be the stale pre-approval ACTION_REQUIRED rollup — treat those checks as pending, not
        // failed, and re-route on the next pass's fresh read instead of dispatching fix-ci now.
        console.log(`[poller] fork CI approved this pass -> treat as pending, no fix-ci -> ${prKey}`);
        continue;
      }
      if (verdict === "blocked" && (await maybeUpdateBehindBranch(repo, number, token, st, protocol))) {
        // Issue #951: the checks failed on a head BEHIND its base (e.g. a CI-infra fix since landed on
        // base) — update the branch (and reopen on a reopen-CI repo) and re-poll the fresh head
        // instead of dispatching fix-ci / escalating "failing required checks". Once per head.
        continue;
      }
      // Issue #1391: a CLEAN head whose merge group failed deterministically (skew vs base) or hit the
      // eviction cycle cap must not be re-enqueued again — route it to the `blocked` → fix-ci arm
      // (merge base + fix), which escalates with the same evidence once fix rounds are exhausted.
      // A confirmed own failure on a head that already reads `blocked` consumes its decision too
      // (issue #1465 review): left pending, a later green `reattempt` on the same SHA would replay it
      // into another fix round. Reached only after the behind-base guard above.
      const auditRows = verdict === "ready" || verdict === "blocked" ? await data.table("merges", "id").find({ pr_key: prKey }) : [];
      const pendingRoute = pendingSkewRoute(auditRows, st.headRefOid);
      if (verdict === "ready" || (verdict === "blocked" && pendingRoute?.decision === "own-failure")) {
        const brief = pendingRoute === null
          ? null
          : skewRouteOverride(auditRows, st.headRefOid, (await fetchPrMeta(repo, number, token).catch(() => null))?.baseRef ?? "main");
        if (brief !== null) {
          const { route } = brief;
          const handedOff = await flipToMergingThenPublish(data, engine, prKey, "waiting_merge", {
            name: "merge-ready",
            correlationKey: prKey,
            variables: {
              // A person's queue removal or an unmet queue condition escalates (gw-mergeable →
              // merge-esc-conflict); every other routed decision goes to the fix round (issue #1465).
              mergeState: routedMergeState(route.decision),
              failingChecks: brief.failingChecks,
              failingChecksList: brief.failingChecksList,
              reviewThreads: st.unresolvedThreads,
              pendingChecks: st.pendingCheckNames.length,
            },
          });
          // Consume the decision only after a CONFIRMED handoff: a failed publish (status restored)
          // or a lost CAS leaves it pending, so the next pass retries the fix route, not a re-enqueue.
          if (!handedOff) continue;
          await data.table("merges", "id").insert({ pr_key: prKey, ...routedRow(st.headRefOid, route), at: now() });
          console.log(`[poller] merge group ${route.decision} (${route.checks.join(", ")}) -> ${routedMergeState(route.decision) === "blocked" ? "fix round" : "escalate"} -> ${prKey}`);
          continue;
        }
      }
      if (verdict === "ready") {
        const lane = await mergeLaneDecisionForPr(data, prKey);
        if (lane?.isHeld) {
          // A lane wait is ordered separately from the repo lock, so holding a SHARED hold across it can
          // deadlock (A waits on lane predecessor B, B's acquire queues behind exclusive X, X waits on A —
          // issue #1316 review). Park it like `waiting_deps`; the lock gate above takes it back before
          // any merge work resumes.
          // Fenced on the stage + owner this pass read: a successor owner or a stage change since is left alone.
          // The stage write happens in the park's own critical section (`moveTo`), so a merge-work claim
          // can't re-take the hold between the two (issue #1364 review).
          if ((await parkPrRunSharedHold(data, engine, prKey, { status: "waiting_merge", processKey: pr.process_key, moveTo: "waiting_lane" })) === "stale") continue;
          await mirrorTaskStatusForPr(data, prKey, "waiting-for-lane");
          console.log(`[poller] merge lane held by ${lane.laneHeadOf ?? "unknown"} -> ${prKey}`);
          continue;
        }
      }
      await flipToMergingThenPublish(data, engine, prKey, "waiting_merge", {
        name: "merge-ready",
        correlationKey: prKey,
        variables: {
          mergeState: verdict,
          // Carried for the senior:fix-ci branch (verdict "blocked" = a failed required check).
          // Joined to a scalar so it rides the message payload without a list projection; the
          // fix-ci task appends it to the agent prompt so the agent knows which gates to green.
          failingChecks: st.failingChecks,
          failingChecksList: st.failingCheckNames.join("\n"),
          // The probed unresolved-thread count (issue #921) — carried so a later stall-budget
          // escalation can name the real BLOCKED cause (and so the `review-threads` arm's question
          // can quote it). `-1` when the probe was unreadable.
          reviewThreads: st.unresolvedThreads,
          // The pending-check count (PR #922 review): zero failing checks does not mean checks are
          // green — a queued/running check leaves the BLOCKED cause undetermined, so the
          // stall-escalation question gates its "required review approval" wording on this being 0
          // too. 0 in token mode (checks unenumerable — the conservative `waiting` verdict already
          // keeps the approval wording from firing there).
          pendingChecks: st.pendingCheckNames.length,
        },
      });
      console.log(`[poller] mergeable=${verdict} (${st.mergeStateStatus}) -> ${prKey}`);
    } catch (err) {
      console.error(`[poller] merge ${prKey}: ${err}`);
    }
  }

  // 3) Lane-held PR released?
  for (const pr of await prs(data).find({ status: "waiting_lane" })) {
    const prKey = pr.pr_key;
    try {
      // Out-of-band terminal FIRST: a lane-held PR merged/closed outside the loop must converge even
      // if its lane predecessor never releases the hold. waiting_lane leaves the process parked at
      // `wait-mergeable`, so the shared pre-check publishes `merge-ready {ready}` (→ attempt-merge).
      if (await advanceIfTerminalOutOfBand(data, engine, pr, token)) continue;
      const lane = await mergeLaneDecisionForPr(data, prKey);
      if (lane?.isHeld) {
        // Idempotent: also covers a row that entered `waiting_lane` before holds were parked here.
        await parkPrRunSharedHold(data, engine, prKey, { status: "waiting_lane", processKey: pr.process_key });
        continue;
      }
      // Leave the lane wait only once the parked hold is back (the request keeps its place otherwise);
      // the `waiting_merge` lock gate re-checks it before any merge verdict is published.
      if (!(await reacquireParkedPrRunLock(data, engine, prKey, undefined, { status: "waiting_lane", processKey: pr.process_key }))) continue;
      await prs(data).update(prKey, { status: "waiting_merge", updated_at: now() });
      await mirrorTaskStatusForPr(data, prKey, "opened");
      console.log(`[poller] merge lane released -> ${prKey}`);
    } catch (err) {
      console.error(`[poller] lane ${prKey}: ${err}`);
    }
  }

  // 4) Queued PR landed — or fell out of the merge queue?
  //
  // A PR enqueued by `attempt-merge` (mergeStatus="queued") parks the process at `wait-landed`.
  // Two things can end that wait: the queue lands the PR (→ `merge-landed`), or the PR is EVICTED
  // from the queue. An eviction has two observable flavours: a merge CONFLICT after its base moved
  // (`DIRTY` — how #727/instance 729 wedged), OR — the #702 wedge — required checks FAILED on the
  // speculative `merge_group` commit (the ALLGREEN-batch invalidation), which leaves the
  // conflict-free head NOT `DIRTY` (it reverts to BLOCKED/UNSTABLE/CLEAN). The latter is invisible to
  // `mergeStateStatus` alone, so we read GROUND-TRUTH native-queue membership (`withMergeQueue: true`
  // → GraphQL `mergeQueueEntry`) and let `queuedVerdict` evict on a definitive drop. Without an
  // eviction path an evicted PR waits out the full `landedWaitTimeout` (default PT1H) then escalates
  // to a human instead of auto-re-driving `fix-ci`/`rebase`. We must NOT treat a merely "not yet
  // landed" PR as evicted: while it is legitimately queuing GitHub reports it BLOCKED/UNSTABLE and
  // `mergeQueueEntry` stays `true`, so `queuedVerdict` keeps waiting. Eviction re-arms the merge
  // poller (`merge-evicted` → `arm-merge`), re-running the mergeable gate so the existing
  // auto-rebase / fix-ci / re-enqueue machinery resolves whatever dropped it.
  // HELD rows OUTSIDE `queued` (PR #1314 review): an enqueue whose acknowledgement timed out can leave
  // the run `escalated` (or any non-queued status) while the `merges` ledger still holds its
  // outstanding `enqueue-posted` entry — Mergify can still land it. Withdraw that queue entry for
  // every held row regardless of workflow status; only the ENGINE wake-up (the `queued` loop below)
  // is gated on an open subscription, never the withdrawal itself.
  const heldWithdrawalPending = new Set<string>(); // attempted above, not yet removed: no 2nd try this pass
  // BOUNDED (PR #1314 review): never scan the whole review-only history. One indexed query selects only
  // held rows that ever recorded a queue attempt and are live or recently updated; one batched ledger
  // read then keeps only those with an OUTSTANDING entry — no per-PR lookup before the lock.
  const heldCandidates = await heldQueueWithdrawalCandidates(data).catch((err) => {
    console.warn(`[poller] held-PR queue withdrawal scan failed (retried next pass): ${err}`);
    return [];
  });
  for (const pr of heldCandidates) {
    // `queued` rows are INCLUDED (PR #1314 review): the queued pass below gates its withdrawal on a
    // successful `fetchPrState`, so a failing/null state read there must not leave an outstanding
    // landing request un-cancelled. This pass needs no PR-state read; the queued pass then only
    // advances the workflow once removal is recorded.
    if (pr.status === "merged") continue;
    const { repo, number, pr_key: prKey } = pr;
    try {
      // Under the merge worker's per-PR dependency lock (PR #1314 review): the worker holds it across
      // its native `mergePr`, so an in-flight arm can't land between this read and the dequeue audit.
      await withDependencyLock(prKey, async () => {
      const outstanding = await hasOutstandingQueueEntry(data, prKey, nativeArmProbeFor(prKey, token));
      if (outstanding === null) return;
      // Dequeue + audit as one section under the per-PR eviction lock (PR #1925 review).
      const eviction = await evictAndRecordUnderLock(
        prKey,
        () =>
          evictFromLandingQueue({
            loadProtocol: () => loadMergeProtocolChecked(repo, token),
            dequeueNative: () => dequeuePr(repo, number, token),
            cancelAutoMerge: () => cancelPendingAutoMerge(repo, number, token),
            nativeMembership: () => nativeMergeArmed(repo, number, token),
            readComments: () => listIssueComments(repo, Number(number), token),
            postComment: (body) => postLoopDequeue(data, prKey, async () => { const r = await enqueueViaComment(repo, number, token, body); return { ok: r.ok, id: r.ok ? r.id : null }; }),
            since: outstanding.since,
          }),
        (ev) => recordDequeued(data, prKey, `withdrawn: merge intent withdrawn (autoMerge=false) (${ev.detail})`, now(), outstanding.generation),
      );
      if (eviction.kind !== "removed") {
        console.log(`[poller] held ${pr.status} PR awaits dequeue (merge intent withdrawn; ${eviction.detail}) -> ${prKey}`);
        heldWithdrawalPending.add(prKey);
        return;
      }
      console.log(`[poller] held ${pr.status} PR's outstanding queue entry withdrawn -> ${prKey}`);
      });
    } catch (err) {
      console.warn(`[poller] held-PR queue withdrawal ${prKey}: ${err}`);
    }
  }
  for (const pr of await prs(data).find({ status: "queued" })) {
    const { repo, number, pr_key: prKey } = pr;
    try {
      // The enqueue GENERATION this pass observes (issue #1246), read BEFORE any queue observation:
      // a withdrawal recorded below is scoped to it, so a re-enqueue racing a slow observation (a
      // landing/mergeability timer re-arming meanwhile) is never cleared by this stale withdrawal.
      // No outstanding entry → an explicit empty-generation sentinel, never legacy unscoped semantics.
      const observedGeneration = queueObservationGeneration(await data.table("merges", "id").find({ pr_key: prKey }));
      let st = await fetchPrState(repo, number, token, { withMergeQueue: true });
      if (st === null) continue; // no transport → skip this PR (others may still advance)
      // Out-of-band terminal FIRST (reusing `st`): a queued PR merged out-of-band lands
      // (`merge-landed` → mark-merged); one CLOSED out-of-band without merging can never land, so the
      // pre-check re-arms it (`merge-evicted` → arm-merge) and block 2 abandons it — a closed queued
      // PR would otherwise wedge, since `queuedVerdict` calls a non-DIRTY closed PR merely "waiting"
      // (#368). The eviction check below still handles a live queue drop (conflict or CI-on-merge_group).
      if (await advanceIfTerminalOutOfBand(data, engine, pr, token, st)) continue;
      // MERGE-INTENT HOLD on an already-QUEUED run (issue #1140, PR #1314 review): withdrawing intent
      // must also withdraw the outstanding landing-queue entry, or the queue merges it while `/status`
      // says merge is disabled. Evict via the repo's landing protocol and keep reconciling this row
      // (it stays `queued`, scanned every pass) until removal is confirmed; then re-arm, where the
      // land-time worker refuses the held run and escalates.
      if (pr.merge_requested === 0) {
        // Below the terminal pre-check (PR #1314 review): only duplicate withdrawal work is skipped,
        // never a merged/closed reconciliation.
        if (heldWithdrawalPending.has(prKey)) continue; // withdrawal already attempted this pass; retry next
        // Withdraw from the external queue FIRST (PR #1314 review): only the workflow advancement
        // below depends on an open `merge-evicted` subscription — an unavailable engine or a token
        // outside the wait must never leave the held PR in the queue to land. Skip it once removal is
        // already recorded (no outstanding entry), so a closed subscription gate below doesn't re-evict
        // and re-audit every pass.
        // A `queued` row with NO clearing ledger row (legacy / unaudited) still fails closed: evict.
        const withdrawn = await withDependencyLock(prKey, async (): Promise<boolean> => {
        const heldOutstanding = await hasOutstandingQueueEntry(data, prKey, nativeArmProbeFor(prKey, token));
        const heldGeneration = heldOutstanding?.generation ?? queueObservationGeneration(await data.table("merges", "id").find({ pr_key: prKey }));
        const removalRecorded =
          heldOutstanding === null &&
          (await data.table("merges", "id").find({ pr_key: prKey })).some((r) => r.outcome === DEQUEUED_OUTCOME);
        if (!removalRecorded) {
        // Dequeue + audit as one section under the per-PR eviction lock (PR #1925 review).
        const eviction = await evictAndRecordUnderLock(
          prKey,
          () =>
            evictFromLandingQueue({
              loadProtocol: () => loadMergeProtocolChecked(repo, token),
              dequeueNative: () => dequeuePr(repo, number, token),
              cancelAutoMerge: () => cancelPendingAutoMerge(repo, number, token),
              nativeMembership: () => nativeMergeArmed(repo, number, token),
              readComments: () => listIssueComments(repo, Number(number), token),
              postComment: (body) => postLoopDequeue(data, prKey, async () => { const r = await enqueueViaComment(repo, number, token, body); return { ok: r.ok, id: r.ok ? r.id : null }; }),
              since: heldOutstanding?.since,
            }),
          (ev) => recordDequeued(data, prKey, `withdrawn: merge intent withdrawn (autoMerge=false) (${ev.detail})`, now(), heldGeneration),
        );
        if (eviction.kind !== "removed") {
          console.log(`[poller] held queued PR awaits dequeue (merge intent withdrawn; ${eviction.detail}) -> ${prKey}`);
          return false;
        }
        }
        return true;
        });
        if (!withdrawn) continue;
        if (rest) {
          const owner = pr.process_key != null ? String(pr.process_key) : "";
          if (owner === "") continue;
          if ((await messageSubscriptionOpen(rest.base, rest.headers, owner, "merge-evicted", prKey)) !== true) continue;
        }
        await flipToMergingThenPublish(data, engine, prKey, "queued", { name: "merge-evicted", correlationKey: prKey, variables: {} });
        console.log(`[poller] held queued PR dequeued (merge intent withdrawn) -> ${prKey}`);
        continue;
      }
      // A queued PR must not land ahead of a still-open dependency (#1137 review): an automatic
      // overlap edge can be (re)planned onto it AFTER it was enqueued. Re-check under the dependency
      // lock; if one is pending, pull it from the merge queue and re-arm (`merge-evicted` →
      // arm-merge), where `pr.merge`'s land-time dependency check parks it at `wait-deps`.
      const pendingDep = await withDependencyLock(prKey, () => firstPendingDependency(data, prKey, token));
      // Issue #2006: a Mergify repo has no native membership to probe — read the departure from
      // Mergify's own status comment. The app's own dequeue for a still-pending dependency is left to
      // the withdrawal below, which records it as such.
      const departure = await observeMergifyDeparture(
        {
          loadProtocol: () => loadMergeProtocolChecked(repo, token),
          readComments: () => listIssueComments(repo, Number(number), token),
          readRows: () => data.table("merges", "id").find({ pr_key: prKey }),
        },
        st,
      );
      if (departure !== null && !(pendingDep !== null && departure.ownDequeue)) st = { ...st, mergeQueueEntry: false };
      // An already-observed queue departure is classified FIRST (issue #1465 review): a person's
      // removal during a pending dependency must reach the removal classification below, not be
      // recorded as a dependency withdrawal and re-queued once the dependency clears. The same
      // open-subscription guard applies before that path publishes.
      // Only a CONFIRMED absence skips the withdrawal: a `DIRTY` PR still enrolled (or of unknown
      // membership) must still be withdrawn, or resolving the conflict could land it before its dependency.
      const departed = st.mergeQueueEntry === false;
      if (pendingDep !== null && departed && rest) {
        const owner = pr.process_key != null ? String(pr.process_key) : "";
        if (owner === "") continue;
        if ((await messageSubscriptionOpen(rest.base, rest.headers, owner, "merge-evicted", prKey)) !== true) continue;
      }
      // A departed entry can still carry an armed native auto-merge that would re-enroll and land the
      // PR ahead of its dependency: withdraw that landing request and require confirmation BEFORE any
      // classification read that may fail and exit the pass (issue #1465 review). `false` = the
      // cancellation is unconfirmed (unreadable or still armed) → retry next pass.
      if (pendingDep !== null && departed && (await cancelPendingAutoMerge(repo, number, token).catch(() => false)) === false) {
        console.log(`[poller] departed PR awaits auto-merge cancellation (dependency ${pendingDep} open) -> ${prKey}`);
        continue;
      }
      // Our OWN recorded dependency withdrawal whose `merge-evicted` publish failed (row restored to
      // `queued`): replay the wake-up instead of classifying the absence it caused as a person's
      // removal (issue #1465 review). A later enqueue or removal row ends the replay window.
      if (departed && unpublishedDependencyWithdrawal(await data.table("merges", "id").find({ pr_key: prKey }))) {
        if (rest) {
          const owner = pr.process_key != null ? String(pr.process_key) : "";
          if (owner === "") continue;
          if ((await messageSubscriptionOpen(rest.base, rest.headers, owner, "merge-evicted", prKey)) !== true) continue;
        }
        await flipToMergingThenPublish(data, engine, prKey, "queued", { name: "merge-evicted", correlationKey: prKey, variables: {} });
        console.log(`[poller] replayed unpublished dependency withdrawal -> ${prKey}`);
        continue;
      }
      if (pendingDep !== null && !departed) {
        // Only act into an OPEN `merge-evicted` subscription (PR #1137 review): `pr.merge` writes
        // `queued` BEFORE its job completes and the token reaches `wait-landed`. Dequeuing+flipping in
        // that window drops `merge-evicted` and strands the row at unscanned `merging`. Mirrors the
        // `deps-cleared` path's observed-open guard; unknown (transport) → retry next pass.
        if (rest) {
          const owner = pr.process_key != null ? String(pr.process_key) : "";
          if (owner === "") continue;
          if ((await messageSubscriptionOpen(rest.base, rest.headers, owner, "merge-evicted", prKey)) !== true) continue;
        }
        // Withdraw via the repo's landing protocol and persist the withdrawal BEFORE publishing the
        // wake-up (PR #1137 review: the re-armed worker may re-enqueue first, and a late `dequeued`
        // row would falsely clear the NEW entry). The dequeue AND the audit write run as one section
        // under the per-PR eviction lock (PR #1925 review): a concurrent classifier can never observe
        // the absence our dequeue caused before this withdrawal row exists, so it cannot record the
        // app's own dequeue as `manual`. A refused or unconfirmed dequeue stays `queued` and retries.
        const depSince = (await hasOutstandingQueueEntry(data, prKey, nativeArmProbeFor(prKey, token)))?.since;
        const eviction = await evictAndRecordUnderLock(
          prKey,
          () =>
            evictFromLandingQueue({
              loadProtocol: () => loadMergeProtocolChecked(repo, token),
              dequeueNative: () => dequeuePr(repo, number, token),
              cancelAutoMerge: () => cancelPendingAutoMerge(repo, number, token),
              nativeMembership: () => nativeMergeArmed(repo, number, token),
              readComments: () => listIssueComments(repo, Number(number), token),
              postComment: (body) => postLoopDequeue(data, prKey, async () => { const r = await enqueueViaComment(repo, number, token, body); return { ok: r.ok, id: r.ok ? r.id : null }; }),
              since: depSince,
            }),
          (ev) => recordDequeued(data, prKey, `${DEPENDENCY_WITHDRAWAL_PREFIX}${pendingDep} open (${ev.detail})`, now(), observedGeneration),
        );
        if (eviction.kind !== "removed") {
          console.log(`[poller] queued PR awaits dequeue (dependency ${pendingDep} open; ${eviction.detail}) -> ${prKey}`);
          continue;
        }
        await flipToMergingThenPublish(data, engine, prKey, "queued", {
          name: "merge-evicted",
          correlationKey: prKey,
          variables: {},
        });
        console.log(`[poller] queued PR dequeued (dependency ${pendingDep} still open) -> ${prKey}`);
        continue;
      }
      // Terminal states (merged/closed) are handled by the shared pre-check above; here the PR is
      // still open, so the only remaining reason to leave `wait-landed` is a live queue DROP — a merge
      // CONFLICT (`DIRTY`) or a ground-truth `mergeQueueEntry === false`. `queuedVerdict` is the
      // canonical classifier for both.
      let verdict = queuedVerdict(st);
      let overdueNoEntry = false;
      if (verdict === "waiting") {
        // Issue #1474: never `queued` without a confirmed queue entry beyond a bounded window. The
        // window runs from the FIRST unconfirmed observation of this enqueue generation (cleared on
        // any confirmed membership), so one transient null probe never satisfies it.
        const rows = await data.table("merges", "id").find({ pr_key: prKey });
        const since = outstandingQueueEntry(rows)?.since ?? null;
        const unconfirmedFrom = trackUnconfirmedEntry(UNCONFIRMED_ENTRY_SINCE, prKey, since, st.mergeQueueEntry, Date.now());
        // Bounded recovery: after MAX re-arms for a missing entry, stop re-enqueueing so the landed-wait
        // timeout backstop (not reset by a re-arm) escalates instead of looping forever.
        if (!noEntryEvictionsExhausted(rows) && queuedWithoutEntryOverdue(st, unconfirmedFrom, "gh-merge", Date.now())) {
          const protocol = await loadMergeProtocolChecked(repo, token).catch(() => null);
          if (queuedWithoutEntryOverdue(st, unconfirmedFrom, protocol?.land.method ?? null, Date.now())) {
            verdict = "evicted";
            overdueNoEntry = true;
          }
        }
      }
      if (verdict === "evicted") {
        // Publish only into an OPEN `merge-evicted` subscription (#1137 review): a publish before the
        // token reaches `wait-landed` is dropped and would strand the row at unscanned `merging`.
        // Unknown/closed → stay `queued` and retry next pass.
        if (rest) {
          const owner = pr.process_key != null ? String(pr.process_key) : "";
          if (owner === "") continue;
          if ((await messageSubscriptionOpen(rest.base, rest.headers, owner, "merge-evicted", prKey)) !== true) continue;
        }
        // Issue #1391 / #1465: classify EVERY confirmed queue departure (a person may dequeue a
        // conflicting PR too) into the audit ledger BEFORE the re-arm, then apply the ONE shared set of
        // effects the landed probe also applies.
        let skew: ClassifiedEviction | null | typeof MERGE_GROUP_PENDING;
        try {
          const c = await classifyMergeGroupEviction(data, pr, st, token, undefined, departure);
          // Our own withdrawal recorded since the pre-check above: the next pass replays it (issue #1886).
          if (isWithdrawalReplay(c)) continue;
          skew = c;
        } catch (err) {
          // A person's removal must never be re-queued behind them: when the removal reason cannot be
          // read, keep the PR parked and retry next pass. The landing-timeout probe bounds this — it
          // escalates an unreadable removal to a human instead of re-arming.
          if (err instanceof RemovalReasonUnreadableError) {
            console.warn(`[poller] ${prKey}: ${err.message} — retrying next pass`);
            continue;
          }
          console.warn(`[poller] merge-group eviction classification ${prKey} (re-enqueues as before): ${err}`);
          skew = null;
        }
        // Issue #1433 review: the group is still running — defer the re-arm so the next pass
        // classifies the SAME finished group (a re-enqueue would move `since` past it).
        if (isMergeGroupPending(skew)) {
          console.log(`[poller] queued PR dropped by a still-running merge group — deferring re-arm -> ${prKey}`);
          continue;
        }
        // Issue #1474 review: a confirmed absence with no merge-group failure behind it shares the
        // missing-entry recovery budget, so it can never re-arm (and reset the landing timer) forever.
        const unexplained = !overdueNoEntry && unexplainedQueueAbsence(st, skew);
        if (unexplained && noEntryEvictionsExhausted(await data.table("merges", "id").find({ pr_key: prKey }))) {
          console.log(`[poller] queued PR absent from the queue, recovery budget exhausted — leaving it to the landing timeout -> ${prKey}`);
          continue;
        }
        const effects = await applyEvictionEffects(repo, number, token, st, skew);
        const reason = skew === null && overdueNoEntry && st.mergeStateStatus !== "DIRTY" ? "no merge-queue entry past the bounded window" : effects.reason;
        const { dequeuedAs } = effects;
        // Persist the withdrawal BEFORE publishing the wake-up (PR #1137 review), but ONLY when the
        // queue authoritatively reports the entry absent: a `DIRTY` verdict alone is not confirmation
        // of withdrawal, so the ledger entry stays outstanding and overlap barriers keep holding until
        // a liveness check reports it gone.
        // Queue membership `false` is NOT a withdrawal while GitHub AUTO-MERGE is still armed to enrol
        // the PR later (PR #1314 review): clearing the ledger then would hide the armed request from a
        // later `autoMerge=false` hold, which would skip cancellation and let the PR land. Record the
        // dequeue only once auto-merge is confirmed disarmed; otherwise the entry stays outstanding.
        if (st.mergeQueueEntry === false && (await cancelPendingAutoMerge(repo, number, token)) === true) {
          await recordDequeued(data, prKey, `evicted: ${reason}`, now(), observedGeneration);
        }
        const handedOff = await flipToMergingThenPublish(data, engine, prKey, "queued", {
          name: "merge-evicted",
          correlationKey: prKey,
          variables: { mergeStatus: dequeuedMergeStatus(dequeuedAs) },
        });
        if (overdueNoEntry || unexplained) await settleNoEntryRecovery(data, prKey, reason, handedOff);
        console.log(`[poller] queued PR evicted (${reason}) -> ${prKey}`);
      }
      // otherwise: still legitimately in the queue — keep waiting.
    } catch (err) {
      console.error(`[poller] queued ${prKey}: ${err}`);
    }
  }
}

/** Issue #1474: account a missing-entry recovery ONLY once its re-arm handoff succeeded. A failed
 *  publish or a lost compare-and-set re-armed nothing, so it neither charges the bounded recovery
 *  budget nor clears the unconfirmed-entry window (the next pass retries the same recovery). */
export async function settleNoEntryRecovery(data: DataLayer, prKey: string, reason: string, handedOff: boolean): Promise<boolean> {
  if (!handedOff) return false;
  await data.table("merges", "id").insert({ pr_key: prKey, outcome: NO_ENTRY_EVICTED_OUTCOME, method: "queue", detail: reason, at: now() });
  UNCONFIRMED_ENTRY_SINCE.delete(prKey);
  return true;
}

/** The queue-removal timeline could not be read, so WHY the PR left the queue is unknown (issue #1465
 *  review). Thrown by `classifyMergeGroupEviction` so no caller re-queues a possibly-manual removal. */
export class RemovalReasonUnreadableError extends Error {
  constructor(prKey: string) {
    super(`merge-queue removal reason for ${prKey} could not be read`);
    this.name = "RemovalReasonUnreadableError";
  }
}

/** A person's confirmed queue removal could not be persisted as a `manual` decision (issue #1465
 *  review). A {@link RemovalReasonUnreadableError} so every caller fails closed the same way (defer /
 *  escalate) instead of re-arming the loop with no record of the human removal. */
export class ManualRemovalUnrecordedError extends RemovalReasonUnreadableError {
  constructor(prKey: string, cause: unknown) {
    super(prKey);
    this.message = `confirmed manual merge-queue removal of ${prKey} could not be recorded: ${cause instanceof Error ? cause.message : String(cause)}`;
    this.name = "ManualRemovalUnrecordedError";
  }
}

/** Issue #1886: the queue absence is the app's OWN unpublished dependency withdrawal — callers replay
 *  its wake-up and never classify it or charge the recovery budget for it. */
export const WITHDRAWAL_REPLAY: { readonly withdrawalReplay: true } = Object.freeze({ withdrawalReplay: true });
export function isWithdrawalReplay(o: unknown): o is typeof WITHDRAWAL_REPLAY {
  return o === WITHDRAWAL_REPLAY;
}

/** Issue #1391: read the failed merge group behind a queue drop and record the classified eviction
 * (see `app/mergeGroupSkew.ts`). Null when no merge-group failure is readable. */
/** Exported so the landed probe records a timer-won eviction through the SAME canonical path
 *  (deduplicated per merge group) before re-arming (issue #1391). */
export async function classifyMergeGroupEviction(
  data: DataLayer,
  pr: { repo: string; number: number | string; pr_key: string },
  st: PrState,
  token: string,
  readRemovals: (repo: string, number: number | string, token: string) => Promise<QueueRemovalEvent[] | null> = fetchMergeQueueRemovals,
  /** Issue #2006: a departure read from Mergify's status comment. It carries its own removal event and
   *  failing checks, so neither GitHub's removal timeline nor `merge_group` runs are consulted. */
  departure: MergifyDeparture | null = null,
): Promise<ClassifiedEviction | typeof MERGE_GROUP_PENDING | typeof WITHDRAWAL_REPLAY | null> {
  const { repo, number, pr_key: prKey } = pr;
  const merges = data.table("merges", "id");
  // The ledger read is a prerequisite of the removal timeline: its failure is just as unreadable.
  const rows = await merges.find({ pr_key: prKey }).catch(() => {
    throw new RemovalReasonUnreadableError(prKey);
  });
  // Issue #1886: the app's OWN recorded dependency withdrawal whose `merge-evicted` publish failed is
  // replayed by the caller, never classified — its removal event would read as a person's dequeue.
  // Checked here so EVERY caller (poller and landed probe) is guarded, not just the poll pass.
  // A distinct sentinel (not null): null means "unexplained absence", which would charge the recovery
  // budget when the withdrawal lands between a caller's pre-check and this read (PR #1925 review).
  if (unpublishedDependencyWithdrawal(rows)) return WITHDRAWAL_REPLAY;
  const since = outstandingQueueEntry(rows)?.since ?? null;
  // Issue #1465: read WHY the queue dropped it. A person's removal is never re-queued behind them —
  // record a `manual` decision so the waiting_merge pass escalates. Unreadable (null / thrown) is NOT
  // "no removal": fail closed — callers defer (poller) or escalate (landed probe).
  const events = departure !== null ? [departure.event] : await readRemovals(repo, number, token).catch(() => null);
  // PR #1925 review: a withdrawal recorded WHILE the timeline was read must still win — re-check
  // before ANY classification AND before failing closed on an unreadable timeline (the app's own
  // withdrawal needs no removal reason). The manual path re-checks once more inside the writer's lock.
  const fresh = await merges.find({ pr_key: prKey }).catch(() => {
    throw new RemovalReasonUnreadableError(prKey);
  });
  if (unpublishedDependencyWithdrawal(fresh)) return WITHDRAWAL_REPLAY;
  if (events === null) throw new RemovalReasonUnreadableError(prKey);
  // A re-enqueue landed while the departure was read: the departure belongs to the previous attempt.
  // Defer (never classify or re-arm it); the next pass re-observes against the new enqueue.
  if (departure !== null && (outstandingQueueEntry(fresh)?.since ?? null) !== since) return MERGE_GROUP_PENDING;
  let removal = latestRemovalSince(events, since);
  if (departure !== null && removal === null) return MERGE_GROUP_PENDING;
  let kind = removal === null ? null : classifyQueueRemoval(removal);
  // Issue #2058: the queue gave no readable reason. The PR's mergeable state decides before a person is
  // blamed: a conflict explains the drop; a state GitHub is still computing defers to the next pass (the
  // landing timeout bounds it); otherwise stay safe and treat it as a person's.
  if (removal !== null && kind === "unreadable" && st.mergeStateStatus !== "DIRTY") {
    if (st.mergeStateStatus === "UNKNOWN") return MERGE_GROUP_PENDING;
    removal = { ...removal, actorLogin: "", reason: "the queue gave no readable reason, and the PR has no merge conflict" };
    kind = "manual";
  }
  const ledger = {
    lockKey: prKey,
    readRows: () => merges.find({ pr_key: prKey }),
    vetoed: unpublishedDependencyWithdrawal,
    insert: async (row: { outcome: string; method: string; detail: string }) => {
      await merges.insert({ pr_key: prKey, ...row, at: now() });
    },
  };
  if (removal !== null && kind === "manual") {
    // A confirmed manual removal whose decision cannot be persisted fails closed too (issue #1465
    // review): with no `manual` record the next ready verdict would re-queue behind the person.
    const manual = await recordManualRemoval(ledger, st.headRefOid, removal).catch((err: unknown) => {
      throw new ManualRemovalUnrecordedError(prKey, err);
    });
    if (isManualRemovalVetoed(manual)) return WITHDRAWAL_REPLAY;
    if (manual === null) throw new ManualRemovalUnrecordedError(prKey, "no PR head to record against");
    return { ...manual, removal: kind };
  }
  // A conflicting head was removed for the conflict: only the removal reason matters (a person's
  // dequeue is caught above) — there is no merge-group failure to read, and the rebase arm handles it.
  // Likewise a KNOWN conflict / base-change removal is not a check failure, whatever the current PR
  // read says: never let an unrelated failed workflow since enqueue turn it into a fix round.
  // A conflict also outranks an unmet queue condition: the rebase comes first (issue #2058).
  if (st.mergeStateStatus === "DIRTY" && (kind === "unmet_condition" || kind === "unreadable")) return { decision: null, removal: "conflict" };
  if (st.mergeStateStatus === "DIRTY" || kind === "conflict" || kind === "base_changed") return kind === null ? null : { decision: null, removal: kind };
  if (removal !== null && kind === "unmet_condition") {
    // Fails closed like a manual removal: unrecorded, the loop would re-queue without a bound.
    const unmet = await recordUnmetCondition(ledger, st.headRefOid, removal, departure?.unmet ?? []).catch(() => null);
    if (isManualRemovalVetoed(unmet)) return WITHDRAWAL_REPLAY;
    if (unmet === null) throw new RemovalReasonUnreadableError(prKey);
    return { ...unmet, removal: kind };
  }
  const outcome = await recordMergeGroupEviction(
    {
      lockKey: prKey,
      // Re-read inside the per-PR lock: the pre-lock snapshot may predate a concurrent insert.
      readRows: () => merges.find({ pr_key: prKey }),
      fetchFailures: async (s) =>
        departure === null
          ? await fetchMergeGroupFailures(repo, number, s, token)
          : s !== null && Date.parse(departure.event.createdAt) < Date.parse(s)
            ? null // a departure older than the enqueue generation being classified is not its failure
            : { failures: await fetchLinkedCheckFailures(repo, departure.checks, token), group: `removal:${departure.event.createdAt}` },
      prFiles: () => fetchPrFiles(repo, number, token, 30_000),
      headFailingChecks: (sha) => fetchCommitFailingChecks(repo, sha, token),
      // Issue #1474: the live trial-merge runner — this PR's head merged with the current base alone.
      trialMergeAlone: (checks, head) => fetchTrialMergeAlone(repo, number, checks, head, token),
      failedAlone: departure?.failedAlone === true,
      otherPrFiles: async () => {
        const out: string[][] = [];
        for (const status of ["queued", "merging", "waiting_merge"]) {
          for (const o of await prs(data).find({ status, repo })) {
            if (o.pr_key === prKey || out.length >= 8) continue;
            const files = await fetchPrFiles(o.repo, o.number, token, 30_000).catch(() => null);
            if (files) out.push(files);
          }
        }
        return out;
      },
      insert: async (row) => {
        await merges.insert({ pr_key: prKey, ...row, at: now() });
      },
    },
    st,
    since,
    // The retry budget is the merge loop's ONE `mergeRetryMax` (issue #1465): that many re-queues,
    // then the next counted eviction routes to a fix round / escalation instead.
    MAX_MERGE_RETRIES + 1,
    removal !== null && kind === "failed_checks" ? `removal:${removal.createdAt}` : null,
  );
  if (isMergeGroupPending(outcome)) return outcome;
  // No classified failure: still carry the known removal reason so the status stays truthful.
  if (outcome === null) return kind === null ? null : { decision: null, removal: kind };
  return { ...outcome, removal: kind };
}

/** A classified queue departure: a recorded eviction, or just the removal reason when nothing was
 *  recorded (e.g. `base_changed`, or a conflict). */
export type ClassifiedEviction = (EvictionOutcome & { removal: QueueRemovalKind | null }) | { decision: null; removal: QueueRemovalKind };

/** The ONE set of side effects of a classified queue departure, shared by the poller and the
 *  landed probe (issue #1465): the truthful `dequeued:<reason>` status, a log reason, and — on a FRESH
 *  re-queue decision — the PR comment linking the failing merge-group jobs. */
export async function applyEvictionEffects(
  repo: string,
  number: number | string,
  token: string,
  st: { mergeStateStatus?: string | null },
  skew: ClassifiedEviction | null,
  post: (repo: string, number: number | string, token: string, body: string) => Promise<unknown> = enqueueViaComment,
  commentTimeoutMs = 15_000,
): Promise<{ reason: string; dequeuedAs: string }> {
  const dirty = st.mergeStateStatus === "DIRTY";
  if (skew === null) return { reason: dirty ? "conflict" : "dropped from queue", dequeuedAs: dirty ? "conflict" : "dropped" };
  if (skew.decision === null) return { reason: `removed from queue (${skew.removal})`, dequeuedAs: skew.removal };
  const dequeuedAs = skew.removal ?? (skew.decision === "manual" ? "manual" : "failed_checks");
  const reason = skew.decision === "manual" ? `removed by a person (${skew.record.excerpt})` : skew.removal === "unmet_condition" ? `queue condition unmet: ${skew.record.checks.join(", ") || "not named"}` : `merge group failed: ${skew.record.checks.join(", ")} — ${skew.decision}`;
  if (skew.fresh && (skew.decision === "transient" || skew.decision === "innocent")) {
    // Best-effort and BOUNDED: a stalled POST must never block the self-scheduling poll loop (and
    // with it the dequeue record + `merge-evicted` handoff), so it races a deadline.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[merge] re-queue comment ${repo}#${number}: timed out after ${commentTimeoutMs}ms`);
        resolve();
      }, commentTimeoutMs);
    });
    const sent = Promise.resolve()
      .then(() => post(repo, number, token, requeueComment(skew.failures, skew.decision)))
      .then(
        () => undefined,
        (err) => {
          console.warn(`[merge] re-queue comment ${repo}#${number}: ${err}`);
        },
      );
    await Promise.race([sent, deadline]).finally(() => clearTimeout(timer));
  }
  return { reason, dequeuedAs };
}

/** Pure: the PR comment posted when the loop RE-QUEUES after a merge-group failure it judged not to
 *  be the PR's own (issue #1465), linking the failing jobs. */
export function requeueComment(failures: readonly { name: string; url?: string }[], decision: string): string {
  const lines = failures.map((f) => (f.url ? `- [${f.name}](${f.url})` : `- ${f.name}`));
  const why = decision === "innocent" ? "the failure is attributed to another PR in the same merge group" : "the failure does not look like this PR's own (it passes on the PR's head and the logs do not name its files)";
  return [
    `The merge queue removed this PR because checks failed on the merge group, and ${why}. Re-queueing it (this counts against the merge retry budget).`,
    "",
    "Failing jobs:",
    ...(lines.length > 0 ? lines : ["- (none readable)"]),
    "",
    "<!-- nano-agent -->",
  ].join("\n");
}

/** Decide what to do with a PR the process enqueued (parked at `wait-landed`), from its current
 *  GitHub merge state:
 *   • `landed`  — the queue merged it → publish `merge-landed` (advance to mark-merged).
 *   • `evicted` — it fell out of the queue → publish `merge-evicted` so the process re-arms the
 *     merge poller and the mergeable gate re-runs (auto-rebase for a conflict, `fix-ci` for a red
 *     required check, re-enqueue otherwise). Two independent signals mean "evicted": a live merge
 *     CONFLICT (`DIRTY`) — observable even in token mode — OR ground-truth `mergeQueueEntry === false`,
 *     i.e. the base branch has a native GitHub merge queue but the PR is no longer enrolled in it.
 *     The latter is what catches the #702 wedge: a PR evicted because required checks FAILED on the
 *     speculative `merge_group` commit is NOT `DIRTY` (its head reverts to BLOCKED/UNSTABLE/CLEAN),
 *     so inferring from `mergeStateStatus` alone kept it waiting out the full `landedWaitTimeout`
 *     then pulled in a human, instead of auto-re-driving `fix-ci`.
 *   • `waiting` — still legitimately in the queue. A queuing PR is frequently reported
 *     BLOCKED/UNSTABLE (a pending queue check) — that is NOT eviction. `mergeQueueEntry` is only
 *     `false` when the queue definitively dropped it; `null` (unprobed / token GraphQL error / a
 *     Mergify/plain repo with no native queue) leaves the #556 `landedWaitTimeout` backstop to
 *     handle a genuinely-never-lands wedge, so we never falsely evict there. */
/** Issue #1474: how long a `queued` PR may go without a CONFIRMED native merge-queue entry
 *  (`mergeQueueEntry !== true`) on a repo that does not land through Mergify before the queued pass
 *  treats it as evicted and re-arms it. Bounds the "queued but not actually in any queue" status. */
export const QUEUED_WITHOUT_ENTRY_WINDOW_MS = 20 * 60_000;

/** Pure (issue #1474): a `queued` PR that is still "waiting" by {@link queuedVerdict} but has had no
 *  confirmed merge-queue entry for longer than {@link QUEUED_WITHOUT_ENTRY_WINDOW_MS} since its last
 *  enqueue attempt (`since`). A Mergify-landed repo has no native queue (its entry is never probed),
 *  so it is exempt — `observeMergifyDeparture` (issue #2006) sees its evictions instead. */
export function queuedWithoutEntryOverdue(
  st: Pick<PrState, "merged" | "mergeQueueEntry">,
  since: string | null | undefined,
  landMethod: string | null,
  nowMs: number,
  windowMs: number = QUEUED_WITHOUT_ENTRY_WINDOW_MS,
): boolean {
  if (st.merged || st.mergeQueueEntry === true) return false;
  if (landMethod === null || landMethod === "mergify-queue") return false;
  const sinceMs = Date.parse(since ?? "");
  return Number.isFinite(sinceMs) && nowMs - sinceMs > windowMs;
}

/** Issue #1474: audit outcome recorded each time a `queued` PR is re-armed for a missing queue entry. */
export const NO_ENTRY_EVICTED_OUTCOME = "no-entry-evicted";
/** Issue #1474: how many missing-entry re-arms a PR gets (since its last `merged` row) before the
 *  poller stops re-enqueueing and leaves the landed-wait timeout to escalate. */
export const MAX_NO_ENTRY_EVICTIONS = 3;

/** Pure (issue #1474): true once a PR has used up its {@link MAX_NO_ENTRY_EVICTIONS} missing-entry re-arms. */
export function noEntryEvictionsExhausted(rows: readonly { id?: unknown; outcome?: unknown }[], max: number = MAX_NO_ENTRY_EVICTIONS): boolean {
  let lastMerged = Number.NEGATIVE_INFINITY;
  for (const r of rows) if (r.outcome === "merged") lastMerged = Math.max(lastMerged, Number(r.id));
  return rows.filter((r) => r.outcome === NO_ENTRY_EVICTED_OUTCOME && Number(r.id) > lastMerged).length >= max;
}

/** Pure (issue #1474 review): a non-conflict, confirmed queue absence (`mergeQueueEntry === false`)
 *  with no classified merge-group failure behind it (including an unclassified `other` removal). Such re-arms charge the SAME bounded
 *  {@link MAX_NO_ENTRY_EVICTIONS} budget as an overdue missing entry, in the poller and the landed probe. */
export function unexplainedQueueAbsence(st: Pick<PrState, "mergeQueueEntry" | "mergeStateStatus">, classification: unknown): boolean {
  if (st.mergeQueueEntry !== false || st.mergeStateStatus === "DIRTY") return false;
  if (classification == null) return true;
  // Issue #1465 review: an automated removal with no recognised reason and no classified failure
  // (`{ decision: null, removal: "other" }`) is just as unexplained — it must spend the bounded
  // recovery budget, or it could re-queue forever. Its `dequeued:other` status reason is kept by
  // the caller, which still passes the classification to `applyEvictionEffects`.
  if (typeof classification !== "object") return false;
  return "decision" in classification && classification.decision === null && "removal" in classification && classification.removal === "other";
}

/** Per-PR first unconfirmed-membership observation, keyed to its enqueue generation (`since`). */
const UNCONFIRMED_ENTRY_SINCE = new Map<string, { since: string | null; firstAt: string }>();

/** Issue #1474: record/clear the first time this enqueue generation was seen WITHOUT a confirmed
 *  queue entry; returns that instant (ISO), or null while membership is confirmed. A new generation
 *  (`since` changed) restarts the window. Process restarts restart it too (conservative: later eviction). */
export function trackUnconfirmedEntry(
  map: Map<string, { since: string | null; firstAt: string }>,
  prKey: string,
  since: string | null,
  entry: boolean | null | undefined,
  nowMs: number,
): string | null {
  if (entry === true || since === null) {
    map.delete(prKey);
    return null;
  }
  const cur = map.get(prKey);
  if (cur && cur.since === since) return cur.firstAt;
  const firstAt = new Date(nowMs).toISOString();
  map.set(prKey, { since, firstAt });
  return firstAt;
}

export function queuedVerdict(st: PrState): "landed" | "evicted" | "waiting" {
  if (st.merged) return "landed";
  // A live conflict is an eviction (works in token mode, where `mergeQueueEntry` is unprobed).
  if (st.mergeStateStatus === "DIRTY") return "evicted";
  // Ground-truth: enrolled in a native merge queue and now gone → evicted for ANY reason (a red
  // `merge_group` build, base moved, manual dequeue), not just a conflict (#702).
  if (st.mergeQueueEntry === false) return "evicted";
  return "waiting";
}

/** The subset of a Camunda-8 `/v2/jobs/search` result item this app reads. `worker` is the
 * leasing worker's name (empty/absent until an agent activates the job); `deadline` is the
 * activation lock's expiry (ISO ts). */
export interface JobSearchItem {
  worker?: string;
  deadline?: string | null;
  state?: string;
  /** The job's `zeebe:taskDefinition` type — read to defensively re-filter the wire `$in` type
   * filter so a non-agent job can never masquerade as a leasing convergence agent. */
  type?: string;
  /** The owning process instance — keyed into the activation ledger (issue #879). */
  processInstanceKey?: string;
  /** The engine job key — the unique id of THIS job attempt. The activation ledger uses it to tell one
   * attempt of a retrying agent task from the next (issue #879 review). */
  jobKey?: string;
  /** The job's BPMN element — keys a delivery-graph node's ledger row (issue #1016). */
  elementId?: string;
  /** The task occurrence — names the job's WIP checkpoint ref (issue #891). */
  elementInstanceKey?: string;
  /** The owning process definition — identifies a compiled delivery-graph job (issue #1016). */
  processDefinitionId?: string;
}

/** Records a COMPLETED toggle/ready nudge's head (PR #1791 review). The ONE path for every completed
 * non-close nudge — fresh, and each recovered toggle (intent-only proven by the transition count, converted
 * and ready again, restored own convert): it supersedes older close attempts FIRST, so a delayed
 * confirmation of an expired attempt can never recreate an intent whose OPEN reconciliation would then
 * overwrite this head and nudge it again. */
async function recordRecoveredToggle(data: DataLayer, prKey: string, head: string): Promise<void> {
  await recordCompletedToggleNudge(data, prKey, head);
}
