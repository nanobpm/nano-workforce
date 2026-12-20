// nano-workforce — the app's business logic over the Urban runtime seams (ADR 0055).
//
// The action handlers (`actions/*.ts`) and the review-ready poller (`main.ts`) both call
// these functions. Actions receive `app.data` (the typed datasource gateway) and
// `app.engine` (the transport-agnostic engine client) from the injected `AppApi`; the
// poller passes the same `DataLayer` + `EngineClient` obtained from `main.ts`.
//
// Data access goes through the record-oriented gateway (`data.table<T>(name, pk)` — the RAD
// `Table<T>` surface), not hand-written SQL. Row shapes are declared inline here.

import type { DataLayer, EngineClient, GatewayDataSource } from "@nanobpm/urban";
import { ABANDONED_STATUS, abandonTokenFromUrl, abandonUrl, mintAbandonToken, renderAbandonBrief } from "./abandon.ts";
import { matchAdjudication, prAdjudications, resetAdjudications } from "./adjudications.ts";
import {
  AGENT_SLA_JOB_TYPES,
  agentJobAttempts,
  deliveryNodeActivationJobType,
  pruneAgentActivationLedger,
  recordAgentJobAttempt,
  recordAgentJobObservation,
} from "./agentActivationLedger.ts";
import { completeEscalationAsHuman, completeEscalationAutoApplied, escalationFormId } from "./agentCompletion.ts";
import { currentClaimRegistry } from "./agentic/claim-registry.ts";
import { currentPresenceRegistry } from "./agentic/families/presence.family.ts";
import { AGENT_SLA_TIMEOUT, type ResolvedAgentSla } from "./agentSla.ts";
import { githubAssessmentCarryReader, postAssessmentCarriedStrict } from "./assessmentCarry.ts";
import { admitWithAutoAcceptPolicyHeld, autoAcceptPolicyLockKey, defaultFollowUpStarter, pollAutoAcceptFollowUps, withKeyLock } from "./autoAccept.ts";
import {
  adoptsAutoResolveEscalations,
  inheritExplicitAutoResolveEscalations,
  promotesAutoResolveEscalationsSource,
  readAutoResolveEscalationsSource,
  recordAutoResolveEscalationsSource,
  resolveAutoResolveEscalations,
} from "./autoResolveEscalations.ts";
import { maybeUpdateBehindBranch } from "./behindBaseRemedy.ts";
import {
  CAPS_RESOLVED_MESSAGE,
  type CapabilityNeed,
  capabilityGateKey,
  capabilityNeedToProbeInput,
  capabilityTaskBarrierKey,
  type ResolvedCapability,
  renderResolvedDepsBrief,
  UnresolvableCapabilityRefError,
} from "./capabilityNeed.ts";
import { type CapacityJob, deriveCapacityState, isAgentJobType, recordCapacitySamples, rollupCapacity } from "./capacity.ts";
import { afterAssessmentRelease, type CloserLookState, isSameAssessmentWait, NEW_HEAD_TRIGGER, ownedAssessmentWait, readCloserLook, retireAssessmentWait, sameHead, writeCloserLook } from "./closerLook.ts";
import { loadStewardGrants } from "./closerLookSteward.ts";
import { fileHotspotIssues, recordConflictObservation } from "./conflictHotspots.ts";
import { type ConflictStrategy, type ConflictStrategyDeps, renderConflictStrategyBrief, resolveConflictStrategy } from "./conflictStrategy.ts";
import {
  activeConformanceReviews,
  CONFORMANCE_ESCALATION_ELEMENT,
  conformanceEscalationQuestion,
} from "./conformance.ts";
import { envContract, readEnv, readEnvOr } from "./contracts.ts";
import { resolveConvergedPrThreads } from "./convergedThreads.ts";
import { makeDefaultReadHead } from "./currentHead.ts";
import { isUniqueConstraintFence } from "./dbFence.ts";
import { deriveDelivery, EPIC_LIVE_STATUSES, TERMINAL_STATUSES } from "./delivery.ts";
import { DELIVERY_GRAPH_PROCESS_ID, isDeliveryHostDelegateJobType } from "./deliveryGraphCompiler.ts";
import { fetchFullVariableValue } from "./deliveryGraphProgress.ts";
import { sweepExpiredProposals } from "./deliveryGraphProposals.ts";
import { activeElementIdsOf, DELIVERY_GRAPH_TERMINAL_STATUSES, type DeliveryGraphRun, deliveryGraphRuns, deliveryGraphRunsTracking, deriveDeliveryPhase, effectiveDeliveryRunStatus, parseHumanLabels, reconcileOriginalInstanceBeforeRelaunch, reconcileStaleLaunchClaim, reopenMisclassifiedTerminalRun, type TrackedDeliveryGraphRun } from "./deliveryGraphRun.ts";
import { decodeLivePrompt, deliveryHumanContextQuestion, deliveryHumanContextUrl, isDeliveryHumanElement, needsLiveDeliveryPrompt } from "./deliveryHuman.ts";
import { fetchSubIssueKeys } from "./deliveryPrecheck.ts";
import { fleetSupportsDurableResume } from "./durableResume.ts";
import { deriveEffectiveSettings } from "./effectiveSettings.ts";
import { type EngineHeaderSource, type EngineRest, engineHeaderSource, resolveEngineHeaders } from "./engineAuth.ts";
import { resolveEngineAddress } from "./enginePreflight.ts";
import { deriveEpicPhaseLive, deriveTerminalEpicPhase } from "./epicPhase.ts";
import { ESCALATION_STEWARD_PROCESS_ID } from "./escalationSteward.ts";
import { blockedFeatureQuestion, deriveFeatureCompletion, deriveFeatureDelivery, FEATURE_BLOCKED_ELEMENT, FEATURE_ESCALATION_ELEMENT, FEATURE_RUN_STATUSES, type FeatureRunStatus, featureEscalations, featureRuns, featureRunsTracking, foldCompletedFeatureRun, foldKeylessFeatureRun, projectFeatureLease, readinessWaitLabel, stampFeatureEngineCompleted, withFeatureLaunchLock } from "./feature.ts";
import { issueDependencyReadiness } from "./featureReadiness.ts";
import { defaultFollowUpGithub } from "./followUpGithub.ts";
import { clearFollowUpPolicy, FOLLOWUP_REVIEW_ELEMENT, followUpReviewSubjects, openFollowUpReviewKeys, pollFollowUps } from "./followUps.ts";
import {
  FRICTION_PROCESS_ID,
  FRICTION_SUMMARY_ELEMENT,
  frictionAppBaseUrl,
  frictionIntervalMs,
  frictionRepo, frictionSummaryMayBeOpen, frictionSweepSummary, frictionSweeps } from "./friction.ts";
import {
  approveWorkflowRun,
  cancelPendingAutoMerge,
  classifyMergeability,
  classifyPrLiveness,
  coalesceTitle,
  createIssue,
  dequeuePr,
  enqueueViaComment,
  ensureFreshHeadRun,
  ensurePromotionPr,
  type FreshHeadRunResult,
  fetchBaseRequiresLinearHistory,
  fetchBranchHead,
  fetchDefaultBranch,
  fetchDraftHold,
  fetchDraftTransitionCount,
  fetchIssueState,
  fetchLatestCopilotReview,
  fetchMergeGroupFailures,
  fetchPrFiles,
  fetchPrHead,
  fetchPrMeta,
  fetchPrReviews,
  fetchPrState,
  fetchReviewThreads,
  fetchTrialMergeAlone,
  fetchViewerLogin,
  findIssuesByMarker,
  githubRest,
  hasCopilotWorkStarted,
  hasPendingCopilotReviewer,
  isCopilotReviewInFlight,
  isNotAPullRequestError,
  listActionRequiredRuns,
  type MergeMethod,
  markPullRequestReady,
  nativeMergeArmed,
  type PrState,
  prefetchPrSnapshots,
  prSnapshots,
  removeCopilotReviewer,
  reopenPullRequestWithRetry,
  requestCopilotReview,
  runGh,
  runInPollPass,
  useGh,
} from "./github.ts";
import { pollGithubTransientIncidents } from "./githubIncidentRevival.ts";
import { githubCancelSignal, githubFetch, withGithubCancel } from "./githubTransient.ts";
import { flushGithubCalls, recordRateLimitSamples, rollupGithubUsage, withGithubStage } from "./githubUsage.ts";
import { assessmentAcceptor, assessmentHeadFromQuestion, ESCALATION_CONTEXT_UNAVAILABLE_QUESTION, isAssessmentAccepted, STEWARD_ACCEPTOR, type StewardGrants } from "./humanAssessment.ts";
import { activeStatusesFor, derivedTrackingTable, trackingTargetFor } from "./instanceTracking.ts";
import { refreshIntermittentTests } from "./intermittentTests.ts";
import { escalatedForInstance, ISSUE_LABELLING_REVIEW_ELEMENT, issueLabellingDecisions, labellingReviewQuestion } from "./issueLabelling.ts";
import { type DeliveryOwnerReaders, parentLiveOwner, pollUnownedSkippedFeatures, unownedLabelPatch } from "./issueOwnership.ts";
import { type IssueComment, listIssueComments, retryOutstandingIssuePrLinks } from "./issuePrLink.ts";
import { pollLineage } from "./lineage.ts";
import { DEQUEUED_OUTCOME, hasOutstandingQueueEntry, type NativeArmProbe, outstandingQueueEntry, queueObservationGeneration, recordDequeued } from "./mergeAudit.ts";
import { mergeGroupWaitReason, pendingSkewRoute, recordMergeGroupEviction, routedRow, skewRouteOverride } from "./mergeGroupSkew.ts";
import { conflictingFilesAgainstBase } from "./mergeTreeCheck.ts";
import { type RebaseReviewDecision, rebaseReviewDecision, recordRebaseDecision, reviewVerdictClean } from "./rebaseReviewCarry.ts";

/** The GitHub-backed {@link NativeArmProbe} for `prKey` (issue #1140): asked before an expired native
 * merge reservation may be reclaimed. An unparseable key answers unknown (fail closed). */
export function nativeArmProbeFor(prKey: string, token: string): NativeArmProbe {
  return async () => {
    const p = parsePr(prKey);
    return p === null ? null : nativeMergeArmed(p.repo, p.number, token);
  };
}

import { classifyPrHead, ForkUnservableError, forkCiApprovedKeys, forkRefusal, holdForForkCiApproval, pollForkCiApprovals, workspaceRepoFor } from "./forkPr.ts";
import { checksPendingTimeout, mergeableRepollInterval, mergeableWaitTimeout } from "./mergeableWait.ts";
import { healFalseMerges, isAmbiguousMergeSignal, isConfirmedMerged, landedRevision, retractFalseMerge } from "./mergedTruth.ts";
import { mergeLanes, readExclusions } from "./mergeExclusion.ts";
import { mergeLandedWaitTimeout } from "./mergeLandedWait.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import {
  draftPromotionReady,
  type FreshHeadRunAction,
  freshHeadRunAction,
  headRunPresenceCount,
  loadMergeProtocol,
  loadMergeProtocolChecked,
  type MergeProtocol,
  mergeProtocolWarnings,
  refreshMergeProtocolDiagnostics,
  withGithubRequiredChecks,
} from "./mergeProtocol.ts";
import { laneOrderEdges, type PrLaneDecision, planPrLane, taskDependencyDepths } from "./mergeTrain.ts";
import { clearPrRelease, featureEscalationsOrphanStore, ingestLeaveAnswers, pollOrphanPrSweep, shouldClearReleaseOnSubmit, sqlPrReleaseStore } from "./orphanPrSweep.ts";
import { DEFAULT_OVERLAP_POLICY, type OverlapPolicy } from "./overlapPolicy.ts";
import {
  admitPlan,
  capabilityGates,
  ESCALATION_SLA_TIMEOUT,
  inboundPlanDeps,
  type Plan,
  planReviews,
  plans,
  plansTracking,
  planTaskDeps,
  planTaskNeeds,
  planTasks,
} from "./plan.ts";
import { PR_TRACKING_RELATION } from "./planRollups.ts";
import {
  defaultOverlapIo,
  detectPrOverlaps,
  isOverlapEdgeMoot,
  isParked,
  needsLiveReadiness,
  OVERLAP_IO_TIMEOUT_MS,
  type OverlapCandidate,
  type OverlapRelation,
  overlapEdgeAction,
  overlapEdgesClosingCycle,
  overlapHold,
  overlapStatusReason,
  type PrOverlap,
  queueEntryLiveness,
  readOverlapsByPr,
  recordOverlaps,
  refreshOverlapBodies,
  resolveReversedOverlapEdges,
  retryStaleOverlapBodies,
  reverseRetiredOverlapEdges,
  withOverlapDeadline,
  wouldCloseCycle,
} from "./prOverlap.ts";
import { derivePromotionState, isEpicIntegrationBranch, isPromotable, promotionPrBody, promotionPrTitle } from "./promotion.ts";
import { type ParsedPr, parsePr } from "./prParse.ts";
import { evictFromLandingQueue } from "./queueEviction.ts";
import {
  defaultProbeExec,
  type ProbeExec,
  probeOnce,
  READINESS_READY_MESSAGE,
  type ReadinessProbe,
  readinessPollEvery,
  readinessTimeout,
} from "./readiness.ts";
import { ENGINE_TERMINAL_STATES, ORPHANED_STATUS } from "./reconcile.ts";
// The repository-provisioning envelope builder lives in its own module (app/repoEnvelope.ts) so the
// PRE-PR implementation dispatch (`feature.ts`/`plan.ts`) can reuse the ONE canonical implementation
// without a `plan.ts ↔ service.ts` import cycle (issue #684). Imported for the PR-based callers
// (submitPr/startMerge) and re-exported below so the long-standing `import { repoEnvelopeVars } from
// "./service.ts"` call sites (and its tests) keep resolving.
import { repoEnvelopeVars } from "./repoEnvelope.ts";
import { LOCK_DRAIN_TIMEOUT } from "./repoLock.ts";
import { pollRepoLocks } from "./repoLockReconciler.ts";
import {
  invalidateTrackedRunsScan,
  parkPrRunSharedHold,
  reacquireParkedPrRunLock,
  rebindRepoLocks,
  rebindRepoLocksIn,
  releaseGraphRunLocksConfirmed,
  releasePrRunLock,
  sweepStrandedGraphLocks,
  wakeLockWaiter,
  withLockFence,
  withRepoLock,
  withTrackedRunsScanMemo,
} from "./repoLockStore.ts";
import { isMissing, MissingRequiredVariableError } from "./requiredVariables.ts";
import { maybeStartRetro } from "./retro.ts";
import {
  clampNudgeMinutes,
  escalatedWaitReason,
  isoDuration,
  isoDurationToMs,
  isReviewMissingOrStale,
  isReviewStale,
  isReviewWaitOpen,
  REVIEW_WAIT_ENDED_OUTCOME,
  REVIEW_WAIT_STATUSES,
  reviewHeadToken,
  reviewWaitReason,
  reviewWaitTimeout,
} from "./reviewWait.ts";
import { getRunAgentSla, recordRunAgentSla } from "./runAgentSla.ts";
import { serialTx } from "./serialTx.ts";
import { currentTriageGithub, pollTriageReplies, TRIAGE_REVIEW_ELEMENT, triageReviewQuestion, triageRuns } from "./triage.ts";
import { trialMergeAudits } from "./trialMerge.ts";
import { deleteUnmanagedRows, identityOf, scanUnmanagedPrs, type TrackedIndex } from "./unmanagedPrs.ts";
import {
  buildUserTaskRow,
  HUMAN_ESCALATION_ELEMENT,
  LOCK_DRAIN_ESCALATION_ELEMENT,
  latestFeatureEscalationQuestion,
  latestOpenEscalationQuestion,
  latestPlanReviewFindings,
  latestTrialMergeQuestion,
  lockDrainEscalationQuestion,
  type OpenEscalation,
  PLAN_REVIEW_ELEMENT,
  PR_ESCALATION_PRODUCER_ELEMENTS,
  PR_MERGE_APPROVAL_ELEMENT,
  PR_RECORD_ANSWER_ELEMENT,
  PR_RECORD_MERGE_ANSWER_ELEMENT,
  PR_WAIT_ANSWER_ELEMENT,
  PR_WAIT_MERGE_ANSWER_ELEMENT,
  prEscalations,
  READINESS_ESCALATION_ELEMENT,
  READINESS_ESCALATION_PF_ELEMENT,
  readinessEscalationQuestion,
  reconcileUserTasks,
  TRIAL_MERGE_ELEMENT,
  toOpenEscalation,
  type UserTaskContext,
  type UserTaskRow,
  userTaskKindLabel,
  userTasks,
} from "./userTasks.ts";
import { deriveWaitGate } from "./waitGate.ts";
import { waveMergeTargets } from "./waves.ts";
import { WorldStore } from "./world/index.ts";

/** The BPMN process that drives review convergence (`resources/processes/convergence-loop.bpmn`). */
export const PROCESS_ID = "convergence-loop";
/** The BPMN process that lands a converged PR (`resources/processes/merge-loop.bpmn`). */
export const MERGE_PROCESS_ID = "merge-loop";
/** Job type of the external review agent (the `review-round` service task's `zeebe:taskDefinition`
 * in convergence-loop.bpmn). Deliberately NOT hosted here — an external harness services it; the
 * activation poll keys off it to tell "agent working" from "queued". */
const REVIEW_JOB_TYPE = "senior:pr-review";
/** Job type of the local adversarial-review agent (the `adversarial-review` service task's
 * `zeebe:taskDefinition` in convergence-loop.bpmn, issue #844). Like {@link REVIEW_JOB_TYPE} it is
 * serviced by an external harness while the PR stays `converging`, so the activation poll must
 * treat it as another live convergence agent — otherwise the grid reports "queued" for the whole
 * adversarial pass even though an agent has leased the job. */
const ADVERSARIAL_JOB_TYPE = "senior:adversarial-review";
/** Every external-agent job type the convergence loop parks on while the PR reads `converging`.
 * `pollJobActivation` reconciles `active_worker`/`lease_until` against ANY of these so the
 * review-round ↔ adversarial-review handoff (same `converging` status, different job type) never
 * flashes a phantom "queued". Typed `readonly string[]` (not `as const`) so `.includes(aString)`
 * needs no `as` cast at the read site. */
/** The closer-look assessor agent (issue #1398) parks the loop while the PR reads `converging`. */
export const CLOSER_LOOK_ASSESS_JOB_TYPE = "senior:closer-look-assess";
const CONVERGENCE_AGENT_JOB_TYPES: readonly string[] = [REVIEW_JOB_TYPE, ADVERSARIAL_JOB_TYPE, CLOSER_LOOK_ASSESS_JOB_TYPE];
/** Every external-agent job type the merge loop (`merge-loop.bpmn`) parks on while the PR reads
 * `merging` — the CI-fix cell (`senior:fix-ci`) and the rebase cell (`senior:rebase`). Issue #971:
 * without these, a PR in `merging` reported `activeWorker: null` while an agent held the job. */
const MERGE_AGENT_JOB_TYPES: readonly string[] = ["senior:fix-ci", "senior:rebase"];
/** The ONE status → agent-job-types map `pollJobActivation` reconciles against (keyed on the
 * DERIVED status; the PR row's `process_key` is the instance of that stage). */
const AGENT_JOB_TYPES_BY_STATUS: Readonly<Record<string, readonly string[]>> = {
  converging: CONVERGENCE_AGENT_JOB_TYPES,
  merging: MERGE_AGENT_JOB_TYPES,
};

/** Default round cap before the loop escalates to a human. A per-submit override (submit form /
 * webhook / start action) takes precedence; this env var sets the fleet-wide default. The cap
 * coercion + ceiling live in the pure `./rounds.ts` module (re-exported for callers). */
export { clampCiFixBudget, clampRounds, MAX_CI_FIX_CEILING, MAX_ROUNDS_CEILING } from "./rounds.ts";

import { healPrTitle } from "./prTitleHeal.ts";
import { clampCiFixBudget, clampRounds } from "./rounds.ts";
export const MAX_ROUNDS = clampRounds(process.env.NANO_PR_MAX_ROUNDS, 20);

/** Sentinel `submitPr` round budget: "keep the budget already persisted on this PR's row" (issue
 *  #1088 review). Resolved INSIDE the per-PR submit lock against the row as it is then, so a
 *  handoff/re-enroll never writes a stale snapshot (or the default) over a concurrently-stamped one. */
export const PERSISTED_MAX_ROUNDS = "persisted";
export type MaxRoundsArg = number | typeof PERSISTED_MAX_ROUNDS;

/** The round budget persisted on a PR row (`max_rounds`, issue #1088), clamped; the default when
 *  absent (no row, or a pre-154 row). The ONE reader handoffs, re-enrolls and `/run` share. */
export function persistedMaxRounds(row: { max_rounds?: number | null } | null | undefined): number {
  const v = row?.max_rounds;
  return typeof v === "number" && v > 0 ? clampRounds(v, MAX_ROUNDS) : MAX_ROUNDS;
}

/** How many times the merge stage will dispatch a `senior:fix-ci` agent to make a blocked PR's
 * failing required checks green before giving up and escalating to a human. Default 3; set
 * `NANO_PR_MAX_CI_FIX_ROUNDS=0` to disable auto-fix (a blocked PR escalates immediately). Unlike
 * the review-round cap this allows 0 (disable), so it parses directly rather than via clampRounds. */
export const MAX_CI_FIX_ROUNDS = clampCiFixBudget(process.env.NANO_PR_MAX_CI_FIX_ROUNDS, 3);

/** How many times the merge stage will dispatch a `senior:rebase` agent to bring a conflicting
 * (moved-base) PR up to date with its base before giving up and escalating to a human. Default 3;
 * set `NANO_PR_MAX_REBASE_ROUNDS=0` to disable auto-rebase (a conflicting PR escalates
 * immediately). Reuses the CI-fix budget clamp (allows 0 = disable, ceiling-capped). */
export const MAX_REBASE_ROUNDS = clampCiFixBudget(process.env.NANO_PR_MAX_REBASE_ROUNDS, 3);

/** How many times the merge stage will re-attempt a merge that GitHub aborted with a *transient*
 * base/head-moved race (see `isTransientMergeRace`) before giving up and escalating to a human.
 * The re-attempt runs on the settled base (no remediation agent); the cap keeps a continuously
 * moving base — or a persistently-failing merge — from spinning forever, escalating within
 * seconds-to-minutes instead. Default 5; set `NANO_PR_MAX_MERGE_RETRIES=0` to disable transient
 * retry (a race escalates immediately). Reuses the CI-fix budget clamp (allows 0 = disable). */
export const MAX_MERGE_RETRIES = clampCiFixBudget(process.env.NANO_PR_MAX_MERGE_RETRIES, 5);

/** How many times the convergence loop will re-dispatch the `senior:pr-review` (review-round) agent
 * to auto-ack unacked suppressed advisories before escalating to a human. When the converge-gate
 * blocks SOLELY on unacknowledged suppressed advisories (no unresolved inline threads), the block is
 * recoverable: re-running the review-round agent posts the missing `nano-ack:` threads and converges,
 * so the loop tries that — bounded — before parking the human `wait-answer` (issue #796). A resolved
 * `Declined … nano-ack:` advisory is an acknowledgement and CONVERGES (issue #787), so a decline does
 * not escalate; only the agent returning `needs_input` (a genuinely contested advisory it cannot
 * decide) or `blocked` (an external blocker it reports with a question — the `gw-status` arm at
 * `convergence-loop.bpmn:442-443` routes both to `wait-answer`), or this budget being exhausted,
 * escalates. Default 2; set
 * `NANO_PR_MAX_ACK_RETRIES=0` to escalate on the first ack-only block. Reuses the CI-fix budget clamp
 * (allows 0 = disable, ceiling-capped). */
export const MAX_ACK_RETRIES = clampCiFixBudget(process.env.NANO_PR_MAX_ACK_RETRIES, 2);

/** Local adversarial-review passes per convergence round (issue #844). An `addressed` round runs the
 * `senior:adversarial-review` agent over its diff BEFORE the round parks on `waiting_review` (the only
 * status the poller solicits a Copilot review for); non-blank findings re-dispatch `review-round`, up
 * to this many passes per round. Default 1; `NANO_PR_MAX_ADVERSARIAL_PASSES=0` disables the stage.
 * Reuses the CI-fix budget clamp (allows 0 = disable, ceiling-capped). The clamp fallback is
 * derived from the registered `default` so the schema stays the single source of truth (a
 * registry edit can't drift from a second literal here). */
export const MAX_ADVERSARIAL_PASSES = clampCiFixBudget(
  readEnvOr("NANO_PR_MAX_ADVERSARIAL_PASSES"),
  Number(envContract("NANO_PR_MAX_ADVERSARIAL_PASSES").default),
);

/** Per-PR adversarial-review budget (issue #1361): the stage runs only in convergence rounds
 * 1..`ADVERSARIAL_ROUNDS` (the `gw-adv-due` gate compares `round <= advRounds`), on top of the
 * per-round pass cap above. Default 2 (the registered `default`); 0 disables the stage. */
export const ADVERSARIAL_ROUNDS = clampCiFixBudget(
  readEnvOr("NANO_PR_ADVERSARIAL_ROUNDS"),
  Number(envContract("NANO_PR_ADVERSARIAL_ROUNDS").default),
);

/** How many times the mergeable-wait timeout backstop (`merge-stall-probe`) will re-derive
 * mergeability from ground truth and re-arm the merge stage before giving up and escalating to a
 * human. Bounds the timer arm of the `gw-merge-wait` event-based gateway so a dead in-process poller
 * (the #636 wedge) can never loop the probe forever: once the cap is exhausted, `gw-merge-stall`
 * routes to `merge-esc-conflict` (human escalation) instead of re-arming. Default 3; set
 * `NANO_PR_MAX_MERGE_STALL_ROUNDS=0` to escalate on the first stall. Reuses the CI-fix budget clamp
 * (allows 0 = escalate immediately, ceiling-capped). */
export const MAX_MERGE_STALL_ROUNDS = clampCiFixBudget(process.env.NANO_PR_MAX_MERGE_STALL_ROUNDS, 3);

/** How long an external AGENT service task may sit without completing before its interrupting
 * timer boundary fires and the process escalates for human attention. Seeded as the
 * `agentSlaTimeout` process variable at every process start that hosts an external agent task
 * (issue #849), and evaluated by the BOUNDED subset's boundary timers
 * (`<bpmn:timeDuration>=agentSlaTimeout`, FEEL at timer creation): the implement-cell, the
 * merge-cell's trial-merge, the merge-loop's rebase / fix-ci, and retro's conformance / synthesize.
 * The convergence-loop (review-round / adversarial-review / classify-scope) and plan-fanout (plan /
 * review-plan) tasks are only PRE-SEEDED here — their boundaries are intentionally deferred to #868
 * (a bpmn-auto-layout back-edge routing limitation, #867). Plan-fanout's inline wave `trial-merge`
 * (`plan-fanout.bpmn:524-542`) is likewise deferred: it is a separate external agent task from the
 * standalone `merge-cell` (which has no callActivity caller) on a rerun back-edge with no boundary
 * yet. For all of these this seed is preparation, not yet an armed bound. Unlike a human-decision
 * escalation (PT24H), an agent task has no human in
 * the loop — if its capability is unstaffed or the agent hangs/crashes without failing the job, the
 * token would otherwise park forever. Override with `NANO_PR_AGENT_SLA_TIMEOUT` (ISO-8601 duration).
 * The canonical validated constant lives in the leaf module `app/agentSla.ts` (re-exported here) so
 * `app/feature.ts`, `app/plan.ts`, `app/retro.ts`, and `app/deliveryRunner.ts` seed it without an
 * import cycle. */
export { AGENT_SLA_TIMEOUT } from "./agentSla.ts";

/** How long the convergence loop waits for a fresh review before escalating to a human. Seeded as
 * the `reviewWaitTimeout` process variable at submit and evaluated by the process's
 * `wait-review-timeout` timer catch (the timer arm of the event-based-gateway race against
 * `review-ready`). ISO-8601 duration; a malformed `NANO_PR_REVIEW_WAIT_TIMEOUT` falls back to the
 * default so an uninterpretable timer is never deployed. */
export const REVIEW_WAIT_TIMEOUT = reviewWaitTimeout(process.env.NANO_PR_REVIEW_WAIT_TIMEOUT);

/** How long the merge loop waits for a `queued` PR to actually land before escalating to a human.
 * Seeded as the `landedWaitTimeout` process variable at merge start and evaluated by the merge-loop's
 * `wait-landed-timeout` timer catch (the timer arm of the `eg-landed` event-based gateway, racing the
 * `merge-landed` / `merge-evicted` messages). `attempt-merge` classifies a merge as `queued` on an
 * ambiguous "merge queue" signal without verifying a real enqueue, so on a repo that never actually
 * queues a plain `gh pr merge` (e.g. Mergify) the loop would otherwise park at `wait-landed` forever
 * (issue #556). ISO-8601 duration; a malformed `NANO_PR_MERGE_LANDED_WAIT_TIMEOUT` falls back to the
 * default so an uninterpretable timer is never deployed. */
export const MERGE_LANDED_WAIT_TIMEOUT = mergeLandedWaitTimeout(
  process.env.NANO_PR_MERGE_LANDED_WAIT_TIMEOUT,
);

/** How long the merge loop waits for the in-process poller to publish `merge-ready` before the timer
 * arm of the `gw-merge-wait` event-based gateway fires and `merge-stall-probe` re-derives
 * mergeability from ground truth. Seeded as the `mergeableWaitTimeout` process variable at merge
 * start and evaluated by the merge-loop's `wait-mergeable-timeout` timer catch. `wait-mergeable` was
 * the only long-lived wait in the merge loop with NO bounded-wait timer, so a stalled poller (dead
 * across a redeploy, errored on a PR, or a skipped verdict) parked the instance at `waiting_merge`
 * forever with no timeout and no escalation (issue #636). ISO-8601 duration; a malformed
 * `NANO_PR_MERGEABLE_WAIT_TIMEOUT` falls back to the default so an uninterpretable timer is never
 * deployed. */
export const MERGEABLE_WAIT_TIMEOUT = mergeableWaitTimeout(
  process.env.NANO_PR_MERGEABLE_WAIT_TIMEOUT,
);

/** How long the merge loop parks at `wait-deps` for its recorded dependencies to merge before the
 * timer arm of `gw-deps-wait` escalates to a human (issue #1134: every wait is bounded — an overlap
 * or declared dependency whose leader never lands must not strand the follower silently). Seeded as
 * the `depsWaitTimeout` process variable; a malformed `NANO_PR_DEPS_WAIT_TIMEOUT` falls back to the
 * default so an uninterpretable timer is never deployed. */
export const DEPS_WAIT_TIMEOUT = isoDuration(process.env.NANO_PR_DEPS_WAIT_TIMEOUT, "PT24H");

/** How long the merge loop waits before re-deriving mergeability from ground truth when
 * `gw-mergeable` sees an async-`UNKNOWN` `"waiting"` verdict (issue #774). Seeded as the
 * `mergeableRepollInterval` process variable at merge start and evaluated by the merge-loop's
 * `wait-mergeable-repoll` timer catch. A `"waiting"` verdict means GitHub is still computing
 * mergeability in the background — so route it to a *bounded re-poll* (this timer → `merge-stall-probe`
 * → the existing `gw-mergeable` arms), not to a human. The re-poll shares the `mergeStallMax` budget
 * (`NANO_PR_MAX_MERGE_STALL_ROUNDS`) with the dead-poller stall backstop; once exhausted,
 * `gw-merge-stall` escalates. ISO-8601 duration; a malformed `NANO_PR_MERGEABLE_REPOLL_INTERVAL`
 * falls back to the default so an uninterpretable timer is never deployed. */
export const MERGEABLE_REPOLL_INTERVAL = mergeableRepollInterval(
  process.env.NANO_PR_MERGEABLE_REPOLL_INTERVAL,
);

/** Time budget for required checks pending on one head before the merge loop escalates (issue
 * #1215) — seeded as `checksPendingTimeout`; see `checksPendingTimeout` in app/mergeableWait.ts. */
export const CHECKS_PENDING_TIMEOUT = checksPendingTimeout(process.env.NANO_PR_CHECKS_PENDING_TIMEOUT);

/** Cooldown (ms) between the poller's automatic Copilot re-request nudges for a single waiting PR.
 * Copilot dismisses re-requests, so the poller retries — but not on every tick; this throttles it
 * to one attempt per window. Set via `NANO_PR_REVIEW_NUDGE_MINUTES` (minutes). */
export const REVIEW_NUDGE_MS = clampNudgeMinutes(process.env.NANO_PR_REVIEW_NUDGE_MINUTES) * 60_000;

/** Merge-loop head-current review request (issue #939). When the merge backstop finds no
 * head-current Copilot review (the loop's own rebase/fix push moved the head), the merge loop
 * requests the review itself and waits `REVIEW_REQUEST_WAIT` before re-checking — derived from the
 * SAME nudge window the convergence poller uses, so there is one knob for "how long to give Copilot".
 * It re-requests up to `MAX_REVIEW_REQUESTS` times before escalating (stating what was tried). */
export const REVIEW_REQUEST_WAIT = `PT${Math.round(REVIEW_NUDGE_MS / 60_000)}M`;
export const MAX_REVIEW_REQUESTS = 3;

/** Grace window (ms) before the `escalated`→`running` self-heal (below) may act on a row. The sole
 * writer of `status="escalated"` — `record-feature-escalation` — runs on the `escalated` arm and stamps
 * `updated_at` IMMEDIATELY BEFORE the engine creates the `feature-escalation` user task. A poll landing
 * in that window would see `openUserTasks` report none and wrongly heal the just-raised escalation back
 * to `running`, hiding it until a future write. Only heal rows whose escalation is older than this
 * window, by when the user task must already be observable — sparing the in-flight transition while
 * still reconciling genuinely-stranded rows. */
export const FEATURE_ESCALATION_HEAL_GRACE_MS = 60_000;

/** Grace window (ms) before the `escalated`→`converging` PR self-heal (below) may act on a row — the
 * convergence-path twin of `FEATURE_ESCALATION_HEAL_GRACE_MS` (issue #828). The sole writer of a PR's
 * `status="escalated"` — `pr.persist-escalation` — stamps the row IMMEDIATELY BEFORE the engine creates
 * the `wait-answer` / `wait-merge-answer` user task. A poll landing in that window would see
 * `openUserTasks` report none and wrongly heal the just-raised escalation back to `converging`, hiding
 * it before the operator can answer. Only heal rows whose escalation is older than this window, by when
 * the user task must already be observable. */
export const PR_ESCALATION_HEAL_GRACE_MS = 60_000;

/** Whether a converged PR is automatically driven to merge (the merge-loop). Default on; set
 * `NANO_PR_AUTO_MERGE=0` to stop at `converged` (review-only mode). */
export const AUTO_MERGE = !["0", "false", "off", "no"].includes(
  (process.env.NANO_PR_AUTO_MERGE ?? "1").trim().toLowerCase(),
);
/** Merge method passed to `gh pr merge` / the REST merge API. */
export const MERGE_METHOD: MergeMethod = (() => {
  const m = (process.env.NANO_PR_MERGE_METHOD ?? "squash").trim().toLowerCase();
  return m === "merge" || m === "rebase" ? m : "squash";
})();
/** Whether to pass `--admin` to `gh pr merge` (bypass branch policy where the operator is an
 * admin — mirrors the manual `gh pr merge --squash --admin` fallback some repos require). */
export const MERGE_ADMIN = ["1", "true", "on", "yes"].includes(
  (process.env.NANO_PR_MERGE_ADMIN ?? "0").trim().toLowerCase(),
);

// The `senior:pr-review` agent prompt is no longer read by the host: it is a generic resource
// (`resources/prompts/review-round.md`, deployed under the `resources/` deploy-by-convention layout
// — nano.app.json declares no `models`) linked into the task
// as `<zeebe:linkedResource resourceId="prompts/review-round.md" bindingType="latest" linkName="prompt"/>`
// and resolved by the engine at job activation. The host only carries runtime PR identity + the
// round counter now.

const now = () => new Date().toISOString();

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

interface PrDependency {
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

const prs = (data: DataLayer) => data.table<PullRequest>("pull_requests", "pr_key");
/** A PR row as seen through its derived tracking VIEW (`pull_requests__tracking`): the base columns
 * plus urban's ADR-0065 `derived_status`, which folds the reconciler's terminal edge
 * (out-of-band terminate → `abandoned`) over the worker-owned transient. */
export type TrackedPullRequest = PullRequest & { derived_status: string };
/** Read-only accessor over the PR derived tracking VIEW. Use this — and read `derived_status`, not
 * `status` — for any terminal-edge classification (delivery/promotion/feature reconciliation), so an
 * out-of-band-terminated PR (whose base row is still `converging`) is correctly seen as `abandoned`.
 * Worker-written terminals (`merged`/`converged`) pass through unchanged. Writes stay on `prs`. */
const PR_TRACKING_VIEW = trackingTargetFor("pull_requests").view;
export const prsTracking = (data: DataLayer) =>
  derivedTrackingTable<TrackedPullRequest>(data, "pull_requests", "pr_key");
const escs = (data: DataLayer) => data.table<Escalation>("escalations", "id");
const deps = (data: DataLayer) => data.table<PrDependency>("pr_dependencies", "pr_key");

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
  pr: { prKey: string; repo: string; number: number; url?: string; round?: number; abandonToken?: string },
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

/** Parse "owner/repo#123" or a canonical PR URL into its parts. Canonical implementation lives in
 *  `./prParse.ts` (a leaf module other leaf modules can reuse without cycling through this one); re-exported
 *  here so existing `import { parsePr } from "./service.ts"` call sites keep resolving. */
export { type ParsedPr, parsePr };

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
async function registerDependencies(data: DataLayer, prKey: string, depKeys: string[], token: string) {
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
  await refreshOverlapBodies(data, touched, token);
}

/** The merge-lane orderings around `prKey` as cycle-check edges (#1134 review) — a lane is a real
 * wait, so explicit-vs-automatic reconciliation must see it. Best-effort: an unreadable lane
 * decision reads as no lane edges (the prior behaviour), never failing the declaration. */
async function laneEdgesBestEffort(data: DataLayer, prKey: string): Promise<{ pr_key: string; depends_on_key: string }[]> {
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

/** Add an AUTOMATIC overlap edge (issue #1134): `source = 'overlap'`, so the merge stage may waive it
 * once its leader can never land. Never downgrades an existing (explicit) edge — an edge already
 * present keeps its provenance. The edge is COMMITTED under the repo's graph lock — the same lock
 * every explicit writer takes — after re-checking reachability against the CURRENT graph plus
 * `extraEdges` (lane orderings): an explicit edge declared while the overlap pass was reading GitHub
 * can never be closed into a cycle (#1134 review). Returns false when the edge was refused. */
export async function addOverlapDependency(
  data: DataLayer,
  prKey: string,
  depKey: string,
  extraEdges: readonly { pr_key: string; depends_on_key: string }[] = [],
  overlapRows: readonly PrOverlap[] = [],
): Promise<boolean> {
  if (depKey === prKey) return false;
  // Both endpoints' dependency locks (PR #1137 review): the edge gates prKey AND, when prKey is
  // queued, creates an incoming queue barrier on depKey that depKey's land-time check must see.
  return withRewriteLocks(
    prKey,
    async () => {
      let added = false;
      await serialTx(data.open(), async (q) => {
        const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
        // Overlap ordering is SOFT (issue #1397): a re-derivation replaces this pair's previous
        // AUTOMATIC order rather than being flipped back by it — a stale reverse overlap edge must not
        // keep a ready PR behind one that just resubmitted.
        const isStaleReverse = (e: PrDependency) => e.source === "overlap" && e.pr_key === depKey && e.depends_on_key === prKey;
        if (wouldCloseCycle([...all.filter((e) => !isStaleReverse(e)), ...extraEdges], prKey, depKey)) return;
        if (all.some(isStaleReverse)) {
          await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
            depKey,
            prKey,
          ]);
        }
        await q.exec(
          `INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, 'overlap')
           ON CONFLICT ("pr_key", "depends_on_key") DO NOTHING`,
          [prKey, depKey, now()],
        );
        await recordOverlaps(q, overlapRows);
        added = true;
      });
      return added;
    },
    [depKey],
  );
}

/** Record a CLEAN merge-tree result for the pair `a`/`b` (#1279 review): in ONE transaction under
 * both endpoints' dependency locks and the graph lock, drop every AUTOMATIC (`source='overlap'`) edge
 * between them — in either direction — and write the pair's informational rows. A former leader's
 * surviving incoming automatic edge would otherwise keep its peer waiting despite the clean result.
 * Explicit edges are never touched. */
export async function retireOverlapPairEdges(data: DataLayer, a: string, b: string, rows: readonly PrOverlap[]): Promise<void> {
  await withRewriteLocks(
    a,
    () =>
      serialTx(data.open(), async (q) => {
        await q.exec(
          `DELETE FROM "pr_dependencies" WHERE "source" = 'overlap' AND (("pr_key" = ? AND "depends_on_key" = ?) OR ("pr_key" = ? AND "depends_on_key" = ?))`,
          [a, b, b, a],
        );
        // Replace the pair's overlap rows: a pair with no remaining overlap (rows = []) must not keep
        // rendering a stale `waits-on` (#1279 review).
        await q.exec(`DELETE FROM "pr_overlaps" WHERE ("pr_key" = ? AND "other_key" = ?) OR ("pr_key" = ? AND "other_key" = ?)`, [a, b, b, a]);
        await recordOverlaps(q, rows);
      }),
    [b],
  );
}

/** Seams for {@link reconcileOverlapLeaders} (tests). */
export interface OverlapReconcileIo {
  policy?: (repo: string) => Promise<OverlapPolicy>;
  /** When the leader's open escalation was raised (oldest open PR user task), or null. */
  escalatedSince?: (prKey: string) => Promise<string | null>;
  nowMs?: () => number;
  /** Refresh the given PR bodies; resolves to the keys actually refreshed (a failed one is retried). */
  refreshBodies?: (keys: string[]) => Promise<string[] | undefined>;
  /** Per-poll-pass cache (issue #1416): shared across every `waiting_deps` PR of one pass. */
  pass?: OverlapPassCache;
  /** Read the overlap projection (default {@link readOverlapsByPr}); injectable for tests. */
  readProjection?: () => Promise<Map<string, PrOverlap[]>>;
}

/** Per-poll-pass memo for {@link reconcileOverlapLeaders} (issue #1416). The overlap projection is a
 * whole-table read over every overlap record (historical released/informational rows included) and
 * the policy is a repo descriptor read; without this cache each `waiting_deps` PR re-read both on
 * every pass, so the overhead grew with the waiting set and delayed eligible merges behind it. The
 * projection is invalidated whenever a reconcile changes an edge, so a later PR never renders stale
 * state. Create one per pass with {@link newOverlapPassCache}. */
export interface OverlapPassCache {
  policies: Map<string, Promise<OverlapPolicy>>;
  projection: Promise<Map<string, PrOverlap[]> | null> | null;
}

export function newOverlapPassCache(): OverlapPassCache {
  return { policies: new Map(), projection: null };
}

/** The head-of-line cap on `prKey`'s AUTOMATIC overlap edges while it waits in the merge stage
 * (issue #1279). Readiness ORDERING is `reevaluateOverlapOrdering`'s (#1397) — this pass never
 * reverses an edge. Per edge `prKey -> leader` ({@link overlapEdgeAction}):
 *   • release — the leader is over the round/escalation cap: the edge is dropped and the pair is
 *     recorded `released`;
 *   • keep — wait.
 * Runs on every poller pass over a `waiting_deps` PR, so a status change of either PR is picked up
 * on the next pass. Best-effort: any failure is logged and the edge stays as it was. Returns the
 * actions taken (for logs/tests). */
export async function reconcileOverlapLeaders(
  data: DataLayer,
  prKey: string,
  token: string,
  io: OverlapReconcileIo = {},
): Promise<{ leader: string; action: "release" }[]> {
  const done: { leader: string; action: "release" }[] = [];
  const edges = (await deps(data).find({ pr_key: prKey })).filter((d) => d.source === "overlap");
  if (edges.length === 0) return done;
  const self = await prsTracking(data).get(prKey);
  if (!self) return done;
  const parsed = parsePr(prKey);
  const readPolicy = (repo: string): Promise<OverlapPolicy> =>
    // Bounded (#1279 review): a stalled descriptor read must not wedge the serial merge poller.
    withOverlapDeadline(
      (io.policy ?? (async (r: string) => (await loadMergeProtocol(r, token).catch(() => null))?.overlap ?? DEFAULT_OVERLAP_POLICY))(repo),
      OVERLAP_IO_TIMEOUT_MS,
      `${prKey} overlap policy`,
    ).catch(() => DEFAULT_OVERLAP_POLICY);
  let policy: OverlapPolicy = DEFAULT_OVERLAP_POLICY;
  if (parsed) {
    let p = io.pass?.policies.get(parsed.repo);
    if (!p) {
      p = readPolicy(parsed.repo);
      io.pass?.policies.set(parsed.repo, p);
    }
    policy = await p;
  }
  const nowMs = (io.nowMs ?? Date.now)();
  for (const d of edges) {
    const leaderKey = d.depends_on_key;
    if (isEnrolling(leaderKey)) continue;
    const leader = await prsTracking(data).get(leaderKey);
    if (!leader || leader.status === "merged" || TERMINAL_STATUSES.includes(leader.derived_status)) continue;
    const escalatedSince =
      leader.status === "escalated" ? await (io.escalatedSince ?? ((k: string) => oldestOpenEscalation(data, k)))(leaderKey) : null;
    const leaderState = { status: leader.status, round: leader.current_round, escalatedSince };
    try {
      const action = await withRewriteLocks(
        prKey,
        () =>
          serialTx(data.open(), async (q): Promise<"keep" | "release"> => {
            const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
            const live = all.find((e) => e.pr_key === prKey && e.depends_on_key === leaderKey && e.source === "overlap");
            if (!live) return "keep";
            // Revalidate the snapshots inside the transaction (#1279 review): if either PR moved
            // (entered the merge stage, was cancelled/replaced) during the policy/lane awaits or the
            // lock wait, leave the edge for the next pass rather than act on obsolete state.
            const fresh = await q.query<{ pr_key: string; status: string; current_round: number; process_key: unknown }>(
              `SELECT "pr_key", "status", "current_round", "process_key" FROM "pull_requests" WHERE "pr_key" IN (?, ?)`,
              [prKey, leaderKey],
            );
            const fSelf = fresh.find((r) => r.pr_key === prKey);
            const fLeader = fresh.find((r) => r.pr_key === leaderKey);
            if (
              !fSelf ||
              !fLeader ||
              fSelf.status !== self.status ||
              fLeader.status !== leader.status ||
              Number(fLeader.current_round) !== Number(leader.current_round) ||
              String(fSelf.process_key ?? "") !== String(self.process_key ?? "") ||
              String(fLeader.process_key ?? "") !== String(leader.process_key ?? "")
            )
              return "keep";
            const act = overlapEdgeAction({ status: self.status }, leaderState, policy, nowMs);
            if (act === "keep") return act;
            await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
              prKey,
              leaderKey,
            ]);
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'released' WHERE ("pr_key" = ? AND "other_key" = ?) OR ("pr_key" = ? AND "other_key" = ?)`, [
                prKey,
                leaderKey,
                leaderKey,
                prKey,
              ]);
            return act;
          }),
        [leaderKey],
      );
      if (action === "keep") continue;
      done.push({ leader: leaderKey, action });
      console.log(`[overlap] ${prKey} released from ${leaderKey} (${leader.status}, round ${leader.current_round}): head-of-line cap`);
    } catch (err) {
      console.warn(`[overlap] ${prKey} -> ${leaderKey} reconcile: ${err}`);
    }
  }
  // Refresh the bodies whose overlap section changed: an edge was released, OR a displayed value
  // moved while the order stayed put (the follower entered `waiting_deps`, a leader's status/round
  // changed) — a `keep` pass must not leave a stale "why it waits" in the body (#1279 review).
  const keys = new Set([prKey, ...edges.map((d) => d.depends_on_key)]);
  const readProjection = () => (io.readProjection ?? (() => readOverlapsByPr(data)))().catch(() => null);
  // An edge released here changes the projection: drop the pass's copy so this and later PRs re-read.
  if (io.pass && done.length > 0) io.pass.projection = null;
  let projectionP = io.pass?.projection ?? null;
  if (!projectionP) {
    projectionP = readProjection();
    if (io.pass) io.pass.projection = projectionP;
  }
  const projection = await projectionP;
  const changed = [...keys].filter((k) => {
    if (done.some((x) => x.leader === k) || (k === prKey && done.length > 0)) return true;
    if (!projection) return false;
    const sig = JSON.stringify(projection.get(k) ?? []);
    if (overlapBodySigs.get(k) === sig) return false;
    return true;
  });
  if (changed.length > 0) {
    await (io.refreshBodies ?? ((k: string[]) => refreshOverlapBodies(data, k, token)))(changed).then(
      (ok) => {
        // Cache only the bodies actually refreshed (#1279 review): a failed fetch/update is retried
        // on the next pass instead of being remembered as rendered.
        const refreshed = Array.isArray(ok) ? new Set(ok) : new Set(changed);
        if (projection) for (const k of changed) if (refreshed.has(k)) rememberOverlapBodySig(k, JSON.stringify(projection.get(k) ?? []));
      },
      (err) => console.warn(`[overlap] ${prKey} body refresh: ${err}`),
    );
  }
  return done;
}

/** The overlap projection last rendered into each PR body by {@link reconcileOverlapLeaders}, so a
 * `keep` pass refreshes a body only when what it displays changed. Bounded (oldest evicted). */
const overlapBodySigs = new Map<string, string>();
const OVERLAP_BODY_SIGS_MAX = 2000;
function rememberOverlapBodySig(key: string, sig: string): void {
  overlapBodySigs.delete(key);
  overlapBodySigs.set(key, sig);
  if (overlapBodySigs.size > OVERLAP_BODY_SIGS_MAX) {
    const oldest = overlapBodySigs.keys().next().value;
    if (oldest !== undefined) overlapBodySigs.delete(oldest);
  }
}

/** When `prKey`'s currently open escalation was raised — the durable escalation's `asked_at`, stamped
 * by the producer (not the inbox projection's observation time, #1279 review) — or null. */
async function oldestOpenEscalation(data: DataLayer, prKey: string): Promise<string | null> {
  try {
    const open = await escs(data).find({ pr_key: prKey, status: "open" });
    const ts = open.map((e) => String(e.asked_at ?? "")).filter((x) => x !== "").sort();
    return ts[0] ?? null;
  } catch {
    return null;
  }
}

/** Serialise every mutation of a repo's dependency GRAPH (explicit writers and automatic overlap
 * commits alike), so a cycle check is always made against the graph it commits into. Taken AFTER
 * the per-PR dependency lock (consistent order: `deps:` then `graph:`). */
function withGraphLock<T>(prKey: string, fn: () => Promise<T>): Promise<T> {
  return withMergePolicyLock(`graph:${parsePr(prKey)?.repo ?? prKey}`, fn);
}

/** Thrown inside a dependency rewrite when it would add an edge to a PR whose dependency lock is not
 * held; the transaction rolls back and {@link withRewriteLocks} retries with the wider lock set. */
export class NeedDependencyLocks extends Error {
  readonly keys: readonly string[];
  constructor(keys: readonly string[]) {
    super(`dependency rewrite needs locks for ${keys.join(", ")}`);
    this.keys = keys;
  }
}

/** Run a dependency rewrite for `prKey` holding the dependency lock of EVERY PR it adds a prerequisite
 * to (#1134 review: a reversal B -> C must not race B's land-time check). Locks are taken in sorted
 * key order, then the graph lock — the same `deps:` before `graph:` order every writer uses — so two
 * multi-PR rewrites can never deadlock. Grows the set and retries when the rewrite reports a missing
 * lock; bounded because the set only grows within one repo's finite graph. */
export async function withRewriteLocks<T>(
  prKey: string,
  fn: (held: ReadonlySet<string>) => Promise<T>,
  prerequisites: readonly string[] = [],
): Promise<T> {
  // Every prerequisite an edge write points at is locked up front (PR #1137 review): an edge from a
  // queued PR is an incoming queue barrier on its prerequisite, which that PR's land-time check
  // (under its own `deps:` lock) must observe before — or after — the write, never mid-way.
  const held = new Set([prKey, ...prerequisites]);
  for (;;) {
    const ordered = [...held].sort();
    const run = (i: number): Promise<T> =>
      i < ordered.length ? withDependencyLock(ordered[i], () => run(i + 1)) : withGraphLock(prKey, () => fn(held));
    try {
      return await run(0);
    } catch (err) {
      if (!(err instanceof NeedDependencyLocks) || err.keys.every((k) => held.has(k))) throw err;
      for (const k of err.keys) held.add(k);
    }
  }
}

/** Serialize a PR's dependency-set mutations with the poller's dependency read + `deps-cleared`
 * publication. Shares the app's in-process keyed serializer under a disjoint `deps:` key space. */
export function withDependencyLock<T>(prKey: string, fn: () => Promise<T>): Promise<T> {
  return withMergePolicyLock(`deps:${prKey}`, fn);
}

// The repository-provisioning envelope builder now lives in its own module (app/repoEnvelope.ts);
// re-export it here so the long-standing `import { repoEnvelopeVars } from "./service.ts"` call
// sites (and its tests) keep resolving (issue #684).
export { repoEnvelopeVars };

/** The last durable push-checkpoint SHA for a PR (issue #324, ADR 0062 Slice 4/5), or `null` when it
 * has none yet. Threaded into `repoEnvelopeVars` so a replacement activation reconstructs the exact
 * pushed tree. Best-effort: any store read failure (a legacy DB predating migration 049, an in-flight
 * desync) degrades to `null` — the harness then clones the head branch tip, the pre-#324 behaviour —
 * rather than blocking a submit/merge on the world store. */
async function lastPushedSha(data: DataLayer, prKey: string): Promise<string | null> {
  try {
    return (await new WorldStore(data).lastCheckpoint(prKey))?.commitSha ?? null;
  } catch (err) {
    console.warn(`[world] ${prKey} last-checkpoint read: ${err}`);
    return null;
  }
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

// Per-`prKey` in-process serialization for `submitPr` (Copilot review of #819). `submitPr` reads the
// PR row, decides `alreadyRunning`, `createInstance`s, and reopens the row across several `await`s.
// Two `submitPr` calls for the SAME PR (a poll pass racing a delivery-connector redelivery, a
// record-wave enrollment, …) could otherwise interleave at the `createInstance` await: both read the
// pre-submit terminal row, both pass the idempotency gate (a terminal row is RESUBMITTABLE), and both
// create a convergence instance for one PR. Serializing the whole create→reopen critical section per
// `prKey` makes the second caller observe the row the first already claimed (`converging` + the new
// `process_key`, derived-active) and short-circuit at the `alreadyRunning` gate instead of minting a
// duplicate instance. The lock is deliberately IN-PROCESS, never a durable DB claim: every `submitPr`
// caller — the poller, record-wave, delivery-connector, converge-feature — runs in THIS one Node
// process (main.ts hosts the poller and the job workers on a single engine client) against one SQLite
// store, so an in-memory chain fully serializes them; and an in-memory lock evaporates on crash, so a
// half-done submit recovers through the existing terminal→resubmittable derive path. A durable non-null
// claim would instead strand a keyed `converging` row `alreadyRunning` FOREVER on a create-instance
// crash — exactly the #704/#497 phantom the keyless-row guard above exists to avoid. Distinct keys
// never block each other. This composes with the atomic reopen below (which fences the old-run
// straggler): the lock removes the duplicate-instance race, the atomic write removes the stale-owner
// race, and neither reintroduces the other.
const submitChains = new Map<string, Promise<unknown>>();
function withPrSubmitLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = submitChains.get(key) ?? Promise.resolve();
  // Chain after the previous holder SETTLES (fulfilled OR rejected — both handlers are `fn`), so one
  // failed/throwing submit never wedges the key for the PR's next submit.
  const run = prev.then(fn, fn);
  // The stored tail is error-swallowed so the chain survives a rejection; bound the map by dropping
  // the key once this tail settles and no later caller has replaced it as the chain's end.
  const tail = run.then(() => undefined, () => undefined);
  submitChains.set(key, tail);
  tail.then(() => {
    if (submitChains.get(key) === tail) submitChains.delete(key);
  });
  return run;
}

/** Serialise overlap passes per repository (issue #1134 review): candidate discovery + dependency
 * planning for one enrollment never interleaves with another enrollment in the same repo. */
/** PRs whose enrollment has run its overlap pass but not yet finished (per repo). A RESUBMITTED PR's
 * row is still terminal until its atomic reopen, which happens after the overlap pass — so a
 * concurrent sibling resubmission would otherwise filter it out and both reopen unserialised (#1134
 * review). Members count as in-flight candidates regardless of their row's status. */
const enrollingByRepo = new Map<string, Set<string>>();

/** Whether `prKey` is mid-(re)enrollment: its overlap edges are published but its row may still read
 * terminal until the atomic reopen. The poller must not waive an overlap edge onto such a leader. */
export function isEnrolling(prKey: string): boolean {
  const repo = parsePr(prKey)?.repo;
  return repo !== undefined && (enrollingByRepo.get(repo)?.has(prKey) ?? false);
}

export function withOverlapLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  return withMergePolicyLock(`overlap:${repo}`, fn);
}

/** Whether a tracked peer can still land and so must be considered by a new enrollment's overlap
 * pass (issue #1134). Non-terminal peers and mid-(re)enrollment peers are candidates; so is a
 * TERMINAL (e.g. cancelled/abandoned) peer that still has an outstanding landing-queue entry
 * (PR #1137 review): a cancel derives `abandoned` without withdrawing the queue entry, so the peer
 * may still land and the newcomer must record its edge (released later by the shared liveness rule
 * in {@link isOverlapEdgeMoot}). Only a merged peer, or a terminal one with no outstanding entry,
 * is skipped. */
export async function isOverlapCandidatePeer(
  data: DataLayer,
  peer: { pr_key: string; status: string; derived_status: string },
  enrolling: ReadonlySet<string> = new Set(),
  token = "",
): Promise<boolean> {
  if (enrolling.has(peer.pr_key)) return true;
  if (peer.status === "merged") return false;
  if (!TERMINAL_STATUSES.includes(peer.derived_status)) return true;
  return (await hasOutstandingQueueEntry(data, peer.pr_key, nativeArmProbeFor(peer.pr_key, token))) !== null;
}

/** Run the overlap pass for a PR being enrolled (issue #1134). Best-effort: any failure is logged
 * and enrollment proceeds. */
async function detectOverlapsOnSubmit(data: DataLayer, parsed: ParsedPr, createdAt: string, token: string) {
  try {
    const enrolling = enrollingByRepo.get(parsed.repo) ?? new Set<string>();
    const peers = (await prsTracking(data).all()).filter((p) => p.repo === parsed.repo && p.pr_key !== parsed.prKey);
    const eligible = await Promise.all(peers.map((p) => isOverlapCandidatePeer(data, p, enrolling, token)));
    const others = peers
      .filter((_, i) => eligible[i])
      .map((p) => ({ prKey: p.pr_key, repo: p.repo, number: p.number, status: p.status, createdAt: p.created_at }));
    if (others.length === 0) return;
    const lane = await laneSerialisedPairs(data, parsed.prKey);
    // Lane orderings join the cycle check (#1134 review): a lane is a real wait, so a path through it
    // (A -lane-> B, A -dep-> C) must not let the planner add C -> B and close A ⇝ C ⇝ B ⇝ A.
    // This PR's own AUTOMATIC overlap edges are re-derived now from current readiness (issue #1397),
    // so they must not steer the planner's cycle check (a stale B -> A would flip A back ahead of B).
    const ownOverlap = (d: PrDependency) =>
      d.source === "overlap" && (d.pr_key === parsed.prKey || d.depends_on_key === parsed.prKey);
    const allDeps = await deps(data).all();
    const existingDeps = new Set([
      ...allDeps.filter((d) => !ownOverlap(d)).map((d) => `${d.pr_key}->${d.depends_on_key}`),
      ...lane.edges.map((e) => `${e.pr_key}->${e.depends_on_key}`),
    ]);
    const found = await detectPrOverlaps(
      data,
      { prKey: parsed.prKey, repo: parsed.repo, number: parsed.number, status: "converging", createdAt },
      others,
      existingDeps,
      token,
      {
        ...defaultOverlapIo((prKey, depKey, rows) => addOverlapDependency(data, prKey, depKey, lane.edges, rows)),
        retirePairEdges: (a, b, rows) => retireOverlapPairEdges(data, a, b, rows),
        // Retirement eligibility uses the UNFILTERED stored automatic edges (#1279 review): the
        // cycle-check graph above drops this PR's own overlap edges, which are the ones to retire.
        storedAutomaticEdges: new Set(allDeps.filter((d) => d.source === "overlap").map((d) => `${d.pr_key}->${d.depends_on_key}`)),
      },
      lane.pairs,
    );
    if (found.length > 0) console.log(`[overlap] ${parsed.prKey}: ${found.length / 2} overlapping PR(s)`);
  } catch (err) {
    console.warn(`[overlap] ${parsed.prKey}: ${err}`);
  }
}

/** Pure: `prKey`'s lane peers whose pairing the lane actually ORDERS (PR #1137 review). Only such a
 * pair may skip an overlap edge: a member the effective landing order excludes (e.g. cancelled, yet
 * still externally queued) gets no lane barrier, so it must keep its overlap dependency. A member
 * mid-(re)enrollment (`rejoining`) counts as ordered — it rejoins the order as it enrolls, so its
 * pairing stays consistent. */
export function laneOrderedPeerKeys(
  decision: { laneTaskIds: readonly string[]; laneOrderPrKeys: readonly string[] },
  siblings: readonly { task_id: string; pr_key?: string | null }[],
  prKey: string,
  rejoining: (prKey: string) => boolean = () => false,
): string[] {
  const lane = new Set(decision.laneTaskIds);
  const ordered = (k: string) => decision.laneOrderPrKeys.includes(k) || rejoining(k);
  if (!ordered(prKey)) return [];
  const out: string[] = [];
  for (const t of siblings) {
    if (lane.has(t.task_id) && t.pr_key && t.pr_key !== prKey && ordered(t.pr_key)) out.push(t.pr_key);
  }
  return out;
}

/** Pairs already ordered by a merge-exclusion lane (app/mergeTrain.ts) — the lane is the canonical
 * landing order, so overlap planning must not add a (possibly contradicting) edge between them
 * (issue #1134 review: A at `waiting_deps` on B while B is at `waiting_lane` behind A). */
async function laneSerialisedPairs(
  data: DataLayer,
  selfKey: string,
): Promise<{ pairs: (a: string, b: string) => boolean; edges: { pr_key: string; depends_on_key: string }[] }> {
  // One lane decision per PR: its lane peers (for the no-overlap-edge predicate) AND the lane's
  // canonical landing order (app/mergeTrain.ts `laneLandingOrder`) for the DIRECTED cycle-check edges.
  const edgeSet = new Map<string, { pr_key: string; depends_on_key: string }>();
  const rejoining = (k: string) => k === selfKey || isEnrolling(k);
  const peersOf = async (prKey: string): Promise<Set<string>> => {
    const out = new Set<string>();
    // PROSPECTIVE order (issue #1246): edges and pair suppression both derive from the order that
    // holds once rejoining members reopen, so they can never disagree.
    const decision = await mergeLaneDecisionForPr(data, prKey, rejoining);
    if (!decision || decision.laneTaskIds.length <= 1) return out;
    for (const e of laneOrderEdges(decision.laneOrderPrKeys)) edgeSet.set(`${e.pr_key}->${e.depends_on_key}`, e);
    const task = (await planTasks(data).find({ pr_key: prKey }))[0];
    if (!task) return out;
    const siblings = await planTasks(data).find({ plan_key: task.plan_key });
    for (const k of laneOrderedPeerKeys(decision, siblings, prKey, rejoining)) out.add(k);
    return out;
  };
  const mine = await peersOf(selfKey);
  const cache = new Map<string, Set<string>>([[selfKey, mine]]);
  // Precomputed here (async) so the planner's predicate stays synchronous: the other side's lane is
  // checked too, in case only the peer's task is linked to its PR yet.
  // Only LIVE PRs (#1134 review): a merged/abandoned PR waits on nothing and gates nothing, so its lane
  // is irrelevant — and recomputing it for the repo's whole history made enrollment O(history).
  const repo = parsePr(selfKey)?.repo;
  const live = (await prsTracking(data).all()).filter(
    (p) => p.pr_key !== selfKey && p.repo === repo && (isEnrolling(p.pr_key) || (!TERMINAL_STATUSES.includes(p.derived_status) && p.status !== "merged")),
  );
  for (const p of live) cache.set(p.pr_key, await peersOf(p.pr_key));
  // Lane waits are DIRECTED by the canonical landing order (#1137 review): modelling both directions
  // invented a synthetic reverse edge that made reconciliation reverse acyclic automatic edges.
  const edges = [...edgeSet.values()];
  return {
    pairs: (a, b) => {
      const other = a === selfKey ? b : a;
      return mine.has(other) || (cache.get(other)?.has(selfKey) ?? false);
    },
    edges,
  };
}

/** Register a PR row (if new) and start the convergence process. Idempotent on prKey. Optional
 * `dependsOn` (explicit refs) is unioned with any `Depends-on:` line parsed from the PR body and
 * recorded as the PR's merge-stage dependency set. Concurrent calls for the SAME PR are serialized
 * (see {@link withPrSubmitLock}) so a poll pass racing a worker redelivery can't mint two convergence
 * instances for one PR; the loser observes the winner's claim and returns `alreadyRunning`. */
/** Deadline for `submitPr`'s best-effort metadata reads: enrichment is optional, so a stalled GitHub
 *  read must abort rather than block the caller (e.g. the poller's auto-adopt, issue #1223). */
const SUBMIT_META_TIMEOUT_MS = 30_000;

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
) {
  // Per-repo admission mutex (PR #1331): held across the check-and-insert/reopen so the lock
  // reconciler can never grant between this admission being decided and being recorded.
  return withPrSubmitLock(parsed.prKey, () => withRepoLock(parsed.repo, async () => {
    try {
      const result = await submitPrCritical(data, engine, parsed, dependsOn, maxRoundsArg, convergeOnly, rootRequestKey, humanApproval, autoResolveEscalations, autoMerge, handoffFrom, headShaOverride, customInstructions, agentSla, releaseHold);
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
      : inheritExplicitAutoResolveEscalations(resolveAutoResolveEscalations(autoResolveEscalationsArg), priorAutoResolve);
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
    const meta = await fetchPrMeta(parsed.repo, parsed.number, token, SUBMIT_META_TIMEOUT_MS);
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
  await registerDependencies(data, parsed.prKey, [...depKeys], token);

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
  await withOverlapLock(parsed.repo, async () => {
    // Marked BEFORE the pass publishes any edge (and cleared only when this submit settles, after the
    // atomic reopen), so neither a sibling's candidate discovery nor the poller's overlap waiver can
    // treat this PR as dead while its row still reads terminal (see `enrollingByRepo`).
    const set = enrollingByRepo.get(parsed.repo) ?? new Set<string>();
    set.add(parsed.prKey);
    enrollingByRepo.set(parsed.repo, set);
    await detectOverlapsOnSubmit(data, parsed, existing?.created_at ?? ts, token);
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
  const conflict = await conflictStrategyVars(parsed.repo, baseRef);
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
  const { processInstanceKey } = await engine.createInstance({ processDefinitionId: PROCESS_ID, variables: seeded });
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
  // Snapshot BEFORE the reopen write — the row object may be a live reference the update mutates.
  const prior = existing
    ? {
        status: existing.status,
        current_round: existing.current_round,
        process_key: existing.process_key,
        // The reopen marker is run-scoped and cleared with ownership in the reset (PR #1673 review), so a
        // rollback must restore it alongside `process_key` or the app-owned close evidence is lost.
        fresh_head_run_head: existing.fresh_head_run_head ?? null,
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
  const rollbackInstance = async () => {
    if (processInstanceKey == null) return;
    try {
      await engine.cancelInstance({ processInstanceKey: String(processInstanceKey) });
    } catch (cancelErr) {
      // Best-effort: a failed rollback-cancel leaves the instance for the abandon/reconcile poller
      // to reap, but must not mask the original error that the caller needs to see and retry on.
      console.warn(`[submit] ${parsed.prKey} rollback-cancel of ${processInstanceKey} failed: ${cancelErr}`);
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
            // Reopen ownership is run-scoped (PR #1673 review): a replaced run's close+reopen marker must
            // never authorise the fresh run to reopen a PR a person closes later. Other nudge markers
            // (head/toggle) carry over unchanged. A rollback restores `prior` wholesale, marker included.
            ...(parseReopenPending(existing.fresh_head_run_head) !== null ? { fresh_head_run_head: null } : {}),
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
            await table.update(parsed.prKey, reopenRow);
            if (priorKey) await rebindRepoLocksIn(q, priorKey, parsed.prKey, processKey ?? null);
          });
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
          await table.update(parsed.prKey, { process_key: processKey });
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
            await table.update(parsed.prKey, { ...prior, updated_at: now() });
          } catch (restoreErr) {
            console.warn(`[submit] ${parsed.prKey} rollback-restore failed: ${restoreErr}`);
          }
          // The restored row carries the OLD process key again, so the lock must follow it back —
          // left PR-keyed on a terminal row, the next poll would release the old owner's lock.
          if (rebound && prior?.process_key) {
            try {
              await rebindRepoLocks(data, parsed.prKey, String(prior.process_key), String(prior.process_key));
            } catch (rebindErr) {
              console.warn(`[submit] ${parsed.prKey} rollback-rebind failed: ${rebindErr}`);
            }
          }
        }
        await rollbackInstance();
        throw err;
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
export async function startMerge(
  data: DataLayer,
  engine: EngineClient,
  pr: { repo: string; number: number; url: string; prKey: string; round: number },
) {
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
  const abandonToken = existing?.abandon_token ?? mintAbandonToken();
  if (!existing?.abandon_token) {
    await prs(data).update(pr.prKey, { abandon_token: abandonToken, updated_at: now() });
  }
  // Lineage (issue #245): the origin identity was persisted on the PR row at submit; carry it onto
  // the merge instance too so the merge stage stays stitched to the originating request. A
  // self-rooted PR carries its own `pr_key`; `?? null` only tolerates a legacy row predating the
  // column.
  const rootRequestKey = existing?.root_request_key ?? null;
  // Operator steering (issue #956 review): re-seed the merge-loop instance with the run's durable
  // custom instructions. The convergence instance's own copy dies with it at the merge handoff, and
  // the merge stage's `pr.reconverge` re-entry is one of the paths that must not drop the steering —
  // carrying it here keeps the merge-stage agents (and any reconverge fallback) steered.
  const customInstructions =
    typeof existing?.custom_instructions_text === "string" && existing.custom_instructions_text.trim() !== ""
      ? existing.custom_instructions_text.trim()
      : null;
  const abUrl = abandonUrl(abandonToken);
  // Per-run agent SLA (issue #1160): re-seed the budget the PR was submitted with (the merge-loop's
  // fix-ci / rebase boundaries are armed off it); a PR predating #1160 falls back to the default.
  const agentSla = (await getRunAgentSla(data, pr.prKey)) ?? { timeout: AGENT_SLA_TIMEOUT, source: "default" };
  // Resolve the PR head branch so the merge agents (fix-ci, rebase) get an isolated clone checked
  // out on it (same host-git provisioning path as review-round). Best-effort: an unresolved head
  // means the envelope is omitted and the agent falls back to the worker's launch dir.
  const token = process.env.GITHUB_TOKEN ?? "";
  let headRef: string | null = null;
  let baseRef: string | null = null;
  // Issue #1441: a fork PR's fix-ci/rebase agents clone (and push to) the fork's head branch.
  let cloneRepo: string | null = null;
  try {
    const head = await fetchPrHead(pr.repo, pr.number, token);
    headRef = head?.headRef ?? null;
    baseRef = head?.baseRef ?? null;
    const cls = classifyPrHead(pr.repo, head);
    // Fail closed (#1441 review): a fork the loop can no longer push to (maintainer edits revoked,
    // fork deleted, head named like base) must never fall back to a same-named BASE-repo branch.
    const refusal = forkRefusal(pr.repo, pr.number, cls, "merged");
    if (refusal !== null) throw new ForkUnservableError(refusal);
    cloneRepo = workspaceRepoFor(pr.repo, cls);
  } catch (err) {
    if (err instanceof ForkUnservableError) throw err;
    console.warn(`[startMerge] ${pr.prKey} head branch fetch: ${err}`);
  }
  if (!headRef) {
    console.warn(`[startMerge] ${pr.prKey} head branch unresolved — merge-agent workspace won't be provisioned`);
  }
  // World-restore (issue #324): the merge stage runs on the same durable working tree; carry the
  // last push-checkpoint so a replacement fix-ci/rebase activation reconstructs the exact SHA. GATED
  // (issue #325, Slice 5/5) on the fleet advertising `durable-resume` — otherwise null, so the merge
  // agents redrive from scratch (graceful degradation).
  const worldSha = await worldRestoreSha(data, pr.prKey);
  const conflict = await conflictStrategyVars(pr.repo, baseRef);
  const { processInstanceKey } = await engine.createInstance({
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
    },
  });
  if (processInstanceKey != null) {
    // A repo lock keyed by the convergence loop's process key would become unresolvable once the key
    // is re-pointed at the merge loop: rebind it to the stable PR identity first (#1319).
    // A failed handoff must not leave an untracked merge instance running (PR #1331 review): the
    // caller marks the PR `converged`, so reconciliation would release its lock under it. Cancel it.
    try {
      // The rebind and the owner update commit in ONE transaction under the repo mutex (PR #1331
      // review): reconciliation (which decides each repo under the same mutex) can never observe the
      // successor-bound hold with the old, terminated owner still on the PR row.
      await withRepoLock(pr.repo, () =>
        serialTx(data.open(), async (q) => {
      const prior = (await prs(data).get(pr.prKey))?.process_key;
      if (prior) await rebindRepoLocksIn(q, String(prior), pr.prKey, String(processInstanceKey));
      await prs(data).update(pr.prKey, {
        process_key: String(processInstanceKey),
        // Merge-policy projection (issue #947): a merge loop only starts for a requested, approved
        // merge (`pr.finalize`'s gate), so the merge-stage policy is known here — stamp it and the
        // merge stage of `/status` never pays an engine read either. A DURABLE operator hold (issue #1140:
        // `merge_requested = 0` carried across an internal reconverge handoff) survives this restart —
        // only an explicit operator `autoMerge=true` resubmit releases it.
        merge_requested: existing?.merge_requested === 0 ? 0 : 1,
        merge_human_approval: 0,
        updated_at: now(),
      });
        }),
        "merge-handoff",
      );
    } catch (err) {
      try {
        await engine.cancelInstance({ processInstanceKey: String(processInstanceKey) });
      } catch (cancelErr) {
        console.warn(`[merge] ${pr.prKey} rollback-cancel of ${processInstanceKey} failed: ${cancelErr}`);
      }
      throw err;
    }
  }
  return { prKey: pr.prKey, mergeProcessKey: processInstanceKey };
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
function statusIncidentFor(row: {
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
 *  chore). Children (call activities, implement cells) are covered by the revival pass's parent/root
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
  return [...new Set([...prs, ...units].map((r) => r.k))];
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
async function hydrateLegacyMergePolicy(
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
async function readLegacyMaxRounds(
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
async function readMergePolicyVars(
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

/** One review-ready poll pass (SPEC §10): for every PR waiting on a review, fetch its GitHub
 * reviews (via the host `gh` CLI or a token — see `app/github.ts`) and, on a fresh one,
 * correlate the canonical `readiness-ready` message to resume the loop.
 *
 * This is the review-ready wait re-expressed on the ONE `ReadinessProbe` wait-gate contract
 * (ADR 0001 §2, issue #259): the convergence-loop parks on the canonical `readiness-ready` gate
 * (event-based gateway racing the signal against the bounded `reviewWaitTimeout` timer), and this
 * canonical self-scheduling poller publishes that signal out-of-band when a fresh review lands —
 * the "out-of-band poller-correlated shape" #258 pinned decision 3 reserved for exactly this
 * migration. There is no bespoke `review-ready` message any more: one mechanism, no drift. The
 * fresh-review detection + Copilot nudge below stay here because review freshness is inherently
 * STATEFUL (keyed off `last_review_id`/`waiting_since`), which the stateless probe matchers cannot
 * subsume — the poller owns the forward-progress guarantee, the gate owns the bounded wait. */
// The poller's PR current-head reader — the SAME branch-ref-preferring reader the converge-gate and
// progress-check bind (#786/#799), so the poller's stale-review detection sees the exact head those
// steps do. Fails OPEN to `null` (unreadable head → not stale, per `isReviewStale`).
/** The ONE review-freshness predicate (issue #920): a review is fresh iff it is submitted and not yet
 * consumed (`id > last_review_id`). Ordinary waits are NOT time-bounded by `waiting_since` — head-currency
 * is judged separately by `isReviewStale`. The one exception is an owned ASSESSMENT wait, which passes
 * `notBefore` (its park time) so only a verdict submitted at/after the park counts. Exported for tests and for any reconcile reuse (#791). */
export function isFreshReview(
  rv: { id: number; submitted_at?: string | null },
  lastReviewId: number,
  notBefore: string | null = null,
): boolean {
  if (!(rv.id > lastReviewId && !!rv.submitted_at)) return false;
  // An owned ASSESSMENT wait (#1176) is parked WITHOUT advancing `last_review_id`, so the verdict the
  // gate already evaluated is still `id > last_review_id`; there the park time bounds freshness so
  // only a NEW verdict (submitted after the park) releases the wait. Ordinary waits pass `null`.
  if (notBefore === null) return true;
  // Compare instants, not strings: `waiting_since` carries milliseconds (`…:11.500Z`) while GitHub's
  // `submitted_at` has none (`…:11Z`), and `"Z" > "."` lexically. Unparseable → fail closed (not fresh).
  const submitted = Date.parse(rv.submitted_at);
  const cutoff = Date.parse(notBefore);
  if (Number.isNaN(submitted) || Number.isNaN(cutoff)) return false;
  return submitted >= cutoff;
}

const readCurrentHead = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

/** The newest review satisfying {@link isFreshReview} — the ONE selector the poller and the
 * review-wait timeout reconcile (#791) share, so both agree on what "a fresh review" is. */
export function selectFreshReview<R extends { id: number; submitted_at?: string | null }>(
  reviews: readonly R[],
  lastReviewId: number,
  notBefore: string | null = null,
): R | undefined {
  return reviews
    .filter((rv) => isFreshReview(rv, lastReviewId, notBefore))
    .sort((a, b) => a.id - b.id)
    .pop();
}

/** GitHub reads {@link reconcileReviewTimeout} needs — injectable so tests never touch the network. */
export interface ReviewTimeoutReads {
  fetchReviews(repo: string, number: number): Promise<readonly { id: number; state?: string; submitted_at?: string | null; commit_id?: string | null }[] | null>;
  readHead(repo: string, number: number): Promise<string | null>;
  /** Is a Copilot review demonstrably in flight (pending reviewer, or started but not submitted)?
   * `false` only when BOTH reads positively show no request; `null` when unknown. */
  reviewPending(repo: string, number: number): Promise<boolean | null>;
  /** Issue #1470: (re-)request the Copilot review. Called only when `reviewPending` is a definite
   * `false` — the loop is waiting on a review that was never (successfully) requested. */
  requestReview?(repo: string, number: number, timeoutMs: number): Promise<"requested" | "unavailable" | null>;
}

export interface ReviewTimeoutVerdict {
  /** A fresh, head-current review is on the PR (now consumed) — re-enter the review round. */
  reviewFound: boolean;
  /** No fresh review, but Copilot is still reviewing — extend the wait rather than escalate. */
  reviewPending: boolean;
  detail: string;
}

/** Default reads for {@link reconcileReviewTimeout}, bound to the same transports the poller uses. */
export function defaultReviewTimeoutReads(token: string): ReviewTimeoutReads {
  return {
    fetchReviews: (repo, number) => fetchPrReviews(repo, number, token),
    readHead: (repo, number) => readCurrentHead(repo, number, token),
    reviewPending: async (repo, number) => {
      const [pending, inFlight] = await Promise.all([
        hasPendingCopilotReviewer(repo, number, token, { timeoutMs: REVIEW_TIMEOUT_RECONCILE_DEADLINE_MS }).catch(() => null),
        isCopilotReviewInFlight(repo, number, token, { timeoutMs: REVIEW_TIMEOUT_RECONCILE_DEADLINE_MS }).catch(() => null),
      ]);
      if (pending === true || inFlight === true) return true;
      return pending === false && inFlight === false ? false : null;
    },
    // `timeoutMs` is the REMAINING shared reconcile budget (issue #1470 review), never a fresh one.
    requestReview: (repo, number, timeoutMs) => requestCopilotReview(repo, number, token, { timeoutMs }),
  };
}

/** Issue #791: reconcile GitHub review state BEFORE the review-wait timeout escalates to a human.
 *
 * The timer arm of the `gw-review-wait` race can win by seconds against a review that already landed
 * but that the poller has not yet correlated. This synchronous read applies the poller's exact
 * freshness ({@link selectFreshReview}) and head-currency ({@link isReviewStale}) rules; when a
 * consumable review is present it is consumed exactly as `pollReviews` would (bump `last_review_id`,
 * flip to `converging`) and the loop re-enters the review round. A row the poller already flipped to
 * `converging` means the poller consumed a review whose message lost the race — also found. Any read
 * failure fails toward escalation (the timeout stays the liveness backstop). */
/** Upper bound on the whole reconcile read budget (#791 review): a hung GitHub read must never park the
 * timer arm — on expiry the reconcile fails toward escalation, keeping the timeout a liveness backstop. */
export const REVIEW_TIMEOUT_RECONCILE_DEADLINE_MS = 30_000;

/** The ONE review-consumption transition (#791 review), shared by `pollReviews` and the review-timeout
 * reconcile: an atomic compare-and-set that only advances `last_review_id` and flips to `converging` while
 * the row is STILL the wait the caller sampled (`waiting_review`, same cursor, same owning run). A racing
 * actor that consumed a newer review first makes this lose, so the cursor can never regress and a review is
 * never consumed twice. Returns whether this caller won (and so may publish readiness). */
export async function consumeReview(
  data: DataLayer,
  prKey: string,
  sampled: { lastReviewId: number; processKey: string | number | null | undefined },
  reviewId: number,
): Promise<boolean> {
  const owner = sampled.processKey == null ? null : String(sampled.processKey);
  const r = await data.open().exec(
    "UPDATE pull_requests SET last_review_id = ?, status = 'converging', updated_at = ? WHERE pr_key = ? AND status = 'waiting_review' AND COALESCE(last_review_id, 0) = ? AND ((? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ?)",
    [reviewId, now(), prKey, sampled.lastReviewId, owner, owner],
  );
  return r.changed > 0;
}

export async function reconcileReviewTimeout(
  data: DataLayer,
  prKey: string,
  reads: ReviewTimeoutReads,
  opts: { processInstanceKey?: string | number | null; deadlineMs?: number; canExtend?: boolean; nowMs?: () => number } = {},
): Promise<ReviewTimeoutVerdict> {
  const none = (detail: string, reviewPending = false): ReviewTimeoutVerdict => ({ reviewFound: false, reviewPending, detail });
  const jobOwner = opts.processInstanceKey ?? null;
  // Fence against a replaced run (#791 review): a straggler job from a cancelled/replaced loop must never
  // consume a review that belongs to the row's current owner. Fail open when either key is absent.
  const superseded = (owner: unknown): boolean => owner != null && jobOwner !== null && String(owner) !== String(jobOwner);
  const pr = await prs(data).get(prKey);
  if (!pr) return none("no PR row");
  if (superseded(pr.process_key)) return none("superseded: row owned by another run");
  if (pr.status === "converging") return { reviewFound: true, reviewPending: false, detail: "review already consumed by the poller" };
  if (pr.status !== "waiting_review") return none(`PR row is ${pr.status}`);
  const { repo, number } = pr;
  // Snapshot the sampled wait identity now: the CAS below must compare against what THIS pass read.
  const sampled = { lastReviewId: pr.last_review_id ?? 0, processKey: pr.process_key };
  const deadlineMs = opts.deadlineMs ?? REVIEW_TIMEOUT_RECONCILE_DEADLINE_MS;
  const clock = opts.nowMs ?? Date.now;
  const startedAt = clock();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => resolve("deadline"), deadlineMs);
  });
  const bounded = async <T>(p: Promise<T>): Promise<T> => {
    const r = await Promise.race([p, deadline]);
    if (r === "deadline") throw new Error(`reconcile reads exceeded ${deadlineMs}ms`);
    return r;
  };
  // Re-read the row AFTER the async reads: the poller may have consumed the review meanwhile (its
  // message then has no subscriber because the timer already won), so a concurrent consumption is found.
  const recheck = async (): Promise<ReviewTimeoutVerdict | "held"> => {
    const cur = await prs(data).get(prKey);
    if (!cur) return none("no PR row");
    if (superseded(cur.process_key)) return none("superseded: row owned by another run");
    if (cur.status === "converging") return { reviewFound: true, reviewPending: false, detail: "review consumed by the poller during reconcile" };
    if (cur.status !== "waiting_review") return none(`PR row is ${cur.status}`);
    return "held";
  };
  try {
    const reviews = await bounded(reads.fetchReviews(repo, number));
    if (reviews === null) return none("reviews unreadable");
    const assessment = ownedAssessmentWait(readCloserLook(data, prKey), pr.process_key);
    const notBefore = assessment !== null ? (pr.waiting_since ?? null) : null;
    if (selectFreshReview(reviews, sampled.lastReviewId, notBefore)) {
      // No local catch (#791 review): a deadline rejection must reach the outer catch and escalate, never
      // degrade to a null head (which `isReviewStale` treats as current and would consume the review).
      const head = await bounded(reads.readHead(repo, number));
      // An unreadable head fails CLOSED here (#791 review): `isReviewStale` treats a null/blank head as
      // current, which would consume a possibly-stale review. Throw so the outer catch escalates.
      if (typeof head !== "string" || head.trim() === "") throw new Error("PR head unreadable");
      // Select the newest fresh review ON THE CURRENT HEAD, independent of the API's list order and of
      // whether a newer stale review exists (#791 review): filter by head first, then pick the max id.
      const fresh = selectFreshReview(
        reviews.filter((rv) => !isReviewStale(rv.commit_id, head)),
        sampled.lastReviewId,
        notBefore,
      );
      if (fresh) {
        const held = await recheck();
        if (held !== "held") return held;
        if (!(await consumeReview(data, prKey, sampled, fresh.id))) {
          const after = await recheck();
          return after === "held" ? none("review consumption lost a concurrent race") : after;
        }
        return { reviewFound: true, reviewPending: false, detail: `review ${fresh.id} (${fresh.state ?? "?"})` };
      }
    }
    const pending = await bounded(reads.reviewPending(repo, number)).catch(() => null);
    // Issue #1470: no review is pending AND none is running — the loop is waiting on a request that
    // never registered (e.g. a timed-out request during a GitHub API outage). Re-request it and wait
    // again instead of escalating; the bounded extension budget keeps this from looping forever.
    let rerequested: "requested" | "unavailable" | null = null;
    // No re-request when the wait cannot be re-armed (issue #1470 review): the worker would escalate
    // anyway, so a request would only be an orphaned side effect racing the human escalation.
    if (pending === false && reads.requestReview && opts.canExtend !== false) {
      // Re-check ownership/status IMMEDIATELY before the side effect (issue #1470 review): a review the
      // poller consumed, or a wait superseded, during the reads above must not trigger another request.
      const beforeRequest = await recheck();
      if (beforeRequest !== "held") return beforeRequest;
      // Bound the transport by the REMAINING shared budget (issue #1470 review), so a request started
      // near the deadline is cancelled with it instead of completing after the reconcile escalated.
      const remainingMs = deadlineMs - (clock() - startedAt);
      if (remainingMs > 0) rerequested = await bounded(reads.requestReview(repo, number, remainingMs)).catch(() => null);
    }
    const held = await recheck();
    if (held !== "held") return held;
    if (rerequested === "requested") return none("no review request on record — re-requested the Copilot review", true);
    return none(pending === true ? "Copilot review in flight" : "no fresh review", pending === true);
  } catch (err) {
    const held = await recheck().catch(() => "held" as const);
    if (held !== "held") return held;
    return none(`reconcile read failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Bounded concurrency of the review-wait pass (issue #1390): the GitHub reads of independent PRs
 * overlap, so one pass over many waiting PRs stays well inside the review-wait timeout. */
export const REVIEW_POLL_CONCURRENCY = 4;

/** Order waiting PRs oldest-park first (issue #1390): the PR nearest its review-wait timeout is
 * visited first, so a long pass can never starve the one about to escalate. Rows with no
 * `waiting_since` sort last. Exported for tests. */
export function orderReviewWaits<T extends { waiting_since?: string | null }>(rows: readonly T[]): T[] {
  const at = (r: T): number => {
    const t = r.waiting_since ? Date.parse(r.waiting_since) : Number.NaN;
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
  };
  return [...rows].sort((a, b) => at(a) - at(b));
}

/** In-flight guard: `pollReviews` runs both inside the full `pollOnce` pass and on its own faster
 * review cadence (`main.ts`, issue #1390). Two overlapping passes could double-publish
 * `readiness-ready`, so a pass that starts while another is running is skipped. */
let reviewPassInFlight = false;

/** PRs with a review-wait attempt still running (possibly past its deadline). */
const reviewWaitsInFlight = new Set<string>();

/** True once the review-wait attempt running in this async scope was cancelled by its deadline: the
 * attempt must then make no write (row update, message publish, review nudge) from its reads. */
function attemptCancelled(): boolean {
  return githubCancelSignal()?.aborted === true;
}

/** Upper bound on one PR's review-wait attempt inside a pass (issue #1390). */
export const REVIEW_PR_DEADLINE_MS = 120_000;

/** The review-wait pass. Visits every `waiting_review` PR oldest-park first with bounded concurrency,
 * and logs the pass duration and PR count so poll latency is visible (issue #1390: a ~10-minute
 * sequential pass first visited a parked PR 15–20 minutes after it parked, so a head-current review
 * that landed after its slot was never consumed before the PT30M timer escalated). */
export async function pollReviews(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  opts: { concurrency?: number; log?: (line: string) => void; perPrDeadlineMs?: number } = {},
): Promise<void> {
  if (reviewPassInFlight) return;
  reviewPassInFlight = true;
  const started = Date.now();
  try {
    const waiting = orderReviewWaits(await prs(data).find({ status: "waiting_review" }));
    let idle = false;
    let next = 0;
    const n = Math.max(1, opts.concurrency ?? REVIEW_POLL_CONCURRENCY);
    const worker = async (): Promise<void> => {
      while (!idle && next < waiting.length) {
        // GLOBAL in-flight cap: attempts that outlived their deadline still hold GitHub reads, so a
        // recycled slot must not start a new one while the cap is reached — outstanding reads never
        // exceed `n` across passes (issue #1390 review). The remaining PRs wait for the next pass.
        if (reviewWaitsInFlight.size >= n) break;
        const pr = waiting[next++];
        // A PR whose earlier attempt outlived its deadline is still running: skip it (fences its
        // late result against a second concurrent attempt on the same PR).
        if (reviewWaitsInFlight.has(pr.pr_key)) continue;
        reviewWaitsInFlight.add(pr.pr_key);
        // Every GitHub read the attempt starts runs under this controller, so the deadline CANCELS the
        // hung HTTP request / `gh` process (not just stops awaiting it): the attempt then settles and
        // releases its slot, so hung reads can never saturate the global cap until restart.
        const cancel = new AbortController();
        const attempt = withGithubCancel(cancel.signal, () => pollReviewWait(data, engine, pr, token)).finally(() =>
          reviewWaitsInFlight.delete(pr.pr_key),
        );
        // Per-PR deadline: a hung GitHub read can never pin the pass guard (issue #1390).
        const r = await withDeadline(attempt, opts.perPrDeadlineMs ?? REVIEW_PR_DEADLINE_MS).catch(() => "ok" as const);
        if (r === null) {
          cancel.abort(new Error(`review-wait deadline elapsed for ${pr.pr_key}`));
          // Give the cancelled reads a moment to unwind so this pass can reuse the slot.
          await withDeadline(attempt, 1_000).catch(() => null);
        }
        // No usable transport (no gh, no token): stop launching further reads this pass.
        if (r === "no-transport") idle = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(n, Math.max(1, waiting.length)) }, worker));
    if (waiting.length > 0) (opts.log ?? console.log)(`[poller] review pass: ${waiting.length} waiting PR(s) in ${Date.now() - started}ms`);
  } finally {
    reviewPassInFlight = false;
  }
}

/** One waiting PR of the review pass. Returns `"no-transport"` when GitHub is unusable (the pass
 * idles), else `"ok"`. Never throws. */
async function pollReviewWait(data: DataLayer, engine: EngineClient, pr: PullRequest, token: string): Promise<"ok" | "no-transport"> {
  const { repo, number, pr_key: prKey } = pr;
  const lastId = pr.last_review_id ?? 0;
  try {
    // #927: a PR that already landed/closed must never resume or re-solicit a review — whatever
    // the review freshness (no review, stale review, OR a head-current one landing after the
    // merge). Check terminal state FIRST — before even fetching reviews, so a failing
    // reviews endpoint (e.g. 502) can't strand a merged PR in `waiting_review` with a live timer — so no branch below can route a merged PR back into a
    // review round. `null` → handled-but-not-finalized (cancel failed): skip this pass, stay pollable.
    const retired = await retireTerminalReviewWait(data, engine, pr, token);
    if (retired !== false) return "ok";
    // ASSESSMENT-AWARE WAIT (issue #1176): a PR parked on an already-escalated "Needs a closer look"
    // is released STRAIGHT back to the converge-gate by an accept comment or a new head (a new
    // verdict is the fresh-review path below). No review nudge: the PR waits on a human, not Copilot.
    // OWNER-CHECKED (issue #1176): only a row parked by THIS row's current run is its assessment
    // wait. A stale 'awaiting' row (cancelled / replaced run) is retired here and the PR is treated
    // as an ordinary review wait — never released without a fresh review.
    const closer = readCloserLook(data, prKey);
    const assessment = ownedAssessmentWait(closer, pr.process_key);
    if (assessment === null && closer?.phase === "awaiting") retireAssessmentWait(data, prKey, pr.process_key == null ? null : String(pr.process_key));
    if (assessment !== null) {
      // Live host-verified steward/assessor grants (issue #1525): a steward acceptance posted before
      // the gate re-parked releases on this poller wakeup instead of waiting for the timer recheck.
      // Poller-only: this wakes the gate, which re-verifies the acceptance itself; it attributes nothing.
      const trigger = await assessmentTrigger(repo, number, token, assessment.head, { readGrants: () => loadStewardGrants(data, prKey) });
      // Fence the release to the wait we sampled: re-read after the async GitHub reads, and also
      // require the PR row to still be parked (a gate re-entry flips it to converging / re-parks it).
      if (attemptCancelled()) return "ok";
      if (trigger !== null && !(await assessmentWaitHeld(data, prKey, assessment, pr.waiting_since))) {
        console.log(`[poller] assessment ${trigger} for ${prKey} superseded by a gate re-entry -> not released`);
        return "ok";
      }
      if (trigger !== null) {
        const demoted = afterAssessmentRelease(assessment, trigger);
        if (demoted !== null) writeCloserLook(data, prKey, demoted);
        await prs(data).update(prKey, { status: "converging", updated_at: now() });
        await engine.publishMessage({ name: READINESS_READY_MESSAGE, correlationKey: prKey, variables: { ready: true, detail: trigger } });
        console.log(`[poller] assessment ${trigger} -> ${prKey}`);
        return "ok";
      }
    }
    const reviews = await fetchPrReviews(repo, number, token);
    if (reviews === null) return "no-transport"; // no usable transport (no gh, no token) → idle
    // Freshness is `id > last_review_id` ONLY (issue #920): the ONE selector shared with the
    // review-wait timeout reconcile (#791).
    const fresh = selectFreshReview(reviews, lastId, assessment !== null ? (pr.waiting_since ?? null) : null);
    if (attemptCancelled()) return "ok";
    if (!fresh) {
      if (assessment !== null) return "ok"; // awaiting a human assessment — don't nudge Copilot
      // No fresh review yet. Copilot won't re-review a round with no new commit and dismisses
      // re-requests, so actively (re-)solicit the next review — throttled to one attempt per
      // REVIEW_NUDGE_MS window. The process's timer arm is the backstop if this never lands.
      await maybeRerequestReview(data, pr, token);
      return "ok";
    }
    // #799 (FM2): only resume the loop on a review of the CURRENT head. If the PR HEAD has
    // advanced past the commit the newest review was submitted against, that review is STALE — its
    // advisories describe code the head has moved past (e.g. an advisory the agent already fixed in
    // a later commit). Publishing `readiness-ready` on it would resume the loop on obsolete
    // findings and, at the converge-gate, re-escalate a human on an already-fixed advisory (PR
    // #789). Treat a stale review like "no fresh review": (re-)solicit a fresh review of the
    // current head and wait — without bumping `last_review_id`, so the next HEAD-current review is
    // still detected. The head read fails OPEN (null → not stale), so a transport hiccup never
    // strands a genuine review; the review-wait timer remains the backstop.
    //
    // Read the head via the SHARED branch-ref-preferring reader (`makeDefaultReadHead`, #786) — the
    // exact reader the converge-gate uses — NOT `fetchPrHead(...).headSha` directly: the PR object's
    // `head.sha` is an asynchronously-denormalized projection that can still equal `fresh.commit_id`
    // right after a push, which would make the poller advance `last_review_id` on a stale review the
    // gate would then classify stale, wedging the loop. Using the atomic branch ref makes the poller
    // detect the same stale-head case the gate does.
    // Read the head with the SAME per-call token the review fetch above uses (#799) — NOT the
    // env-token default `makeDefaultReadHead` would otherwise fall back to. A caller that supplies
    // a `token` without also setting GITHUB_TOKEN would otherwise get a `null` head here, which
    // `isReviewStale` treats as not-stale (fails OPEN) and would advance `last_review_id` /
    // publish readiness on a genuinely stale review. Passing `token` keeps both reads on one
    // credential so the stale guard sees the real head.
    const headSha = await readCurrentHead(repo, number, token).catch(() => null);
    // A deadline-CANCELLED attempt must never act on its reads (issue #1390 review): the abort turns a
    // hung head read into `null`, which `isReviewStale` treats as not-stale (fail OPEN for ordinary
    // read failures) — so without this fence a cancelled attempt could consume/publish a stale review.
    if (attemptCancelled()) return "ok";
    if (isReviewStale(fresh.commit_id, headSha)) {
      // Awaiting a human assessment: a late review of an older commit must not nudge Copilot either.
      if (assessment !== null) return "ok";
      console.log(`[poller] review ${fresh.id} is stale (predates HEAD) -> re-soliciting ${prKey}`);
      await maybeRerequestReview(data, pr, token);
      return "ok";
    }
    // A new verdict on a PR sampled as parked on an assessment wait: re-validate that wait after the
    // async GitHub reads above, exactly like the explicit triggers — a re-check timer may have
    // re-entered (and finalized) the gate meanwhile, and this pass must neither overwrite that row
    // nor publish to an exited wait (issue #1176 review).
    if (assessment !== null && !(await assessmentWaitHeld(data, prKey, assessment, pr.waiting_since))) {
      console.log(`[poller] review ${fresh.id} for ${prKey} superseded by a gate re-entry -> not released`);
      return "ok";
    }
    if (attemptCancelled()) return "ok";
    if (!(await consumeReview(data, prKey, { lastReviewId: lastId, processKey: pr.process_key }, fresh.id))) {
      console.log(`[poller] review ${fresh.id} for ${prKey} consumed concurrently -> not republished`);
      return "ok";
    }
    await engine.publishMessage({
      name: READINESS_READY_MESSAGE,
      correlationKey: prKey,
      // The canonical readiness-signal payload (`ReadinessReady` shape): the gate only needs to
      // know the probe went green. The fresh review's id/state is bookkept above on the PR row,
      // not carried on the message — the convergence-loop consumes only the round increment.
      variables: { ready: true, detail: `review ${fresh.id} (${fresh.state})` },
    });
    console.log(`[poller] review ${fresh.id} (${fresh.state}) -> ${prKey}`);
  } catch (err) {
    console.error(`[poller] ${prKey}: ${err}`);
  }
  return "ok";
}

/** Resolve `p`, or `null` once `ms` elapses (the timer never keeps the process alive). */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const t = setTimeout(() => resolve(null), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Is the sampled assessment wait still the live one? Re-reads the closer-look record and the PR row
 * (after the caller's async GitHub reads): a gate re-entry demotes/re-parks the record or moves the row
 * off `waiting_review`, voiding any release this poll pass computed (issue #1176). */
async function assessmentWaitHeld(data: DataLayer, prKey: string, sampled: CloserLookState, waitingSince: string | null | undefined): Promise<boolean> {
  if (!isSameAssessmentWait(sampled, readCloserLook(data, prKey))) return false;
  const row = await prs(data).get(prKey);
  return row?.status === "waiting_review" && row?.waiting_since === waitingSince;
}

/** Did an already-escalated closer-look assessment change (issue #1176)? Returns the trigger
 * (`"new head …"` / `"assessment accepted …"`) or null. Unreadable reads fail to null (keep waiting;
 * the process's re-check timer is the backstop). Exported for tests. */
export async function assessmentTrigger(
  repo: string,
  number: number,
  token: string,
  escalatedHead: string,
  deps: {
    readHead?: (repo: string, number: number, token: string) => Promise<string | null>;
    readComments?: (repo: string, number: number, token: string) => Promise<IssueComment[] | null>;
    /** Live host-verified steward/assessor grants (issue #1525); a read failure yields none. */
    readGrants?: () => Promise<StewardGrants>;
  } = {},
): Promise<string | null> {
  const readHead = deps.readHead ?? readCurrentHead;
  const readComments = deps.readComments ?? listIssueComments;
  const head = await readHead(repo, number, token).catch(() => null);
  if (!head) return null;
  if (!sameHead(head, escalatedHead)) return `${NEW_HEAD_TRIGGER}${head.slice(0, 7)}`;
  const comments = await readComments(repo, number, token).catch(() => null);
  if (comments === null) return null;
  const grants = deps.readGrants ? await deps.readGrants().catch(() => undefined) : undefined;
  if (isAssessmentAccepted(comments, head, grants)) return `assessment accepted ${head.slice(0, 7)}`;
  return null;
}

/** Marker embedded in the termination reason of an out-of-band terminal-PR retirement — the
 * persisted finalization intent {@link retryPendingTerminalFinalization} reconciles. */
export const RETIRE_REASON_MARK = " retired: PR ";

/** Base statuses a retirement finalizes a row to; a row still short of one has pending bookkeeping. */
const FINALIZED_BASE_STATUSES: readonly string[] = ["merged", "abandoned"];

/** Does this row carry an unfinished out-of-band retirement (#1023 review)? The instance was cancelled
 * under a recorded retirement intent but the merged/abandoned row write (and its side effects —
 * retrospective, audit/task updates) never landed. */
export function hasPendingTerminalFinalization(pr: PullRequest): boolean {
  return (
    pr.process_key != null &&
    typeof pr.termination_reason === "string" &&
    pr.termination_reason.includes(RETIRE_REASON_MARK) &&
    String(pr.termination_process_key ?? "") === String(pr.process_key) &&
    !FINALIZED_BASE_STATUSES.includes(String(pr.status))
  );
}

/** Finish an out-of-band retirement whose cancellation landed but whose row finalization failed.
 * Re-runs the ONE canonical {@link retireTerminalReviewWait} (its cancel is confirmed terminal and
 * skipped through, then the merged/abandoned bookkeeping + side effects run). Exported for tests. */
export async function retryPendingTerminalFinalization(
  data: DataLayer,
  engine: EngineClient,
  pr: PullRequest,
  token: string,
): Promise<boolean | null> {
  if (!hasPendingTerminalFinalization(pr)) return false;
  return retireTerminalReviewWait(data, engine, pr, token, "incident");
}

/** Review-wait out-of-band terminal check (issue #927). nano-bpm#1467 landed while its convergence
 * loop was parked at `wait-review`; the poller then kept re-requesting Copilot reviews on the MERGED
 * PR for six rounds and finally escalated a review timeout no human could act on. Before any
 * re-solicitation, read the PR's live state: if it is terminal (merged or closed) the review wait is
 * moot, so RETIRE the parked convergence instance (`process_key`) and close the row out — `merged`
 * (with `merged_at`) for a landed PR, the canonical `abandonClosedPr` for a closed-unmerged one.
 * Conservative: an unreadable/open state returns `false` and the caller re-solicits as before.
 * Exported for tests. */
export async function retireTerminalReviewWait(
  data: DataLayer,
  engine: EngineClient,
  pr: PullRequest,
  token: string,
  /** Which parked state is being retired — the review wait (#927) or an incident (#1023). */
  parkedOn: "review-wait" | "incident" = "review-wait",
): Promise<boolean | null> {
  const st = await fetchPrState(pr.repo, pr.number, token).catch(() => null);
  const liveness = classifyPrLiveness(st);
  if (liveness !== "merged" && liveness !== "closed") return false;
  if (pr.process_key != null) {
    const key = String(pr.process_key);
    const reason = `${parkedOn === "incident" ? "incident" : "review wait"}${RETIRE_REASON_MARK}${liveness} out-of-band`;
    // Persist the finalization INTENT before cancelling (strict — a failed write aborts this pass with
    // the instance still live, so nothing is lost). If the cancel then lands but the row bookkeeping
    // below fails, the row reads derived-terminal and drops out of every live-row scan; this recorded
    // intent is what {@link retryPendingTerminalFinalization} keys on to finish it on a later pass.
    await recordTerminationProvenance(data, pr.pr_key, key, reason);
    try {
      await terminatePrLoop(data, engine, pr.pr_key, key, reason, true);
    } catch (err) {
      // Only finalize the row once the instance is confirmed gone/terminal: a transiently-failed
      // cancel would otherwise drop the row from `waiting_review` scans while the live instance's
      // review-timeout timer still escalates a human. Unconfirmed → stay pollable, retry next pass.
      let confirmedTerminal = false;
      try {
        const match = (await engine.searchProcessInstances({ processInstanceKeys: [key] })).find(
          (s) => String(s.processInstanceKey) === key,
        );
        confirmedTerminal = !match || ENGINE_TERMINAL_STATES.has(String(match.state ?? "").trim().toUpperCase());
      } catch {
        confirmedTerminal = false;
      }
      if (!confirmedTerminal) {
        console.error(`[poller] ${pr.pr_key}: retire review-wait instance ${key} failed, retrying next pass: ${err}`);
        return null;
      }
    }
  }
  if (liveness === "merged") {
    const ts = now();
    await prs(data).update(pr.pr_key, { status: "merged", merged_at: ts, updated_at: ts });
    // The retired loop never reaches a lock-release task: free the PR run's repo lock (and any parent
    // hold retained for it) here, exactly as `pr.mark-merged` does (issue #1316 review).
    await releasePrRunLockBestEffort(data, engine, pr.pr_key, "retireTerminalReviewWait");
    // Reuse the merged-completion side effect `pr.mark-merged`/`pr.finalize` run: an externally
    // merged PR may be its plan's last to settle, so its automatic retrospective must still start.
    // `maybeStartRetro` is best-effort and never throws.
    await maybeStartRetro(data, engine, pr.pr_key);
  } else {
    await abandonClosedPr(
      data,
      pr.pr_key,
      parkedOn === "incident"
        ? "PR was closed on GitHub while its loop was parked on an incident — retiring the convergence loop"
        : "PR was closed on GitHub while awaiting review — retiring the convergence loop",
    );
  }
  console.log(`[poller] ${liveness} while ${parkedOn === "incident" ? "on an incident" : "waiting for review"} -> retired loop ${pr.pr_key}`);
  return true;
}

/** Ensure a Copilot review is in flight for a PR still waiting, throttled to one attempt per
 * REVIEW_NUDGE_MS window. Skips when Copilot is already a pending reviewer (a review is coming);
 * otherwise re-requests one and records the nudge. This is the primary liveness mechanism — the
 * process's `wait-review-timeout` timer arm only fires (escalating to a human) when even repeated
 * nudges fail to produce a review. A transport failure logs-and-returns without burning the
 * cooldown, so it retries next tick. */
/** GitHub operations {@link maybeRerequestReview} needs — injectable so tests never touch the network. */
export interface ReviewNudgeOps {
  hasPending(repo: string, number: number): Promise<boolean | null>;
  inFlight(repo: string, number: number): Promise<boolean | null>;
  request(repo: string, number: number): Promise<"requested" | "unavailable" | null>;
}

/** Bound on each GitHub call of a review nudge (issue #1470): a hung request must not stall the poller. */
export const REVIEW_NUDGE_CALL_TIMEOUT_MS = 60_000;

function defaultReviewNudgeOps(token: string): ReviewNudgeOps {
  return {
    hasPending: (repo, n) => hasPendingCopilotReviewer(repo, n, token, { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS }),
    inFlight: (repo, n) => isCopilotReviewInFlight(repo, n, token, { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS }),
    request: (repo, n) => requestCopilotReview(repo, n, token, { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS }),
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export async function maybeRerequestReview(
  data: DataLayer,
  pr: PullRequest,
  token: string,
  ops: ReviewNudgeOps = defaultReviewNudgeOps(token),
  callTimeoutMs: number = REVIEW_NUDGE_CALL_TIMEOUT_MS,
): Promise<void> {
  const since = pr.last_nudge_at ? Date.parse(pr.last_nudge_at) : 0;
  if (Number.isFinite(since) && Date.now() - since < REVIEW_NUDGE_MS) return; // within cooldown
  try {
    const pending = await withTimeout(ops.hasPending(pr.repo, pr.number), callTimeoutMs, "pending-reviewer read");
    if (pending === null) return; // no usable transport → don't spend the cooldown
    if (pending) {
      // A review is already in flight — record the check so the cooldown holds and we don't
      // re-poll reviewer state until the next window (bounds calls to one per window).
      await prs(data).update(pr.pr_key, { last_nudge_at: now() });
      return;
    }
    const res = await withTimeout(ops.request(pr.repo, pr.number), callTimeoutMs, "Copilot review request");
    if (res === null) return; // no usable transport → don't spend the cooldown
    if (res === "requested") {
      // Issue #1470: verify the request actually REGISTERED (a pending reviewer, or Copilot already
      // running) before spending the cooldown. A request that "succeeded" but left no trace — or a
      // verify read that fails — is retried next tick instead of silently waiting out the timeout.
      const [p, f] = await Promise.all([
        withTimeout(ops.hasPending(pr.repo, pr.number), callTimeoutMs, "pending-reviewer read").catch(() => null),
        withTimeout(ops.inFlight(pr.repo, pr.number), callTimeoutMs, "in-flight read").catch(() => null),
      ]);
      if (p !== true && f !== true) {
        console.warn(`[poller] Copilot review request on ${pr.pr_key} did not register — retrying next pass`);
        return;
      }
    }
    // Burn the cooldown only once the request itself succeeded: a transient transport failure
    // throws past this point, so `last_nudge_at` stays put and we retry on the next tick.
    await prs(data).update(pr.pr_key, { last_nudge_at: now() });
    if (res === "requested") console.log(`[poller] re-requested Copilot review -> ${pr.pr_key}`);
    else if (res === "unavailable") {
      console.warn(`[poller] Copilot not an assignable reviewer on ${pr.pr_key}; relying on timeout`);
    }
  } catch (err) {
    console.error(`[poller] ${pr.pr_key} re-request: ${err}`);
  }
}

/** Is a dependency PR merged? Prefer our own tracked row (cheap, authoritative once we've
 * merged it); otherwise ask GitHub whether that PR has merged (it may be an untracked PR, or
 * one merged out-of-band). A transport failure surfaces as "not merged yet" (caller retries). */
async function isDepMerged(data: DataLayer, depKey: string, token: string, signal?: AbortSignal): Promise<boolean> {
  const tracked = await prs(data).get(depKey);
  if (tracked && tracked.status === "merged") return true;
  const parsed = parsePr(depKey);
  if (!parsed) return true; // unparseable dep can't be checked on GitHub → treat as cleared so it never wedges the PR
  // Cancelled (issue #1246 review): start no further GitHub probe past the caller's deadline; fail closed.
  if (signal?.aborted) return false;
  try {
    const st = await fetchPrState(parsed.repo, parsed.number, token);
    return st?.merged ?? false;
  } catch (err) {
    // A ref that GitHub cannot resolve to a *pull request* — it's an issue (issues and PRs share
    // GitHub's number space) or the number doesn't exist — can never merge, so it cannot gate a
    // merge queue. Treat it as cleared (non-blocking) rather than wedging the run at `wait-deps`
    // forever, as happened when a PR body declared `Depends-on:` its epic tracking *issue*
    // (Magikcraft/nano-bpm#806 → #796). Transient failures rethrow so the poller logs and retries.
    if (isNotAPullRequestError(err)) {
      console.warn(
        `[poller] dep ${depKey} is not a mergeable pull request (issue or missing) — treating as non-blocking`,
      );
      return true;
    }
    throw err;
  }
}

/** Canonically retire a **closed-unmerged** PR's read model. Writes the terminal `merges` audit row
 * and flips BOTH the `pull_requests` row and every `plan_tasks` row keyed to the PR to `abandoned`.
 *
 * This is the ONE canonical abandon implementation, reached from BOTH entry points that observe a
 * wave/merge member closed on GitHub without merging (#352):
 *   • the merge stage — `workers/merge` `attempt-merge` closed short-circuit (#342), and
 *   • the wave-merge gate — `pollWaveGatesImpl`'s self-heal for a PR closed out-of-band while its
 *     task was still `opened` (never reached the merge stage, so `pollMerges` never saw it).
 *
 * Flipping the **task** row (not only the PR row) is essential: `waveMergeTargets` keys on
 * `plan_tasks.status`, so a still-`opened` task keeps a dead PR in the blocking set and wedges the
 * wave barrier forever; an `abandoned` task drops out (the wave completes on its surviving merged
 * members) and stops `isPlanComplete`/the Epics table counting a phantom open task. Idempotent for a
 * poller retry (or the two observers — merge worker + wave gate — racing the same closed PR):
 * re-running just re-stamps the same terminal status, and the terminal `merges` audit row is written
 * only once: the fast-path guard skips the insert when an `abandoned`/`pr-closed` row already exists,
 * and — because that check-then-insert is racy under the two observers (merge worker + wave gate)
 * racing the same closed PR — a DB-level partial UNIQUE fence (`ux_merges_abandon_pr_closed`,
 * migration 053) rejects a concurrent duplicate, which we swallow as the same idempotent outcome. So
 * retries (sequential OR concurrent) can't spam the audit with duplicate rows and skew reporting.
 *
 * Self-heals the FK parent first: the `merges` audit row is an FK child of `pull_requests.pr_key`, so
 * before writing it we ensure the parent row exists via the idempotent {@link ensurePr}. The merge
 * worker already pre-heals, but the wave-gate self-heal path does not — and in an engine/app.db
 * desync (the exact class `ensurePr` heals) it can observe a closed member whose `pull_requests` row
 * is missing. Healing inside the ONE canonical writer covers BOTH callers symmetrically, so the
 * FK-child insert can never hit `FOREIGN KEY constraint failed` and wedge the poller pass. */
export async function abandonClosedPr(data: DataLayer, prKey: string, detail: string): Promise<void> {
  const ts = now();
  const parsed = parsePr(prKey);
  // Self-heal the FK parent, but ONLY when `prKey` is well-formed. A malformed key can't be healed
  // (there's no repo/number to `ensurePr`), and silently skipping the heal would let the downstream
  // `merges.insert` fail with an opaque `FOREIGN KEY constraint failed` — the exact incident this
  // helper exists to prevent. Fail closed with a clear, actionable error instead.
  if (!parsed) {
    throw new Error(`abandonClosedPr: malformed prKey ${JSON.stringify(prKey)} — cannot self-heal the pull_requests FK parent`);
  }
  await ensurePr(data, { prKey, repo: parsed.repo, number: parsed.number });
  const merges = data.table("merges", "id");
  const alreadyAudited =
    (await merges.findOne({ pr_key: prKey, outcome: "abandoned", method: "pr-closed" })) !== null;
  if (!alreadyAudited) {
    try {
      await merges.insert({
        pr_key: prKey,
        outcome: "abandoned",
        method: "pr-closed",
        detail,
        at: ts,
      });
    } catch (err) {
      // The `find`-then-`insert` guard above is racy: the merge worker and the wave-gate self-heal
      // path can both observe "no row" and both insert. The partial UNIQUE fence
      // (`ux_merges_abandon_pr_closed`, migration 053) rejects the loser — tolerate that collision as
      // the SAME idempotent outcome the guard intends, and only that. Any other error rethrows.
      if (!isUniqueConstraintFence(err)) throw err;
    }
  }
  // Task rows FIRST, the PR row LAST: the PR row's `abandoned` status is the completion marker
  // {@link hasPendingTerminalFinalization} keys on, so it must only land once every dependent
  // write has succeeded — a failed task update then leaves the row non-final and a later pass retries.
  const tasks = planTasks(data);
  for (const t of await tasks.find({ pr_key: prKey })) {
    await tasks.update(t.id, { status: ABANDONED_STATUS, updated_at: ts });
  }
  await prs(data).update(prKey, { status: ABANDONED_STATUS, updated_at: ts });
  // An abandoned PR run never reaches its loop's lock-release: free its repo lock here (issue #1316).
  // No engine handle on this writer — a waiter picks the grant up on its lock re-check timer.
  // Best-effort AFTER the abandon has settled: a failed release must not un-settle it — the repo-lock
  // reconciler releases a lock whose run has ended.
  await releasePrRunLockBestEffort(data, null, prKey, "abandonClosedPr", { onlyIfPrSettled: true });
}

/** The ONE out-of-band terminal lock release for a PR run (issue #1316): every terminal path that
 *  does not run a BPMN `lock-release` (abandon, out-of-band merge, a retired/cancelled loop) frees the
 *  run's repo lock — plus any parent hold retained for it — through here. Best-effort AFTER the terminal
 *  row write has settled: a failed release must not un-settle it. */
export async function releasePrRunLockBestEffort(
  data: DataLayer,
  engine: EngineClient | null,
  prKey: string,
  site: string,
  opts: { onlyIfPrSettled?: boolean } = {},
): Promise<void> {
  try {
    await releasePrRunLock(data, engine, prKey, opts);
  } catch (err) {
    console.warn(`[${site}] ${prKey} repo-lock release failed:`, err);
  }
}

/** Classify a wave-merge target PR against GitHub ground truth for the wave gate (#352):
 *   • `cleared` — merged (tracked `merged` row, an out-of-band `merged` live state, or an
 *     already-`abandoned` tracked row / non-PR ref that can never block) → non-blocking.
 *   • `closed`  — live GitHub state is closed WITHOUT merging → non-blocking, and the caller must
 *     reconcile it terminal via {@link abandonClosedPr} so it leaves the target set.
 *   • `pending` — still open, or read successfully but in an ambiguous (`unknown`) live state → still
 *     blocks the wave. A *thrown* transport error (network/5xx) is NOT swallowed here: it rethrows so
 *     the poller pass logs and retries — behaviourally identical for the barrier (it stays armed and
 *     re-checks next pass), and canonical with {@link isDepMerged}, which rethrows transient failures
 *     the same way. Only a `not-a-pull-request` error is caught (→ `cleared`).
 *
 * Mirrors {@link isDepMerged} (tracked-row fast path, then a live read, `not-a-pull-request` treated
 * as cleared, transient errors rethrown) but adds the closed-unmerged branch the wave barrier lacked
 * — the direct analogue of the merge stage's `classifyPrLiveness === "closed"` abandon. Conservative:
 * an unreadable PR never resolves to a terminal `cleared`/`closed`, so a false negative only costs a
 * retry while a false positive that would drop a live member is impossible. */
export async function classifyWaveTarget(
  data: DataLayer,
  prKey: string,
  token: string,
): Promise<"cleared" | "closed" | "pending"> {
  const tracked = await prsTracking(data).get(prKey);
  if (tracked && (tracked.status === "merged" || tracked.derived_status === "merged")) return "cleared"; // worker-owned terminal, passes through the derive edge unchanged
  if (tracked && tracked.derived_status === ABANDONED_STATUS) return "cleared"; // ADR-0065 derive-only terminal → non-blocking, no re-reconcile needed
  const parsed = parsePr(prKey);
  if (!parsed) return "cleared"; // unparseable ref can't be checked → never wedge the barrier
  let st: Awaited<ReturnType<typeof fetchPrState>>;
  try {
    st = await fetchPrState(parsed.repo, parsed.number, token);
  } catch (err) {
    if (isNotAPullRequestError(err)) return "cleared"; // an issue/missing number can never merge
    throw err;
  }
  const liveness = classifyPrLiveness(st);
  if (liveness === "merged") return "cleared";
  // Issue #1257: a closed PR whose LIVE owner holds an nwf reopen marker is nwf's own close+reopen
  // nudge awaiting reopen — keep it blocking; the merge path reopens it or escalates.
  if (liveness === "closed") {
    const ownerLive = tracked != null && !TERMINAL_STATUSES.includes(tracked.derived_status);
    return ownerLive && parseReopenPending(tracked.fresh_head_run_head) !== null ? "pending" : "closed";
  }
  return "pending"; // read OK but open or ambiguous (`unknown`) live state → stay conservative and keep blocking
}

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
  reopen: (repo: string, number: number | string) => Promise<boolean> = reopenPullRequestWithRetry,
): Promise<boolean> {
  const state = st !== undefined ? st : await fetchPrState(pr.repo, pr.number, token);
  const liveness = classifyPrLiveness(state);
  if (liveness !== "merged" && liveness !== "closed") return false;
  // Issue #1257: a PR nwf closed itself (close+reopen nudge, reopen unconfirmed) is not a terminal
  // out-of-band close. Reopen it and keep polling; if it won't reopen, the merge path escalates.
  // The scan row's marker only gates the extra read; the FRESH tracking row's marker authorises the
  // reopen, so a marker released (pr.merge reopened + cleared it) while this pass awaited GitHub can
  // never reopen a PR a person closed afterwards.
  const owner = liveness === "closed" && parseReopenPending(pr.fresh_head_run_head) !== null ? await prsTracking(data).get(pr.pr_key) : null;
  // Never resurrect a cancelled/terminal run's PR: only a live owner gets its PR reopened.
  const ownerLive = owner != null && !TERMINAL_STATUSES.includes(owner.derived_status);
  // Only a CONFIRMED close (`reopen-closed:`) proves nwf closed it: an intent-only marker survives a close
  // that never landed, so a later human close must not be reopened on its authority (PR #1673 review).
  const nwfClosedHead = ownerLive && isReopenCloseConfirmed(owner.fresh_head_run_head) ? parseReopenPending(owner.fresh_head_run_head) : null;
  if (nwfClosedHead !== null && ownerLive && (await reopen(pr.repo, pr.number).catch(() => false))) {
    // Conditional on the owner AND the marker we acted on: a replacement's marker is never overwritten.
    await releaseReopenMarker(data, pr.pr_key, owner.process_key, [owner.fresh_head_run_head ?? ""], nwfClosedHead);
    console.log(`[poller] reopened nwf-closed PR -> ${pr.pr_key}`);
    return true;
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

/** Prefix of the `fresh_head_run_head` value recording that nwf is closing (or closed) the PR for a
 * close+reopen fresh-head-run nudge (issue #1257). Persisted BEFORE the close and replaced only once the
 * PR is confirmed open again, so a PR nwf closed is never read as closed by a person: the merge path
 * reopens it (or escalates), never abandons it. */
export const REOPEN_PENDING_PREFIX = "reopen-pending:";

/** Second phase of the reopen marker: the close is CONFIRMED landed (written right after `gh pr close`
 * succeeds). Only this phase proves the nudge ran; an OPEN PR still on the intent-only phase is re-nudged. */
export const REOPEN_CLOSED_PREFIX = "reopen-closed:";

/** Every `fresh_head_run_head` prefix that is recovery evidence a replacement run owns (reopen or draft
 * toggle, either phase). A value with none of these prefixes is an ordinary completed head. */
export const RECOVERY_MARKER_PREFIXES: readonly string[] = [REOPEN_PENDING_PREFIX, REOPEN_CLOSED_PREFIX, TOGGLE_PENDING_PREFIX, TOGGLE_CONVERTED_PREFIX];
/** SQL predicate (binds one `LIKE` pattern per {@link RECOVERY_MARKER_PREFIXES} entry): the row holds no recovery marker. */
export const NO_RECOVERY_MARKER_SQL = `("fresh_head_run_head" IS NULL OR (${RECOVERY_MARKER_PREFIXES.map(() => `"fresh_head_run_head" NOT LIKE ?`).join(" AND ")}))`;

export function reopenPendingMarker(head: string): string {
  return `${REOPEN_PENDING_PREFIX}${head}`;
}

export function reopenClosedMarker(head: string): string {
  return `${REOPEN_CLOSED_PREFIX}${head}`;
}

/** Pure: the head a reopen marker (either phase) was written for, `null` when the value is not one. */
export function parseReopenPending(value: string | null | undefined): string | null {
  if (value?.startsWith(REOPEN_PENDING_PREFIX) === true) return value.slice(REOPEN_PENDING_PREFIX.length);
  if (value?.startsWith(REOPEN_CLOSED_PREFIX) === true) return value.slice(REOPEN_CLOSED_PREFIX.length);
  return null;
}

/** The ONE owner- and marker-conditional reopen-marker release (PR #1673 review): replaces the row's reopen
 * marker with `next` only while `owner` still owns the row AND the row still carries `expected` (this
 * operation's own marker). A resubmission that replaced the owner or installed its own recovery marker
 * mid-flight is never clobbered. Returns the number of rows changed (0 = vetoed). */
export async function releaseReopenMarker(
  data: Pick<DataLayer, "open">,
  prKey: string,
  owner: string | number | null | undefined,
  expected: readonly string[],
  next: string | null,
): Promise<number> {
  if (expected.length === 0) return 0;
  const res = await data
    .open()
    .exec(
      `UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "process_key" IS ? AND "fresh_head_run_head" IN (${expected.map(() => "?").join(", ")})`,
      [next, now(), prKey, owner ?? null, ...expected],
    );
  return res?.changed ?? 0;
}

/** Pure: true only when the marker records a CONFIRMED close (not merely the intent to close). */
export function isReopenCloseConfirmed(value: string | null | undefined): boolean {
  return value?.startsWith(REOPEN_CLOSED_PREFIX) === true;
}

/** Reads a PR's total draft-state transition count, `null` when unreadable (PR #1480 review). */
export type DraftTransitionCounter = (repo: string, number: number) => Promise<number | null>;

/** The persisted restore marker: `toggle-pending:<head>@<before>` (intent) or
 * `toggle-converted:<head>@<before>` (the app's convert is confirmed). */
export function togglePendingMarker(head: string, transitionsBefore: number, converted = false): string {
  return `${converted ? TOGGLE_CONVERTED_PREFIX : TOGGLE_PENDING_PREFIX}${head}@${transitionsBefore}`;
}

/** Pure: whether the draft path should hand a pending restore marker to `maybeEnsureFreshHeadRun`.
 * Deliberately head-agnostic (issue #1594): after h0→h1 the app's own convert must still be restored;
 * ownership is proven by the transition-count snapshot there, not by the marker's head. */
export function hasPendingToggle(protocol: unknown, marker: string | null | undefined): boolean {
  return protocol !== null && protocol !== undefined && parseTogglePending(marker) !== null;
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
  reopen: (repo: string, number: number) => Promise<boolean> = (r, n) => reopenPullRequestWithRetry(r, n),
): Promise<boolean> {
  // APP-OWNED RESTORE INTENT (PR #1480 review): a draft toggle persists `toggle-pending:<head>` BEFORE
  // converting, so a convert whose mark-ready failed is reconciled on a later pass / after a restart —
  // and our own ConvertToDraftEvent is never misread as a human hold that wedges the PR in draft.
  let lastAction = pr.fresh_head_run_head;
  // NWF-CLOSED PR (issue #1257): a previous close+reopen nudge closed this PR and could not confirm the
  // reopen. Reopen it now; never re-nudge or read it as terminal while the marker stands.
  const reopenHead = parseReopenPending(lastAction);
  if (reopenHead !== null) {
    if (st.state === "open") {
      // Confirmed close → the PR is back open, so the nudge ran: record its head. Intent only (the close
      // failed or crashed before landing) → CI was never triggered: clear the marker so it re-nudges.
      // Owner- and marker-conditional (PR #1673 review): never clobber a replacement's marker.
      await releaseReopenMarker(data, prKey, pr.process_key, [lastAction ?? ""], isReopenCloseConfirmed(lastAction) ? reopenHead : null);
      return false;
    }
    if (st.state !== "closed") return false;
    if (!isReopenCloseConfirmed(lastAction)) {
      // Intent only: a DISPROVEN close already released its marker, so a surviving intent marker on a closed
      // PR is an UNKNOWN outcome (the close may have landed). Never reopen on its authority, and never drop
      // it: the marker is the durable reconciliation state the merge path escalates on (PR #1673 review).
      return false;
    }
    const reopened = await reopen(repo, number).catch(() => false);
    if (reopened) await releaseReopenMarker(data, prKey, pr.process_key, [lastAction ?? ""], reopenHead);
    console.log(`[poller] ${verdict} -> reopen of nwf-closed PR ${reopened ? "applied" : "FAILED (merge path escalates)"} -> ${prKey}`);
    return reopened;
  }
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
          await prs(data).update(prKey, { fresh_head_run_head: null, updated_at: now() });
          lastAction = null;
        } else {
          await prs(data).update(prKey, { fresh_head_run_head: pendingHead, updated_at: now() });
          return false;
        }
      } else {
        // The app's convert happened and the PR is ready again (by us or a human): the nudge fired.
        await prs(data).update(prKey, { fresh_head_run_head: pendingHead, updated_at: now() });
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
        if (restored) await prs(data).update(prKey, { fresh_head_run_head: pendingHead, updated_at: now() });
        console.log(`[poller] ${verdict} -> pending draft toggle restore ${restored ? "applied" : "failed"} -> ${prKey}`);
        return restored;
      }
    }
  }
  const action = freshHeadRunAction(protocol, verdict, headRunPresenceCount(protocol, st), st.isDraft, {
    headRefOid: st.headRefOid,
    lastActionHeadRefOid: lastAction,
  });
  if (!action) return false;
  // HUMAN DRAFT HOLD (issue #1140, PR #1314 review): a `"ready"` self-heal UN-DRAFTS the PR, so it is a
  // promotion like any other and must honour the hold on EVERY caller, not only the ones that checked
  // first. Fails closed: an unreadable timeline (`null`) counts as held.
  if (action === "ready" && st.isDraft && (await readDraftHold(repo, number)) !== false) {
    console.log(`[poller] ${verdict} -> fresh head run (ready) refused: draft is on a human hold -> ${prKey}`);
    return false;
  }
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
      await prs(data).update(prKey, { fresh_head_run_head: togglePendingMarker(head, before), updated_at: now() });
      onConverted = async () => {
        await prs(data).update(prKey, { fresh_head_run_head: togglePendingMarker(head, before, true), updated_at: now() });
      };
      // The convert is ours only if it added exactly one transition to the pre-convert snapshot.
      // Unreadable → `null` (unknown, not disproven) so the convert evidence is still persisted.
      verifyConverted = async () => {
        const count = await readTransitionCount(repo, number).catch(() => null);
        return count === null ? null : count === before + 1;
      };
    }
  }
  const first = action === "reopen" ? false : toggleUnprovable ? false : await ensure(repo, number, action, onConverted, verifyConverted).catch((): FreshHeadRunResult => false);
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
  // Issue #1257: a close+reopen persists the reopen-pending marker BEFORE closing; a "closed" result
  // keeps it, so the next pass / the merge path reopens (or escalates) instead of abandoning the PR.
  const reopenHeadNow = st.headRefOid;
  let closingStarted = false;
  let closedPersisted = false;
  // PR #1673 review: reopen markers are owner-scoped. A resubmission can replace `process_key` (and clear
  // the marker) while `gh pr close` is in flight, so each marker write is ONE conditional UPDATE that
  // lands only while the run that started the nudge still owns the row — never on a replacement.
  const owner = pr.process_key ?? null;
  // PR #1673 review: the CLOSING write additionally requires the owner to still be LIVE (its derived
  // tracking status not terminal) in the SAME statement — a run cancelled between the poller's
  // terminal-owner check and the close keeps its `process_key`, so ownership alone would let it close a
  // PR that no live job can then reopen or escalate.
  const writeOwnedMarker = async (marker: string, requireLive = false): Promise<number> => {
    const live = requireLive ? ` AND NOT EXISTS (SELECT 1 FROM "${PR_TRACKING_RELATION}" t WHERE t."pr_key" = ? AND t."derived_status" IN (${TERMINAL_STATUSES.map(() => "?").join(", ")}))` : "";
    const res = await data
      .open()
      .exec(`UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "process_key" IS ?${live}`, [marker, now(), prKey, owner, ...(requireLive ? [prKey, ...TERMINAL_STATUSES] : [])]);
    return res?.changed ?? 0;
  };
  // PR #1673 review: with no head SHA there is no recovery marker to persist, so the destructive close is
  // vetoed outright — closing unmarked would leave the PR eligible for ordinary abandonment.
  const onClosing = !reopenHeadNow
    ? async () => {
        throw new Error(`reopen refused: no head SHA to record recovery evidence for ${prKey}`);
      }
    : async () => {
        // PR #1673 review: a replacement run that took the row before the close must veto it — closing
        // without a recovery marker would let the replacement abandon the PR as a human closure.
        if ((await writeOwnedMarker(reopenPendingMarker(reopenHeadNow), true)) === 0) throw new Error(`reopen marker not written: run no longer owns ${prKey} or is no longer live`);
        closingStarted = true;
      };
  const onClosed = reopenHeadNow
    ? async () => {
        // PR #1673 review: a zero-row write (the run lost ownership mid-close) is NOT persisted.
        if ((await writeOwnedMarker(reopenClosedMarker(reopenHeadNow))) > 0) closedPersisted = true;
      }
    : undefined;
  const runReopen = async (): Promise<FreshHeadRunResult> => await ensure(repo, number, "reopen", undefined, undefined, onClosing, undefined, onClosed).catch((): FreshHeadRunResult => false);
  let result: FreshHeadRunResult = first;
  let applied: FreshHeadRunAction = action;
  if (action === "reopen") result = await runReopen();
  // Issue #1478: a refused draft toggle falls back to close+reopen where the protocol allows it.
  if (result === false && action === "toggle" && protocol.freshHeadRun === "ready-or-reopen") {
    applied = "reopen";
    result = await runReopen();
  }
  if (result === "unconfirmed") {
    // PR #1673 review: an ambiguous close whose outcome is unreadable MAY have landed. Keep the intent
    // marker: the merge path escalates a closed PR carrying it rather than abandoning it as a human close.
    console.warn(`[poller] ${verdict} -> fresh head run (reopen) close outcome unknown; reconciliation pending -> ${prKey}`);
    return false;
  }
  if (result === false && applied === "reopen" && closingStarted && reopenHeadNow) {
    // The close was DISPROVEN (refused, no-op, or provably not landed): drop this operation's intent
    // marker (owner- and marker-conditional) so a later human close is not mistaken for ours.
    await releaseReopenMarker(data, prKey, owner, [reopenPendingMarker(reopenHeadNow)], lastAction ?? null).catch(() => 0);
  }
  if (result === "closed") {
    // PR #1673 review: "closed" means the close was CONFIRMED. If the confirmed-close write failed, the row
    // still holds only the intent marker, which recovery treats as a possible human close (and drops).
    // Retry the confirmed-close persistence so the app's own close is never mistaken for a human one.
    for (let i = 0; onClosed && !closedPersisted && i < 3; i++) await onClosed().catch(() => undefined);
    if (onClosed && !closedPersisted && reopenHeadNow) {
      // PR #1673 review: a replacement took the row while our confirmed close was in flight. Grant the
      // stale run no authority over the replacement's own marker, but never leave the app-closed PR
      // markerless (recovery would abandon it as a human closure): record the operation-scoped
      // confirmed-close evidence unless the replacement holds recovery evidence of its own (a reopen or
      // toggle marker). An ordinary completed-head value is NOT recovery evidence: leaving it would let
      // pr.merge abandon the app-closed PR, so it is replaced (the head is re-recorded once reopened).
      const res = await data
        .open()
        .exec(`UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND ${NO_RECOVERY_MARKER_SQL}`, [reopenClosedMarker(reopenHeadNow), now(), prKey, ...RECOVERY_MARKER_PREFIXES.map((p) => `${p}%`)])
        .catch(() => undefined);
      if ((res?.changed ?? 0) > 0) closedPersisted = true;
    }
    if (onClosed && !closedPersisted) console.error(`[poller] ${verdict} -> nwf closed the PR but could not persist the confirmed-close marker -> ${prKey}`);
    console.warn(`[poller] ${verdict} -> fresh head run (reopen) closed the PR but could not reopen it; reopen pending -> ${prKey}`);
    return false;
  }
  const ok = result === true;
  // A failed close+reopen keeps its reopen-pending marker (the close may have landed on a timeout).
  if (st.headRefOid && ok && applied === "reopen" && closingStarted && reopenHeadNow) {
    // PR #1673 review: success cleanup is conditional on the captured owner AND this operation's marker —
    // a resubmission that installed its own recovery marker mid-flight keeps it.
    await releaseReopenMarker(data, prKey, owner, [reopenPendingMarker(reopenHeadNow), reopenClosedMarker(reopenHeadNow)], st.headRefOid);
  } else if (st.headRefOid && !ok && action === "toggle" && applied === "reopen" && !closingStarted) {
    // PR #1673 review: the reopen fallback never started closing (refused, or VETOED because a
    // resubmission took the row). Restore the pre-toggle value only while this run still owns the row —
    // never overwrite a replacement's recovery marker.
    await data
      .open()
      .exec(`UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "process_key" IS ?`, [lastAction ?? null, now(), prKey, owner])
      .catch(() => undefined);
  } else if (st.headRefOid && (ok || (action === "toggle" && applied !== "reopen" && !closingStarted))) {
    // Success records the head; a refused toggle (nothing converted) clears the pending intent.
    await prs(data).update(prKey, { fresh_head_run_head: ok ? st.headRefOid : (lastAction ?? null), updated_at: now() });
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
    await prs(data).update(prKey, {
      status: "waiting_review",
      waiting_since: handoffTs,
      updated_at: handoffTs,
      ...(mergeKey != null ? { retire_pending_key: mergeKey } : {}),
    });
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

/** Poll pass (PR #944 review): re-attempt every persisted pending predecessor retirement. Never touches
 * the row's stage or owner — only the predecessor instance and the pending marker. Exported for tests. */
export async function retryPendingRetirements(data: DataLayer, engine: Pick<EngineClient, "cancelInstance">) {
  for (const pr of await prs(data).all()) {
    const key = pr.retire_pending_key;
    if (key == null || key === "") continue;
    // A pending key that is still the row's OWNER means the handoff never published a successor (e.g. a
    // restart mid-handoff): the merge loop is live and owning — never retire it into nothing.
    if (pr.process_key != null && String(pr.process_key) === String(key)) continue;
    // A KEYLESS owner row is the same unpublished-handoff shape (PR #944 round-5 review): `submitPr`
    // can publish a null `process_key`, and if the app stops before the rollback lands (or the rollback
    // write fails) the pending key survives with NO successor. Retiring here would cancel the still-live
    // merge loop with successor "none" — the ownerless termination this PR exists to prevent. Leave the
    // pending marker in place: the dead-owner guard in `pollMerges` re-drives the handoff from the
    // NULL-key row, and the next pass after a successor is published retires the predecessor against it.
    if (pr.process_key == null) {
      console.log(`[poller] retire-retry ${pr.pr_key}: no successor published (process_key null); deferring retirement of ${key}`);
      continue;
    }
    await retireHandedOffMergeLoop(data, engine, pr.pr_key, String(key), String(pr.process_key), "retire-retry", 1);
  }
}

/** Record WHY a PR loop instance was terminated (issue #943), bound to THAT instance. The ONE writer of
 * termination provenance, shared by {@link terminatePrLoop} (app-initiated) and every operator cancel
 * door (`/actions/cancel`, `/actions/cancel-pr`). The reason is stamped only when `processKey` is the
 * row's CURRENT owner: once a successor owns the row (the convergence hand-off publishes it before
 * retiring the predecessor), the predecessor's reason has nothing to explain on that row and must not
 * mask a later orphaning of the successor (PR #944 review). Exported for the cancel doors + tests. */
export async function recordTerminationProvenance(
  data: DataLayer,
  prKey: string,
  processKey: string,
  reason: string,
): Promise<boolean> {
  const row = await prs(data).get(prKey);
  if (!row || row.process_key == null || String(row.process_key) !== String(processKey)) return false;
  // The terminated run's assessment wait ends with it (issue #1176): retire its 'awaiting' row so a
  // resubmitted run never inherits it.
  retireAssessmentWait(data, prKey, null);
  await prs(data).update(prKey, {
    termination_reason: reason,
    termination_process_key: String(processKey),
    updated_at: now(),
  });
  return true;
}

/** Record operator-cancel provenance on every PR row a cancelled instance owns (issue #943). */
export async function recordOperatorCancelProvenance(data: DataLayer, processKey: string, door: string): Promise<void> {
  for (const row of await prs(data).find({ process_key: processKey })) {
    await recordTerminationProvenance(data, row.pr_key, processKey, `operator cancel (${door})`);
  }
}

/** Close the open escalations a cancelled run leaves behind (issue #988). A cancelled run can never
 * consume an answer, yet its `open` `escalations` audit rows (and the projected `user_tasks` inbox
 * rows) kept showing in `escalations list` until an operator `ack pr`'d them. Retire every `open`
 * escalation of each PR the cancelled instance owns to `stale` (the existing "no answer recorded"
 * vocabulary, same as the poller's heal) and drop the inbox rows that instance projected. Idempotent:
 * a re-run finds nothing `open`. Returns how many escalation rows were retired. */
export async function closeCancelledRunEscalations(data: DataLayer, processKey: string): Promise<number> {
  const db = data.open();
  const r = await db.exec(
    `UPDATE "escalations" SET "status" = 'stale' WHERE "status" = 'open' AND "pr_key" IN (SELECT "pr_key" FROM "pull_requests" WHERE "process_key" = ?)`,
    [processKey],
  );
  await db.exec(`DELETE FROM "user_tasks" WHERE "process_key" = ?`, [processKey]);
  return r.changed;
}

/** THE canonical door for an app-initiated cancel of a PR's convergence/merge loop (issue #943).
 * Every in-app termination must say WHY and what took over: the reason (which names the successor
 * instance or the terminal GitHub outcome) is stamped on the row's `termination_reason` BEFORE the
 * engine cancel, so even a crash between the two leaves provenance. `strict` rethrows a failed cancel
 * (callers that must confirm the instance is gone); otherwise a failed cancel is logged. The
 * `cancel-sites` guard test (app/loopTermination.test.ts) fails if any new `cancelInstance` call site
 * targeting a PR loop bypasses this door. Exported for tests. */
export async function terminatePrLoop(
  data: DataLayer,
  engine: Pick<EngineClient, "cancelInstance">,
  prKey: string,
  processKey: string,
  reason: string,
  strict: boolean,
): Promise<void> {
  try {
    await recordTerminationProvenance(data, prKey, processKey, reason);
  } catch (err) {
    // Provenance is diagnostic: a failed write must never keep a loop alive that must be retired.
    console.error(`[loop] ${prKey}: record termination reason for ${processKey} failed: ${err}`);
  }
  try {
    await engine.cancelInstance({ processInstanceKey: processKey });
  } catch (err) {
    if (strict) throw err;
    console.error(`[loop] ${prKey}: cancel ${processKey} (${reason}) failed: ${err}`);
  }
}

/** Issue #1043: the head-review state of a PR — `stale` (readable head with no head-current Copilot
 * review), `current` (a VERIFIED head-current review), or `unknown` (unreadable review/head → fail
 * safe). Uses the merge backstop's own predicate ({@link isReviewMissingOrStale}) over the same
 * readers, so the poller and the backstop never disagree. */
async function headReviewState(
  repo: string,
  number: number,
  token: string,
): Promise<
  | { kind: "stale"; head: string; scoped?: Extract<RebaseReviewDecision, { kind: "scoped" }> }
  | { kind: "current" }
  | { kind: "carried" }
  | { kind: "unknown" }
> {
  const [review, head] = await Promise.all([
    fetchLatestCopilotReview(repo, number, token).catch(() => null),
    readCurrentHead(repo, number, token).catch(() => null),
  ]);
  if (review === null || !head) return { kind: "unknown" };
  if (!isReviewMissingOrStale(review.commitId, head)) return { kind: "current" };
  // Issue #1497 / PR #1502 review: a head moved only by a clean rebase keeps its converged verdict, so
  // asking for a fresh review here would start the very round the carry avoids. The SAME canonical
  // decision `pr.merge` applies (CI-green is still re-verified there at land time); any doubt asks.
  const decision = await rebaseReviewDecision({
    reviewedHead: review.commitId,
    head,
    reviewClean: await reviewVerdictClean(review.body, () => fetchReviewThreads(repo, number, token)),
    reader: githubAssessmentCarryReader(repo, number, token),
  }).catch((): RebaseReviewDecision => ({ kind: "none" }));
  if (decision.kind === "carried") return { kind: "carried" };
  return decision.kind === "scoped" ? { kind: "stale", head, scoped: decision } : { kind: "stale", head };
}

/** Issue #1043: how long a poller-issued (or adopted) request may go without Copilot STARTING it
 * before it counts as silently ignored — the same window `pr.request-review` verifies within. */
export const POLLER_REVIEW_START_WINDOW_MS = 120_000;
/** Issue #1043: at most this many asks per head (the first + ONE withdraw/re-add retry), mirroring
 * `pr.request-review`'s single retry; past it the merge stage's own escalation takes over. */
export const POLLER_REVIEW_ASKS_PER_HEAD = 2;

/** Issue #1043: REVIEW-ONLY recovery for a waiting PR whose head has no head-current review. It never
 * publishes `merge-ready` and never touches the row status, so it cannot route around the
 * mergeability / exclusion-lane gates (a review that lands later simply lets the NEXT normal poll
 * verdict decide), and it works identically from `wait-mergeable` and the timer-only
 * `wait-mergeable-repoll` (it needs no process subscription). Bounded per head by
 * `review-requested` audit rows carrying {@link reviewHeadToken}: an in-flight Copilot request is
 * ADOPTED (recorded, not re-issued); an unreadable pending state fails safe (no ask). The request
 * lifecycle is VERIFIED without blocking the poll pass: a later pass that finds no
 * `copilot_work_started` since the ask once {@link POLLER_REVIEW_START_WINDOW_MS} has elapsed
 * withdraws and re-adds Copilot ONCE (the `pr.request-review` remedy for a silently ignored request).
 * When the review becomes VERIFIED head-current while a review wait is the newest audit row, the
 * canonical {@link REVIEW_WAIT_ENDED_OUTCOME} row closes it so /status stops reporting
 * `waiting_review` (unreadable reads never close it). */
/** Merge-audit outcome for a poller review ask GitHub refused (Copilot not assignable). Deliberately
 *  NOT in `REVIEW_WAIT_OUTCOMES`: it never opens a review wait. */
export const REVIEW_UNAVAILABLE_OUTCOME = "review-unavailable";

export async function ensureHeadReviewRequested(
  data: DataLayer,
  prKey: string,
  repo: string,
  number: number,
  token: string,
  nowMs: number = Date.now(),
): Promise<"none" | "adopted" | "requested" | "retried" | "unavailable" | "skipped" | "ended"> {
  const audit = data.table("merges", "id");
  const state = await headReviewState(repo, number, token);
  if (state.kind === "unknown" || state.kind === "carried") return "none";
  if (state.kind === "current") {
    const rows = (await audit.find({ pr_key: prKey })).map((r) => ({
      id: typeof r.id === "number" ? r.id : null,
      outcome: typeof r.outcome === "string" ? r.outcome : "",
    }));
    if (!isReviewWaitOpen(rows)) return "none";
    await audit.insert({
      pr_key: prKey,
      outcome: REVIEW_WAIT_ENDED_OUTCOME,
      method: "review-request",
      detail: "poller: head-current Copilot review landed",
      at: new Date(nowMs).toISOString(),
    });
    return "ended";
  }
  const head = state.head;
  // PR #1502 review: a hand-resolved rebase's `scoped` decision is recorded (audit row + conflict-file /
  // range-diff timeline comment) BEFORE the review is asked for, through THE one shared recorder
  // `pr.merge` uses — otherwise a review that lands before CI goes green makes the head review-current
  // and `pr.merge` never records it. An unrecorded decision defers the ask to the next pass.
  if (state.scoped) {
    const recorded = await recordRebaseDecision(prKey, state.scoped, {
      audit,
      listComments: async () => (await listIssueComments(repo, number, token))?.map((c) => c.body) ?? null,
      post: (body) => postAssessmentCarriedStrict(repo, number, body, token),
      now: new Date(nowMs).toISOString(),
      log: (msg) => console.warn(`[poll] ${msg}`),
    });
    if (!recorded) return "skipped";
  }
  const marker = reviewHeadToken(head);
  // An `unavailable` ask (Copilot not assignable) is recorded under a NON-wait outcome: no review
  // was requested and none can arrive, so it must not open a /status `waiting_review` wait.
  const prior = [
    ...(await audit.find({ pr_key: prKey, outcome: "review-requested" })),
    ...(await audit.find({ pr_key: prKey, outcome: REVIEW_UNAVAILABLE_OUTCOME })),
  ]
    .filter((r) => typeof r.detail === "string" && r.detail.includes(marker))
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  const record = async (result: string) => {
    await audit.insert({
      pr_key: prKey,
      outcome: result === "unavailable" ? REVIEW_UNAVAILABLE_OUTCOME : "review-requested",
      method: "review-request",
      detail: `poller head-current Copilot review ${result} ${marker}`,
      at: new Date(nowMs).toISOString(),
    });
  };
  if (prior.length > 0) {
    // Verify the last ask actually STARTED; retry once if it was silently ignored.
    if (prior.length >= POLLER_REVIEW_ASKS_PER_HEAD) return "skipped";
    const last = prior[prior.length - 1];
    if (typeof last.detail === "string" && last.detail.includes(" unavailable ")) return "skipped";
    // An ADOPTED request was issued by someone else at an unknown time: its `copilot_work_started` may
    // predate our adoption row, so a since-adoption check could withdraw work already in flight. Never
    // withdraw/re-add an adopted ask; a genuinely stalled one is bounded by the merge stage's escalation.
    if (typeof last.detail === "string" && last.detail.includes(" adopted ")) return "skipped";
    const at = typeof last.at === "string" ? Date.parse(last.at) : Number.NaN;
    if (Number.isNaN(at) || nowMs - at < POLLER_REVIEW_START_WINDOW_MS) return "skipped";
    const started = await hasCopilotWorkStarted(repo, number, token, new Date(at).toISOString()).catch(() => null);
    if (started !== false) return "skipped"; // started, or unverifiable → no spurious retry
    await removeCopilotReviewer(repo, number, token).catch(() => null);
    const res = await requestCopilotReview(repo, number, token).catch(() => null);
    if (res === null) return "skipped"; // transport failure → retried next pass (no marker)
    await record(res === "requested" ? "retried" : res);
    return res === "requested" ? "retried" : res;
  }
  // GitHub empties `requested_reviewers` once Copilot STARTS, so a review already running (e.g. asked
  // by the convergence stage just before CI went green) reads as "not pending". Check the timeline
  // too and ADOPT a running review: a fresh ask would duplicate it, and the retry path would later
  // withdraw it as "never started since our ask" (#1043 review).
  const [pending, inFlight] = await Promise.all([
    hasPendingCopilotReviewer(repo, number, token).catch(() => null),
    isCopilotReviewInFlight(repo, number, token).catch(() => null),
  ]);
  if (pending === null || inFlight === null) return "skipped";
  let result: "adopted" | "requested" | "unavailable";
  if (pending || inFlight) result = "adopted";
  else {
    const res = await requestCopilotReview(repo, number, token).catch(() => null);
    if (res === null) return "skipped"; // transport failure → retried next pass (no marker)
    result = res;
  }
  await record(result);
  return result;
}

/** A PR that depends on `prKey` and may still sit in its external landing queue (it must be
 * withdrawn before `prKey` may land), or null. See {@link firstPendingDependency}. "May still sit"
 * is `status === "queued"` OR an outstanding `queued` entry in the `merges` ledger: an escalation or
 * cancel changes `status` without withdrawing the queue entry (PR #1137 review), so the barrier
 * clears only on confirmed withdrawal (a `dequeued` row), landing, or GitHub reporting it terminal. */
export async function queuedFollowerBarrier(
  data: DataLayer,
  prKey: string,
  token = "",
  io: Parameters<typeof queueEntryLiveness>[3] & { signal?: AbortSignal } = {},
): Promise<string | null> {
  for (const d of await deps(data).find({ depends_on_key: prKey })) {
    // Cancelled (issue #1246 review): start no further probe past the caller's deadline. Fail
    // closed — report this follower as still barring the landing.
    if (io.signal?.aborted) return d.pr_key;
    const row = await prsTracking(data).get(d.pr_key);
    const status = row?.status;
    if (status === "merged") continue;
    // A LIVE queued follower is driven by the queued pass. A CANCELLED one (derived terminal, base
    // still `queued`) is not — cancellation drops its `merge-evicted` subscription — so it must go
    // through the same liveness check as any other unwithdrawn entry, or an operator dequeue never
    // releases its prerequisite (PR #1137 review).
    const cancelled = row !== undefined && TERMINAL_STATUSES.includes(row.derived_status);
    if (status === "queued" && !cancelled) return d.pr_key;
    const outstanding = (await hasOutstandingQueueEntry(data, d.pr_key, nativeArmProbeFor(d.pr_key, token))) ?? (status === "queued" ? { since: undefined } : null);
    if (outstanding === null) continue;
    // Not driven by the queued pass any more: ask GitHub whether the entry can still land. Only an
    // authoritative terminal state releases; unknown (no transport) fails closed.
    // Shared release rule (closed / merged / off the native queue / Mergify reports `left`).
    const parsed = parsePr(d.pr_key);
    if (!parsed || (await queueEntryLiveness(parsed.repo, parsed.number, token, { ...io, since: outstanding.since })) !== "live")
      continue;
    return d.pr_key;
  }
  return null;
}

/** The first recorded dependency of `prKey` that still blocks it from landing, or null when every
 * dependency has merged (or is a moot automatic overlap edge, which is retired here). The ONE
 * dependency check shared by the poller's `waiting_deps` pass and the `pr.merge` worker's
 * land-time re-check (issue #1134): call it under {@link withDependencyLock}(prKey) so no edge can be
 * added between the check and the decision it gates. */
export async function firstPendingDependency(
  data: DataLayer,
  prKey: string,
  token: string,
  opts: { signal?: AbortSignal } = {},
): Promise<string | null> {
  const depRows = await deps(data).find({ pr_key: prKey });
  const signal = opts.signal;
  for (const d of depRows) {
    // Cancelled (issue #1246 review): the caller's deadline fired — start no further probe, fail closed.
    if (signal?.aborted) return d.depends_on_key;
    if (await isDepMerged(data, d.depends_on_key, token, signal)) continue;
    // An automatically derived overlap leader closed without merging can never land (#1134).
    if (
      !isEnrolling(d.depends_on_key) &&
      (await isOverlapEdgeMoot(data, d, token, {
        signal,
        fetchLeader: async (k) => (await prsTracking(data).get(k)) ?? null,
        queueOutstanding: (k) => hasOutstandingQueueEntry(data, k, nativeArmProbeFor(k, token)),
      }))
    ) {
      // Cancelled (issue #1246 review): the caller's deadline fired and its dependency lock is
      // released, so a concurrent enrollment may have recreated this edge since the moot check —
      // never mutate outside the lock. Fail closed; the next (locked) check retires it.
      if (opts.signal?.aborted) return d.depends_on_key;
      // Retire the waived automatic edge (#1134 review) so a later re-enrollment of the dead
      // leader is not kept AHEAD of this PR by a stale edge in the cycle guard.
      await data
        .open()
        .exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
          d.pr_key,
          d.depends_on_key,
        ]);
      // The pair no longer orders: drop it from both PR bodies (the shared projection already hides it).
      await refreshOverlapBodies(data, [d.pr_key, d.depends_on_key], token);
      continue;
    }
    return d.depends_on_key;
  }
  // Landing barrier (PR #1137 review): a PR that is still QUEUED yet now waits on `prKey` (e.g. a
  // declared A -> B reversed an automatic B -> A while A sat in the queue) must be withdrawn before
  // `prKey` may land — otherwise both are in flight and A can land first. Derived from live state, so
  // it lifts exactly when the queued pass confirms A's removal (A leaves `queued`).
  if (signal?.aborted) return prKey;
  return await queuedFollowerBarrier(data, prKey, token, { signal });
}

/** Re-evaluate every AUTOMATIC overlap edge by readiness (issue #1397). Overlap ordering is SOFT:
 * among overlapping PRs the one that can land NOW lands first. For each overlap edge
 * `follower -> leader` whose follower is merge-ready while its leader is not ({@link overlapHold}
 * `swap`), the edge is reversed (`leader -> follower`) — or dropped when the reversal would close a
 * cycle — so a green follower is never held behind a churning leader. When the follower then lands
 * first, the former leader rebases on it through the normal merge-stage rebase. Explicit
 * (`Depends-on`) edges are never touched: those are hard. Idempotent; runs every poll pass. Returns
 * the swapped/dropped edges (as they were before the change). */
export async function reevaluateOverlapOrdering(
  data: DataLayer,
  token: string,
  io: {
    refreshBodies?: (keys: readonly string[]) => Promise<void>;
    /** Live landability of a PR whose status alone is ambiguous (`waiting_merge`/`merging`, PR #1400
     * review): true/false from GitHub's mergeability + merge intent, null when unknown. */
    liveLandable?: (prKey: string) => Promise<boolean | null>;
    /** Merge-lane orderings around a PR, joined into the reversal cycle check (PR #1400 review). */
    laneEdges?: (prKey: string) => Promise<{ pr_key: string; depends_on_key: string }[]>;
    /** Merged verdict for a prerequisite not locally merged (default {@link isDepMerged}); read once per pass. */
    depMerged?: (depKey: string) => Promise<boolean>;
  } = {},
): Promise<{ pr_key: string; depends_on_key: string; action: "swapped" | "dropped" }[]> {
  const liveRaw = io.liveLandable ?? ((k: string) => liveLandableFromGithub(data, k, token));
  // Memoised per pass (PR #1400 review): a leader shared by many followers is read from GitHub once.
  const liveMemo = new Map<string, Promise<boolean | null>>();
  const liveLandable = (k: string): Promise<boolean | null> => {
    let p = liveMemo.get(k);
    if (!p) {
      p = liveRaw(k);
      liveMemo.set(k, p);
    }
    return p;
  };
  const laneRaw = io.laneEdges ?? ((k: string) => laneEdgesBestEffort(data, k));
  // The lane lookup is repo-wide (it walks every live PR's lane), so it is computed ONCE per repo per
  // pass (PR #1400 review), not once per candidate pair.
  const laneMemo = new Map<string, Promise<{ pr_key: string; depends_on_key: string }[]>>();
  const laneEdgesOf = (k: string) => {
    const repoKey = parsePr(k)?.repo ?? k;
    let p = laneMemo.get(repoKey);
    if (!p) {
      p = laneRaw(k);
      laneMemo.set(repoKey, p);
    }
    return p;
  };
  const out: { pr_key: string; depends_on_key: string; action: "swapped" | "dropped" }[] = [];
  // A reversed dependency (A waits on B AND B waits on A) is resolved FIRST and deterministically
  // (issue #1139), so the readiness re-evaluation below never acts on a mutual wait.
  for (const d of await resolveReversedOverlapDependencies(data)) {
    out.push({ ...d, action: "dropped" });
    await (io.refreshBodies ?? ((keys) => refreshOverlapBodies(data, keys, token)))([d.pr_key, d.depends_on_key]);
  }
  const allDeps = await deps(data).all();
  // Sorted, so the pass's outcome never depends on the order the table returns rows in.
  const edges = allDeps
    .filter((d) => d.source === "overlap")
    .sort((x, y) => (x.pr_key === y.pr_key ? (x.depends_on_key < y.depends_on_key ? -1 : 1) : x.pr_key < y.pr_key ? -1 : 1));
  if (edges.length === 0) return out;
  // Tracking rows memoised per pass: a PR on many edges is read once.
  // Prerequisites grouped by PR once per pass: a parked check inspects only that PR's own edges, never
  // the whole table (PR #1513 review — no N² scan when many followers share a leader).
  const depsOf = new Map<string, { key: string; overlap: boolean }[]>();
  for (const d of allDeps) {
    const item = { key: d.depends_on_key, overlap: d.source === "overlap" };
    const list = depsOf.get(d.pr_key);
    if (list) list.push(item);
    else depsOf.set(d.pr_key, [item]);
  }
  const depMergedRaw = io.depMerged ?? ((k: string) => isDepMerged(data, k, token));
  // The canonical merged verdict, memoised per pass (one read per key); a failed or unknown read stays
  // pending (fail closed). Consulted for untracked prerequisites AND tracked ones not locally merged —
  // a tracked row can lag a manual merge (PR #1513 review).
  const verdictMemo = new Map<string, Promise<boolean>>();
  const mergedVerdict = (k: string): Promise<boolean> => {
    let p = verdictMemo.get(k);
    if (!p) {
      p = depMergedRaw(k).catch(() => false);
      verdictMemo.set(k, p);
    }
    return p;
  };
  const rowMemo = new Map<string, Promise<{ status: string | null; merged: boolean }>>();
  const rowOf = (k: string): Promise<{ status: string | null; merged: boolean }> => {
    let p = rowMemo.get(k);
    if (!p) {
      p = (async () => {
        const row = await prsTracking(data).get(k);
        // Untracked (PR #1513 review): ask the canonical dependency verdict once per pass; a failed or
        // unknown read stays pending (fail closed).
        if (!row) return { status: null, merged: await mergedVerdict(k) };
        const merged = row.status === "merged" || row.derived_status === "merged";
        return { status: TERMINAL_STATUSES.includes(row.derived_status) ? null : row.status, merged };
      })();
      rowMemo.set(k, p);
    }
    return p;
  };
  // Parked (issue #1416): `k` waits in `waiting_deps` on a dependency other than `peer` that has not
  // merged per its tracking row (an untracked prerequisite asks the canonical verdict once per pass; an
  // unknown read counts as pending — fail closed). From the pass's dependency snapshot.
  // `skipYieldable` (PR #1513 review — fan-in): an AUTOMATIC overlap hold on a leader that is itself
  // parked is yieldable, not a real prerequisite — it will swap in turn — so it does not park `k`.
  // Otherwise a follower with several parked overlap leaders would never take the lead on any of them.
  const parkedBeside = async (k: string, status: string | null, peer: string, skipYieldable = false): Promise<boolean> => {
    if (status !== "waiting_deps") return false;
    for (const dep of depsOf.get(k) ?? []) {
      if (dep.key === peer) continue;
      const row = await rowOf(dep.key);
      if (row.merged || (await mergedVerdict(dep.key))) continue;
      if (skipYieldable && dep.overlap && !isEnrolling(dep.key) && (await parkedBeside(dep.key, row.status, k))) continue;
      return isParked(status, true);
    }
    return false;
  };
  for (const e of edges) {
    try {
      // A PR mid-(re)enrollment reads a stale status until its atomic reopen: leave its edges alone.
      if (isEnrolling(e.pr_key) || isEnrolling(e.depends_on_key)) continue;
      const { status: fStatus } = await rowOf(e.pr_key);
      const { status: lStatus, merged: leaderMerged } = await rowOf(e.depends_on_key);
      // Cheapest gate first (PR #1513 review): if even the most permissive verdict (leader parked,
      // follower ready and unparked) cannot swap, skip before parking resolution probes any prerequisite.
      if (!leaderMerged && overlapHold(fStatus, lStatus, { follower: true, leader: false, leaderParked: true }) !== "swap") continue;
      // A parked side (issue #1416) is not ready: a parked leader yields, a parked follower never takes the lead.
      const leaderParked = await parkedBeside(e.depends_on_key, lStatus, e.pr_key);
      // Only consulted against a parked leader (two parked PRs must not ping-pong); against a plainly
      // not-ready leader the pre-#1416 swap stands, so its order is settled before either can land.
      const followerParked = leaderParked && (await parkedBeside(e.pr_key, fStatus, e.depends_on_key, true));
      const parked = { leaderParked, followerParked };
      // Cheap status-only pre-check first; read GitHub only for an ambiguous side of a candidate swap.
      if (overlapHold(fStatus, lStatus, { follower: true, leader: false, ...parked }) !== "swap") continue;
      const dropOnly = leaderMerged;
      if (!leaderMerged) {
        const live = {
          leader: needsLiveReadiness(lStatus) ? await liveLandable(e.depends_on_key) : null,
          // The follower becomes the new leader: its readiness probe is ALWAYS consulted, and a FAILED
          // probe (false) never receives the reversed edge — failed is not ready (PR #1400 review).
          follower: await liveLandable(e.pr_key),
        };
        if (live.follower === false) continue;
        if (overlapHold(fStatus, lStatus, { ...(needsLiveReadiness(fStatus) ? live : { ...live, follower: true }), ...parked }) !== "swap")
          continue;
      }
      // Lane waits are real waits: the reversal must not close a cycle through them either.
      const lane = dropOnly ? [] : [...(await laneEdgesOf(e.pr_key)), ...(await laneEdgesOf(e.depends_on_key))];
      const action = await withRewriteLocks(
        e.pr_key,
        async () => {
          let done: "swapped" | "dropped" | null = null;
          await serialTx(data.open(), async (q) => {
            const all = await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`);
            const self = (d: PrDependency) => d.pr_key === e.pr_key && d.depends_on_key === e.depends_on_key;
            // Re-check under the locks: still an automatic edge (an explicit declaration may have
            // replaced it meanwhile — then it is hard and stays).
            if (!all.some((d) => self(d) && d.source === "overlap")) return;
            await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
              e.pr_key,
              e.depends_on_key,
            ]);
            const rest = all.filter((d) => !self(d));
            // A merged leader waits on nothing: the edge is dropped, never reversed toward it.
            if (dropOnly || wouldCloseCycle([...rest, ...lane], e.depends_on_key, e.pr_key)) {
              done = "dropped";
              return;
            }
            await q.exec(
              `INSERT INTO "pr_dependencies" ("pr_key", "depends_on_key", "created_at", "source") VALUES (?, ?, ?, 'overlap')
               ON CONFLICT ("pr_key", "depends_on_key") DO NOTHING`,
              [e.depends_on_key, e.pr_key, now()],
            );
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'leads' WHERE "pr_key" = ? AND "other_key" = ?`, [e.pr_key, e.depends_on_key]);
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'waits-on' WHERE "pr_key" = ? AND "other_key" = ?`, [e.depends_on_key, e.pr_key]);
            done = "swapped";
          });
          return done;
        },
        [e.depends_on_key],
      );
      if (action === null) continue;
      out.push({ pr_key: e.pr_key, depends_on_key: e.depends_on_key, action });
      console.log(`[overlap] ${e.pr_key} ready, leader ${e.depends_on_key} not: edge ${action}`);
      await (io.refreshBodies ?? ((keys) => refreshOverlapBodies(data, keys, token)))([e.pr_key, e.depends_on_key]);
    } catch (err) {
      console.warn(`[overlap] re-evaluate ${e.pr_key} -> ${e.depends_on_key}: ${err}`);
    }
  }
  return out;
}

/** Drop the losing edge of every reversed dependency pair (issue #1139, {@link resolveReversedOverlapEdges}).
 * Each drop is re-derived inside one transaction under both PRs' dependency locks and the graph lock,
 * so a concurrent writer can neither re-introduce nor double-resolve the pair. Returns the dropped edges. */
export async function resolveReversedOverlapDependencies(data: DataLayer): Promise<{ pr_key: string; depends_on_key: string }[]> {
  const candidateOf = async (keys: readonly string[]) => {
    const m = new Map<string, OverlapCandidate>();
    for (const k of keys) {
      const row = await prsTracking(data).get(k);
      if (row) m.set(k, { prKey: k, status: TERMINAL_STATUSES.includes(row.derived_status) ? "" : row.status, createdAt: row.created_at });
    }
    return m;
  };
  const all = await deps(data).all();
  const planned = resolveReversedOverlapEdges(all, () => null);
  if (planned.length === 0) return [];
  const dropped: { pr_key: string; depends_on_key: string }[] = [];
  for (const p of planned) {
    const pair = [p.pr_key, p.depends_on_key];
    const cands = await candidateOf(pair);
    try {
      const gone = await withRewriteLocks(
        p.pr_key,
        () =>
          serialTx(data.open(), async (q) => {
            const live = (await q.query<PrDependency>(`SELECT "pr_key", "depends_on_key", "source" FROM "pr_dependencies"`)).filter(
              (e) => pair.includes(e.pr_key) && pair.includes(e.depends_on_key),
            );
            const loser = resolveReversedOverlapEdges(live, (k) => cands.get(k) ?? null)[0];
            if (!loser) return null;
            await q.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [
              loser.pr_key,
              loser.depends_on_key,
            ]);
            // The surviving order is `depends_on_key -> pr_key`: the loser's head now leads.
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'leads' WHERE "pr_key" = ? AND "other_key" = ?`, [loser.pr_key, loser.depends_on_key]);
            await q.exec(`UPDATE "pr_overlaps" SET "relation" = 'waits-on' WHERE "pr_key" = ? AND "other_key" = ?`, [loser.depends_on_key, loser.pr_key]);
            return loser;
          }),
        [p.depends_on_key],
      );
      if (gone) {
        dropped.push(gone);
        console.log(`[overlap] reversed dependency ${gone.pr_key} <-> ${gone.depends_on_key}: dropped ${gone.pr_key} -> ${gone.depends_on_key}`);
      }
    } catch (err) {
      console.warn(`[overlap] reversed dependency ${p.pr_key} <-> ${p.depends_on_key}: ${err}`);
    }
  }
  return dropped;
}

/** Live landability of `prKey` for overlap ordering (PR #1400 review): false when merge intent was
 * withdrawn or GitHub's mergeability verdict is anything but `ready` (pending/red checks, conflict,
 * draft — incl. a human draft hold — or blocked); null when it cannot be read. */
async function liveLandableFromGithub(data: DataLayer, prKey: string, token: string): Promise<boolean | null> {
  try {
    const row = await prs(data).get(prKey);
    if (!row) return null;
    if (row.merge_requested === 0) return false;
    const st = await fetchPrState(row.repo, row.number, token, { withReviewThreads: true });
    if (st === null) return null;
    const protocol = await loadMergeProtocol(row.repo, token).catch(() => null);
    return classifyMergeability(st, protocol ?? undefined) === "ready";
  } catch (err) {
    console.warn(`[overlap] ${prKey} live readiness: ${err}`);
    return null;
  }
}

/** The dependency-wait timer fired for `prKey` (issue #1397). An AUTOMATIC overlap edge must never
 * cause a dependency-wait escalation: release every still-pending overlap edge of `prKey` (the
 * ordering is soft — `prKey` may land first and the other PR rebases on it), then report whether a
 * HARD (declared / agent-discovered) dependency is still pending. `rewait`: only overlap edges held
 * it, so it re-enters the dependency wait (the poller clears it on the next pass); `escalate`: a hard
 * dependency still blocks, so the human escalation stands. */
export async function releaseOverlapEdgesOnDepsTimeout(
  data: DataLayer,
  prKey: string,
  token: string,
  io: DepsTimeoutIo = {},
): Promise<"rewait" | "escalate"> {
  const out = await releaseOverlapEdgesFenced(data, prKey, token, io, undefined);
  if (typeof out !== "string") throw new Error(`[overlap] ${prKey}: unfenced release cannot be fenced`);
  return out;
}

type DepsTimeoutIo = { isMerged?: (depKey: string) => Promise<boolean>; refreshBodies?: (keys: readonly string[]) => Promise<void> };

async function releaseOverlapEdgesFenced(
  data: DataLayer,
  prKey: string,
  token: string,
  io: DepsTimeoutIo,
  fence: DepsTimeoutFence | undefined,
): Promise<"rewait" | "escalate" | DepsTimeoutFenced> {
  const isMerged = io.isMerged ?? ((k: string) => isDepMerged(data, k, token));
  let released: string[] = [];
  let hardPending = false;
  let fenced: DepsTimeoutFenced | null = null;
  // Read, classify and delete under ONE dependency lock (PR #1400 review): a concurrent `Depends-on`
  // adoption that upgrades an overlap edge to hard is then seen here, so the decision escalates on it
  // instead of re-waiting a full dependency timeout.
  await withDependencyLock(prKey, async () => {
    // The hard-edge merged-state reads hit GitHub, so they run BEFORE the transaction (never inside it).
    const hardMerged = new Map<string, boolean>();
    for (const d of await deps(data).find({ pr_key: prKey })) {
      if (d.source === "overlap") continue;
      // A hard edge whose merged state cannot be read counts as still pending (PR #1400 review).
      hardMerged.set(
        d.depends_on_key,
        await isMerged(d.depends_on_key).catch((err) => {
          console.warn(`[overlap] ${prKey}: merged-state read for ${d.depends_on_key} failed: ${err}`);
          return false;
        }),
      );
    }
    // Issue #1139: the replay lookup, the FRESH ownership/terminal guard, the edge deletes and the
    // recorded verdict commit together in ONE transaction, still under the dependency lock that
    // enrollment takes — a timer that passed an earlier check can never delete a replacement run's
    // edges, and a crash or redelivery can never repeat a release whose verdict did not commit.
    await serialTx(data.open(), async (t: GatewayDataSource) => {
      if (fence) {
        fenced = await fence.check(t);
        if (fenced !== null) return;
      }
      const rows = await t.query<{ depends_on_key: string; source: string }>(
        `SELECT "depends_on_key", "source" FROM "pr_dependencies" WHERE "pr_key" = ?`,
        [prKey],
      );
      released = [];
      hardPending = false;
      for (const d of rows) {
        // An overlap edge is released whether or not its leader merged (deleting a satisfied edge is
        // harmless). A hard edge not read above (adopted since) counts as pending.
        if (d.source === "overlap") released.push(d.depends_on_key);
        else if (hardMerged.get(d.depends_on_key) !== true) hardPending = true;
      }
      for (const k of released) {
        await t.exec(`DELETE FROM "pr_dependencies" WHERE "pr_key" = ? AND "depends_on_key" = ? AND "source" = 'overlap'`, [prKey, k]);
      }
      if (fence) await fence.commit(t, hardPending ? "escalate" : "rewait");
    });
  });
  if (fenced !== null) return fenced;
  if (released.length > 0) {
    console.log(`[overlap] ${prKey}: dependency-wait timeout released overlap edge(s) on ${released.join(", ")}`);
    // Bodies are refreshed only AFTER the transaction committed (never inside it: GitHub I/O).
    await (io.refreshBodies ?? ((keys) => refreshOverlapBodies(data, keys, token)))([prKey, ...released]);
  }
  return hardPending ? "escalate" : "rewait";
}

/** A {@link releaseOverlapEdgesOnDepsTimeout} short-circuit decided INSIDE its transaction. */
export type DepsTimeoutFenced = { fenced: "replay"; verdict: string } | { fenced: "ignored"; reason: string };
interface DepsTimeoutFence {
  check(t: GatewayDataSource): Promise<DepsTimeoutFenced | null>;
  commit(t: GatewayDataSource, verdict: "rewait" | "escalate"): Promise<void>;
}

/** The dependency-wait timer fired for `prKey` — the PERSISTED and GUARDED entry the `pr.deps-timeout`
 * worker uses (issue #1139). Each firing is recorded in `pr_deps_timeouts` keyed by its job:
 *   • a redelivered job replays its recorded verdict and acts on nothing again — but only while its run
 *     is still live and owned (a resolved/superseded run is ignored even on replay);
 *   • a timer that fires after its run RESOLVED (the PR merged, its run is terminal, or the row is gone)
 *     or was ORPHANED, or whose instance was SUPERSEDED (the row's `process_key` is another instance)
 *     releases nothing — it is recorded `ignored` and reported `ignored: true`; the worker routes it to
 *     the stale-timer END of merge-loop (never back into `wait-deps`, where a live stale token would
 *     share the replacement's correlation key), so a stale timer can never act on a replacement run.
 * The replay lookup, guard, deletes and verdict all commit in ONE transaction under the dependency lock. */
export async function fireDepsTimeout(
  data: DataLayer,
  prKey: string,
  jobKey: string,
  owner: string,
  token: string,
  io: DepsTimeoutIo = {},
): Promise<{ verdict: "rewait" | "escalate"; ignored: boolean }> {
  const record = (t: GatewayDataSource, verdict: string, reason: string | null) =>
    t.exec(
      "INSERT INTO pr_deps_timeouts (pr_key, job_key, owner, verdict, reason, fired_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(pr_key, job_key) DO NOTHING",
      [prKey, jobKey, owner === "" ? null : owner, verdict, reason, now()],
    );
  const out = await releaseOverlapEdgesFenced(data, prKey, token, io, {
    async check(t) {
      // `derived_status` is a derived projection (not a column), read just before the transaction; a
      // terminal status is sticky, so that read cannot go stale towards "live". Ownership and the raw
      // status are re-read FRESH inside the transaction.
      const derived = (await prsTracking(data).get(prKey))?.derived_status ?? null;
      const raw = (
        await t.query<{ status: string | null; process_key: unknown }>("SELECT status, process_key FROM pull_requests WHERE pr_key = ?", [prKey])
      )[0];
      const row = raw ? { ...raw, derived_status: derived } : undefined;
      const rowOwner = row?.process_key == null ? "" : String(row.process_key);
      const resolved = !row
        ? "the PR is no longer tracked"
        : row.status === "merged" || row.derived_status === "merged"
          ? "the PR already merged"
          : row.derived_status !== null && TERMINAL_STATUSES.includes(row.derived_status)
            ? `the run already resolved (${row.derived_status})`
            : row.status === ORPHANED_STATUS || row.derived_status === ORPHANED_STATUS
              ? "the run was orphaned (its owner key is retained but no longer live)"
              : owner === "" || rowOwner === ""
              ? "the timer's owning instance could not be established (fail closed)"
              : rowOwner !== owner
                ? `the timer's instance ${owner} was superseded by ${rowOwner}`
                : null;
      // The lifecycle/ownership guard runs BEFORE the replay (PR #1457 review): a redelivery whose
      // run resolved or was superseded after the verdict committed must not replay a stale `escalate`
      // into the replacement run. Its recorded row is kept (ON CONFLICT DO NOTHING).
      const recorded = (await t.query<{ verdict: string }>("SELECT verdict FROM pr_deps_timeouts WHERE pr_key = ? AND job_key = ?", [prKey, jobKey]))[0];
      if (resolved === null) return recorded ? { fenced: "replay", verdict: recorded.verdict } : null;
      await record(t, "ignored", resolved);
      return { fenced: "ignored", reason: resolved };
    },
    async commit(t, verdict) {
      await record(t, verdict, null);
    },
  });
  if (typeof out === "string") return { verdict: out, ignored: false };
  if (out.fenced === "replay") return { verdict: out.verdict === "escalate" ? "escalate" : "rewait", ignored: out.verdict === "ignored" };
  console.log(`[overlap] ${prKey}: dependency-wait timeout ignored — ${out.reason}`);
  return { verdict: "rewait", ignored: true };
}

/** Restore the pollable `waiting_deps` state after a dependency-wait timeout re-waits (PR #1400
 * review). A poller pass that saw `wait-deps` open just before the timer fired can still flip the row
 * to `merging` and publish `deps-cleared` while the token sits in `deps-timeout-recheck` (no
 * subscription), so the message is dropped. Re-entering the wait with the row left at `merging` would
 * wedge: no pass scans `merging`, and every later timeout just re-waits. This compare-and-set reverts
 * ONLY that stale `merging`, and ONLY for the owning instance, so the next pass re-publishes into the
 * re-opened subscription. Returns whether it restored the row. */
export async function restoreDepsWaitAfterTimeout(data: DataLayer, prKey: string, owner: string): Promise<boolean> {
  if (owner === "") return false;
  // Serialised with the poller's publish under the PR's dependency lock (PR #1400 review), which
  // re-checks the `wait-deps` subscription inside the same lock: a publication delayed past this
  // restoration finds the subscription closed and leaves the row `waiting_deps` for the next pass.
  const res = await withDependencyLock(prKey, () =>
    data
      .open()
      .exec(
        "UPDATE pull_requests SET status = 'waiting_deps', updated_at = ? WHERE pr_key = ? AND status = 'merging' AND CAST(process_key AS TEXT) = ?",
        [now(), prKey, owner],
      ),
  );
  const restored = (res?.changed ?? 0) > 0;
  if (restored) console.log(`[overlap] ${prKey}: restored waiting_deps after a stale deps-cleared publication`);
  return restored;
}

/** Every OPEN (`CREATED`) `deps-cleared` subscription in the engine, as `{prKey, processKey}`.
 * `null` when the transport is unhappy (unknown — retry next pass). Paginates by cursor. */
export async function openDepsWaitSubscriptions(
  base: string,
  headers: EngineHeaderSource,
): Promise<{ prKey: string; processKey: string }[] | null> {
  const out: { prKey: string; processKey: string }[] = [];
  let after: string | undefined;
  for (let pageNo = 0; pageNo < 100; pageNo++) {
    try {
      const res = await fetch(`${base}/message-subscriptions/search`, {
        method: "POST",
        headers: await resolveEngineHeaders(headers),
        body: JSON.stringify({
          filter: { messageName: "deps-cleared", messageSubscriptionState: "CREATED" },
          page: after ? { limit: 100, after } : { limit: 100 },
        }),
      });
      if (!res.ok) return null;
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: MessageSubscriptionSearchItem[]; page?: { endCursor?: string } };
      const items = body.items ?? [];
      for (const it of items) {
        if (it.messageName !== "deps-cleared") continue;
        if (typeof it.messageSubscriptionState !== "string" || it.messageSubscriptionState.toUpperCase() !== "CREATED") continue;
        if (typeof it.correlationKey !== "string" || it.correlationKey === "") continue;
        if (it.processInstanceKey == null || String(it.processInstanceKey) === "") continue;
        out.push({ prKey: it.correlationKey, processKey: String(it.processInstanceKey) });
      }
      const next = body.page?.endCursor;
      if (items.length < 100 || !next || next === after) return out;
      after = next;
    } catch (err) {
      console.error(`[poller] deps-cleared subscription search: ${err}`);
      return null;
    }
  }
  return out;
}

/** Periodic engine-side reconcile for the dependency wait (issue #1489). For every merge loop parked
 * at `wait-deps` (an open `deps-cleared` subscription) whose `pr_dependencies` rows are all satisfied
 * or absent, publish `deps-cleared` — regardless of the read-model row's status, so a waiter that
 * dropped out of the `waiting_deps` scan (a transient GitHub read failure, a missing/mis-staged row,
 * an edge deleted by hand) is still woken on the next pass. Rows at `waiting_deps` are left to the
 * canonical block-1 pass. Returns the woken prKeys. */
/** Row statuses the engine-side deps reconcile may act on: merge-stage statuses only (fail closed). */
const DEPS_RECONCILE_STATUSES: ReadonlySet<string> = new Set(["waiting_deps", "waiting_merge", "merging", "queued"]);

/** The abandon token carried by a process instance's `abandonUrl` variable. `undefined` when the
 * instance has no (parseable) `abandonUrl`; `null` when the engine read failed (caller defers). */
async function instanceAbandonToken(
  base: string,
  headers: EngineHeaderSource,
  processKey: string,
): Promise<string | undefined | null> {
  try {
    const res = await fetch(`${base}/variables/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({ filter: { processInstanceKey: processKey, name: "abandonUrl" }, page: { limit: 10 } }),
    });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: { name?: string; value?: unknown }[] };
    for (const it of body.items ?? []) {
      if (it.name !== "abandonUrl" || typeof it.value !== "string") continue;
      let url: unknown = it.value;
      try {
        url = JSON.parse(it.value);
      } catch {
        // already a raw string
      }
      const t = typeof url === "string" ? abandonTokenFromUrl(url) : undefined;
      if (t) return t;
    }
    return undefined;
  } catch (err) {
    console.error(`[poller] abandonUrl read for ${processKey}: ${err}`);
    return null;
  }
}

/** Whether the engine still runs `processKey`: `true` ACTIVE, `false` a known terminal state or
 * absent, `null` unknown (transport failure / uninterpretable state — callers defer). */
async function engineInstanceActive(base: string, headers: EngineHeaderSource, processKey: string): Promise<boolean | null> {
  try {
    const res = await fetch(`${base}/process-instances/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({ filter: { processInstanceKey: processKey }, page: { limit: 10 } }),
    });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: { processInstanceKey?: string | number; state?: string }[] };
    const match = (body.items ?? []).find((it) => it.processInstanceKey != null && String(it.processInstanceKey) === processKey);
    if (!match) return false;
    const state = String(match.state ?? "").trim().toUpperCase();
    if (state === "ACTIVE") return true;
    return ENGINE_TERMINAL_STATES.has(state) ? false : null;
  } catch (err) {
    console.error(`[poller] instance state ${processKey}: ${err}`);
    return null;
  }
}

/** Point a merge-stage row at the live `wait-deps` owner when its recorded owner is missing or
 * verifiably retired. Owner- and status-fenced: a row whose owner is still ACTIVE (a live successor
 * or any other live instance), or whose owner/status moved since it was read, is never rewritten.
 * Returns whether the row is now owned by `liveKey` (callers skip the wake otherwise). */
async function repairDepsWaiterOwner(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
  prKey: string,
  status: string,
  recorded: unknown,
  liveKey: string,
  retirePending: unknown = null,
): Promise<boolean> {
  const owner = recorded == null ? "" : String(recorded);
  if (owner === liveKey) return true;
  // Never re-adopt a predecessor that is pending retirement while the row names a different owner
  // (PR #1492 review): its successor took over, and re-owning it would also make
  // `process_key === retire_pending_key`, so later retirement retries would skip it.
  if (retirePending != null && String(retirePending) === liveKey) return false;
  if (owner !== "" && (await engineInstanceActive(base, headers, owner)) !== false) return false;
  // Recover the live instance's abandon token too (PR #1492 review): a row rebuilt by `ensurePr`
  // carries a freshly-minted token, which would 404 the live agents' abort checks. An unreadable
  // variable defers the repair; an instance without `abandonUrl` keeps the row's token.
  const recovered = await instanceAbandonToken(base, headers, liveKey);
  if (recovered === null) return false;
  const ts = now();
  const res = await data
    .open()
    .exec(
      // Also stamp the merge-stage marker if it is missing (PR #1492 review): `submitPrCritical`
      // recognises a merge-stage owner by `converged_at`, so a NULL one would make an operator's
      // `autoMerge=false` hold exhaust its retries against this live merge loop.
      "UPDATE pull_requests SET process_key = ?, updated_at = ?, converged_at = COALESCE(converged_at, ?), abandon_token = COALESCE(?, abandon_token) WHERE pr_key = ? AND status = ? AND COALESCE(CAST(process_key AS TEXT), '') = ?",
      [liveKey, ts, ts, recovered ?? null, prKey, status, owner],
    );
  if (res.changed === 0) return false;
  // The owner rewrite changes which lock rows alias this PR run, so drop the pass-cached snapshot
  // (issue #1540 closer look), mirroring the stranded-waiter restore below.
  const repo = parsePr(prKey)?.repo;
  if (repo) invalidateTrackedRunsScan(data, repo);
  console.log(`[poller] deps reconcile ${prKey}: owner ${owner || "(none)"} -> ${liveKey}`);
  return true;
}

export async function reconcileStrandedDepsWaiters(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  base: string,
  headers: EngineHeaderSource,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const subs = await openDepsWaitSubscriptions(base, headers);
  if (subs === null) return [];
  const woken: string[] = [];
  for (const { prKey, processKey } of subs) {
    try {
      if (skip.has(prKey)) continue; // block 1 already decided it this pass
      const row = await prs(data).get(prKey);
      // Fail closed on ownership: only an absent row or a MERGE-stage status may belong to this
      // waiter. A review-stage / handoff / terminal status (`converging` while finalize is still
      // handing off, a successor's `waiting_review`, `escalated`, …) is never touched.
      if (row && !DEPS_RECONCILE_STATUSES.has(row.status)) continue;
      const parsed = row ? null : parsePr(prKey);
      if (!row && parsed === null) continue; // unparseable correlation key: cannot restore a row
      const done = await withDependencyLock(prKey, async () => {
        if ((await messageSubscriptionOpen(base, headers, processKey, "deps-cleared", prKey)) !== true) return false;
        if ((await firstPendingDependency(data, prKey, token)) !== null) {
          // A live `wait-deps` waiter whose row is mis-staged out of the `waiting_deps` scan must not keep
          // a SHARED repo-lock hold either (issue #1364 review) — the same A→B→X→A cycle block 1 breaks.
          // Owner-fenced: park only when the row names this live subscription's instance.
          if (row && row.process_key != null && String(row.process_key) === processKey) {
            await parkPrRunSharedHold(data, engine, prKey, { status: row.status, processKey: row.process_key });
          }
          return false;
        }
        const message = { name: "deps-cleared", correlationKey: prKey, variables: {} };
        if (row) {
          // Repair a missing or retired owner BEFORE the wake (PR #1492 review): `arm-merge` updates
          // only the status, so a row left naming a null/terminated owner would make the next
          // `waiting_merge` pass start a spurious convergence handoff (null) or skip the PR as
          // cancelled (terminated). The live subscription's instance is the real owner.
          if (!(await repairDepsWaiterOwner(data, base, headers, prKey, row.status, row.process_key, processKey, row.retire_pending_key))) return false;
          // Take back a hold parked above before the wake, exactly as block 1 does (stay parked otherwise).
          if (!(await reacquireParkedPrRunLock(data, engine, prKey, undefined, { status: row.status, processKey }))) return false;
          return await flipToMergingThenPublish(data, engine, prKey, row.status, message);
        }
        // Absent row: restore it (owned by the waiting merge loop) at `waiting_deps` BEFORE publishing,
        // so `arm-merge` (which only updates an existing row) moves it into the `waiting_merge` scan.
        if (parsed === null || (await prs(data).get(prKey))) return false;
        // Keep the abandon token the live instance's agents were handed (its `abandonUrl` var):
        // a freshly-minted one would 404 their abort check, which reads as a cancellation. An
        // unreadable variable defers the restore to a later pass; an instance with no `abandonUrl`
        // at all (predates the variable) gets a fresh token, as `ensurePr` does.
        const recovered = await instanceAbandonToken(base, headers, processKey);
        if (recovered === null) return false;
        const ts = now();
        await prs(data).insert({
          pr_key: prKey,
          repo: parsed.repo,
          number: parsed.number,
          url: `https://github.com/${parsed.repo}/pull/${parsed.number}`,
          status: "waiting_deps",
          current_round: 0,
          process_key: processKey,
          // The waiter is a merge-stage owner: stamp the convergence marker `submitPrCritical`
          // uses to recognise merge-stage adoption (PR #1492 review).
          converged_at: ts,
          abandon_token: recovered ?? mintAbandonToken(),
          created_at: ts,
          updated_at: ts,
        });
        invalidateTrackedRunsScan(data, parsed.repo); // the restored row is a new implicit holder
        return await flipToMergingThenPublish(data, engine, prKey, "waiting_deps", message);
      });
      if (done) {
        woken.push(prKey);
        console.log(`[poller] deps reconcile: woke stranded waiter ${prKey} (row ${row?.status ?? "absent"})`);
      }
    } catch (err) {
      console.error(`[poller] deps reconcile ${prKey}: ${err}`);
    }
  }
  return woken;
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
      const st = await fetchPrState(repo, number, token, { withReviewThreads: true });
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
      const protocol = await withGithubRequiredChecks(await loadMergeProtocol(repo, token).catch(() => null), repo, token);
      const verdict = classifyMergeability(st, protocol ?? undefined);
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
        const readDraftHold: DraftHoldReader = (r, n) => (holdRead ??= fetchDraftHold(r, n, token));
        const promotion = await promoteDraftUnlessHeld(repo, Number(number), st, protocol ?? undefined, {
          readDraftHold,
          markReady: (r, n) => markPullRequestReady(r, n, token),
          // Any app-owned pending toggle (even one recorded on an OLDER head, issue #1594) may bypass
          // the hold; `maybeEnsureFreshHeadRun` validates ownership via the transition-count snapshot.
          reconcilePendingToggle: async () =>
            hasPendingToggle(protocol, pr.fresh_head_run_head) &&
            protocol !== null &&
            (await maybeEnsureFreshHeadRun(data, repo, Number(number), prKey, protocol, verdict, st, pr, ensureFreshHeadRun, readDraftHold, (r, n) => fetchDraftTransitionCount(r, n, token))),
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
          if (await maybeEnsureFreshHeadRun(data, repo, number, prKey, protocol, verdict, st, pr, ensureFreshHeadRun, readDraftHold, (r, n) => fetchDraftTransitionCount(r, n, token))) {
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
        await runWaitingRemedies(prKey, {
          nudgeCi: protocol
            ? () => maybeEnsureFreshHeadRun(data, repo, number, prKey, protocol, verdict, st, pr, ensureFreshHeadRun, (r, n) => fetchDraftHold(r, n, token), (r, n) => fetchDraftTransitionCount(r, n, token))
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
        // Every mutation is fenced on the CAPTURED owner: a pass superseded mid-loop (cancelled,
        // resubmitted, merge intent withdrawn) must not resolve conversations with app credentials.
        const capturedOwner = pr.process_key;
        const stillOwns = async (): Promise<boolean> => {
          const row = await prs(data).get(prKey);
          if (row?.status !== "waiting_merge" || row.merge_requested === 0 || row.process_key !== capturedOwner) return false;
          const tracked = await prsTracking(data).get(prKey);
          return !(tracked && TERMINAL_STATUSES.includes(tracked.derived_status));
        };
        const healed = await resolveConvergedPrThreads(repo, number, token, stillOwns).catch(() => null);
        if (healed !== null && healed.remaining === 0) continue;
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
      if (verdict === "ready") {
        const auditRows = await data.table("merges", "id").find({ pr_key: prKey });
        const brief = pendingSkewRoute(auditRows, st.headRefOid) === null
          ? null
          : skewRouteOverride(auditRows, st.headRefOid, (await fetchPrMeta(repo, number, token).catch(() => null))?.baseRef ?? "main");
        if (brief !== null) {
          const { route } = brief;
          const handedOff = await flipToMergingThenPublish(data, engine, prKey, "waiting_merge", {
            name: "merge-ready",
            correlationKey: prKey,
            variables: {
              mergeState: "blocked",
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
          console.log(`[poller] merge group ${route.decision} (${route.checks.join(", ")}) -> fix round -> ${prKey}`);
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
      const eviction = await evictFromLandingQueue({
        loadProtocol: () => loadMergeProtocolChecked(repo, token),
        dequeueNative: () => dequeuePr(repo, number, token),
        cancelAutoMerge: () => cancelPendingAutoMerge(repo, number, token),
        nativeMembership: () => nativeMergeArmed(repo, number, token),
        readComments: () => listIssueComments(repo, Number(number), token),
        postComment: async (body) => (await enqueueViaComment(repo, number, token, body)).ok,
        since: outstanding.since,
      });
      if (eviction.kind !== "removed") {
        console.log(`[poller] held ${pr.status} PR awaits dequeue (merge intent withdrawn; ${eviction.detail}) -> ${prKey}`);
        heldWithdrawalPending.add(prKey);
        return;
      }
      await recordDequeued(data, prKey, `withdrawn: merge intent withdrawn (autoMerge=false) (${eviction.detail})`, now(), outstanding.generation);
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
      const st = await fetchPrState(repo, number, token, { withMergeQueue: true });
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
        const eviction = await evictFromLandingQueue({
          loadProtocol: () => loadMergeProtocolChecked(repo, token),
          dequeueNative: () => dequeuePr(repo, number, token),
          cancelAutoMerge: () => cancelPendingAutoMerge(repo, number, token),
          nativeMembership: () => nativeMergeArmed(repo, number, token),
          readComments: () => listIssueComments(repo, Number(number), token),
          postComment: async (body) => (await enqueueViaComment(repo, number, token, body)).ok,
          since: heldOutstanding?.since,
        });
        if (eviction.kind !== "removed") {
          console.log(`[poller] held queued PR awaits dequeue (merge intent withdrawn; ${eviction.detail}) -> ${prKey}`);
          return false;
        }
        await recordDequeued(data, prKey, `withdrawn: merge intent withdrawn (autoMerge=false) (${eviction.detail})`, now(), heldGeneration);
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
      if (pendingDep !== null) {
        // Only act into an OPEN `merge-evicted` subscription (PR #1137 review): `pr.merge` writes
        // `queued` BEFORE its job completes and the token reaches `wait-landed`. Dequeuing+flipping in
        // that window drops `merge-evicted` and strands the row at unscanned `merging`. Mirrors the
        // `deps-cleared` path's observed-open guard; unknown (transport) → retry next pass.
        if (rest) {
          const owner = pr.process_key != null ? String(pr.process_key) : "";
          if (owner === "") continue;
          if ((await messageSubscriptionOpen(rest.base, rest.headers, owner, "merge-evicted", prKey)) !== true) continue;
        }
        // Withdraw via the repo's landing protocol; publish only on confirmed removal / authoritative
        // absence. A refused or unconfirmed dequeue stays `queued` and retries next pass.
        const eviction = await evictFromLandingQueue({
          loadProtocol: () => loadMergeProtocolChecked(repo, token),
          dequeueNative: () => dequeuePr(repo, number, token),
          cancelAutoMerge: () => cancelPendingAutoMerge(repo, number, token),
          nativeMembership: () => nativeMergeArmed(repo, number, token),
          readComments: () => listIssueComments(repo, Number(number), token),
          postComment: async (body) => (await enqueueViaComment(repo, number, token, body)).ok,
          since: (await hasOutstandingQueueEntry(data, prKey, nativeArmProbeFor(prKey, token)))?.since,
        });
        if (eviction.kind !== "removed") {
          console.log(`[poller] queued PR awaits dequeue (dependency ${pendingDep} open; ${eviction.detail}) -> ${prKey}`);
          continue;
        }
        // Persist the withdrawal BEFORE publishing the wake-up (PR #1137 review): the re-armed worker
        // may re-enqueue first, and a `dequeued` row landing after its new `queued` row would falsely
        // clear the NEW entry. The entry is confirmed gone either way, so record it unconditionally.
        await recordDequeued(data, prKey, `withdrawn: dependency ${pendingDep} open (${eviction.detail})`, now(), observedGeneration);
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
        let reason = st.mergeStateStatus === "DIRTY" ? "conflict" : overdueNoEntry ? "no merge-queue entry past the bounded window" : "dropped from queue";
        // Issue #1391: a non-conflicting drop may be a merge-GROUP failure. Classify it (innocent
        // batch-mate / transient / deterministic skew / cycle cap) into the audit ledger BEFORE the
        // re-arm, so the waiting_merge pass routes a skew to a fix round instead of re-enqueueing.
        let unexplained = false;
        if (st.mergeStateStatus !== "DIRTY") {
          const skew = await classifyMergeGroupEviction(data, pr, st, token).catch((err) => {
            console.warn(`[poller] merge-group eviction classification ${prKey} (re-enqueues as before): ${err}`);
            return null;
          });
          if (skew !== null) reason = `merge group failed: ${skew.record.checks.join(", ")} — ${skew.decision}`;
          // Issue #1474 review: a confirmed absence with no merge-group failure behind it shares the
          // missing-entry recovery budget, so it can never re-arm (and reset the landing timer) forever.
          unexplained = !overdueNoEntry && unexplainedQueueAbsence(st, skew);
          if (unexplained && noEntryEvictionsExhausted(await data.table("merges", "id").find({ pr_key: prKey }))) {
            console.log(`[poller] queued PR absent from the queue, recovery budget exhausted — leaving it to the landing timeout -> ${prKey}`);
            continue;
          }
        }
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
          variables: {},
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

/** Issue #1391: read the failed merge group behind a queue drop and record the classified eviction
 * (see `app/mergeGroupSkew.ts`). Null when no merge-group failure is readable. */
/** Exported so the landed probe records a timer-won eviction through the SAME canonical path
 *  (deduplicated per merge group) before re-arming (issue #1391). */
export async function classifyMergeGroupEviction(data: DataLayer, pr: { repo: string; number: number | string; pr_key: string }, st: PrState, token: string) {
  const { repo, number, pr_key: prKey } = pr;
  const merges = data.table("merges", "id");
  const rows = await merges.find({ pr_key: prKey });
  const since = outstandingQueueEntry(rows)?.since ?? null;
  return await recordMergeGroupEviction(
    {
      lockKey: prKey,
      // Re-read inside the per-PR lock: the pre-lock snapshot may predate a concurrent insert.
      readRows: () => merges.find({ pr_key: prKey }),
      fetchFailures: (s) => fetchMergeGroupFailures(repo, number, s, token),
      prFiles: () => fetchPrFiles(repo, number, token, 30_000),
      // Issue #1474: the live trial-merge runner — this PR's head merged with the current base alone.
      trialMergeAlone: (checks, head) => fetchTrialMergeAlone(repo, number, checks, head, token),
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
  );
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
 *  so it is exempt — its own `landedWaitTimeout` backstop applies. */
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
 *  with no classified merge-group failure behind it. Such re-arms charge the SAME bounded
 *  {@link MAX_NO_ENTRY_EVICTIONS} budget as an overdue missing entry, in the poller and the landed probe. */
export function unexplainedQueueAbsence(st: Pick<PrState, "mergeQueueEntry" | "mergeStateStatus">, classification: unknown): boolean {
  return st.mergeQueueEntry === false && st.mergeStateStatus !== "DIRTY" && classification == null;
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
interface JobSearchItem {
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
  /** The owning process definition — identifies a compiled delivery-graph job (issue #1016). */
  processDefinitionId?: string;
}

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
async function pollAgentActivations(
  data: DataLayer,
  engineRest: EngineRest,
) {
  const base = engineRest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
  await pollAgentActivationsImpl(data, base, headers);
}

/** Testable core of {@link pollAgentActivations}: query the engine for every CREATED bounded-agent job
 * and upsert the activation ledger. Split out so tests can drive it with a stubbed `fetch`. */
export async function pollAgentActivationsImpl(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
) {
  // Page through EVERY matching open job: a single first-page read would, under fleet saturation, let
  // long-lived jobs occupy the page on every pass while later jobs time out with their activation never
  // recorded — exactly when the never-started/hung distinction matters most. Mirror the paging contract
  // the other engine sweeps use (`page: { from, limit }`, stop on a short page). (#881 review)
  const limit = 200;
  let from = 0;
  // Issue #1262: the open agent jobs this sweep sees also feed the capacity sampler (no extra call).
  const seen: CapacityJob[] = [];
  const liveJobKeys: string[] = [];
  let complete = false;
  let observationFailed = false;
  for (let guard = 0; guard < 1000; guard++) {
    let items: JobSearchItem[] = [];
    try {
      const res = await fetch(`${base}/jobs/search`, {
        method: "POST",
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
      if (!res.ok) return; // engine unhappy → keep the ledger as-is, retry next pass
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: JobSearchItem[] };
      items = body.items ?? [];
    } catch (err) {
      console.error(`[poller] agent-activation search: ${err}`);
      return;
    }
    for (const j of items) {
      const key = agentActivationLedgerKey(j);
      const pik = j.processInstanceKey ?? "";
      // Capacity (issue #1262) covers EVERY agent job, not only SLA-ledgered ones: a non-SLA agent
      // job (e.g. `senior:plan`) skips the SLA ledger but still records its attempt and is sampled.
      if (pik.length === 0 || (key == null && !isAgentJobType(j.type ?? ""))) continue;
      const worker = typeof j.worker === "string" && j.worker.length > 0 ? j.worker : null;
      const jobKey = typeof j.jobKey === "string" && j.jobKey.length > 0 ? j.jobKey : null;
      if (jobKey) liveJobKeys.push(jobKey);
      try {
        const stamp = now(); // per-observation, never a pass-start stamp
        if (key != null) {
          await recordAgentJobObservation(data, { processInstanceKey: pik, jobType: key, worker, jobKey, now: stamp });
        } else if (jobKey) {
          await recordAgentJobAttempt(data, { processInstanceKey: pik, jobType: j.type ?? "", worker, jobKey, now: stamp });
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
  if (complete && !observationFailed) sampleCapacity(data, seen, Date.now(), liveJobKeys);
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
 * hours into `capacity_hourly` and prune the raw samples and the activation ledger. Best-effort. */
export function sampleCapacity(
  data: DataLayer,
  jobs: readonly CapacityJob[],
  nowMs: number,
  liveJobKeys: readonly string[] = [],
): void {
  const db = typeof data.source === "function" ? data.source()?.db : undefined;
  if (!db) return;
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
    const state = deriveCapacityState(jobs, workers, { now: nowMs, baseTypes: AGENT_SLA_JOB_TYPES });
    recordCapacitySamples(db, state, new Date(nowMs).toISOString());
    const hour = Math.floor(nowMs / 3_600_000);
    // Advance the hour marker only after the rollup actually ran: a deferral (another transaction
    // open on the shared connection) or a throw retries on the next pass, not next hour.
    if (hour !== lastCapacityRollupHour && !rollupCapacity(db, nowMs).deferred) {
      pruneAgentActivationLedger(db, nowMs, liveJobKeys);
      lastCapacityRollupHour = hour;
    }
  } catch (err) {
    console.error(`[poller] capacity sample: ${err instanceof Error ? err.message : String(err)}`);
  }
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
async function pollJobActivation(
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
async function pollIncidents(
  data: DataLayer,
  engineRest: EngineRest,
  finish?: IncidentPrFinisher,
) {
  const base = engineRest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
  await pollIncidentsImpl(data, base, headers, finish);
}

/** Testable core of {@link pollIncidents}: given the normalised `base` URL and prepared auth
 * `headers`, reconcile every incident-watched record row (PRs and delivery-graph runs) against the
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
}

/** The PR half of {@link pollIncidentsImpl}: mirror the oldest ACTIVE incident of each live PR
 * instance onto the PR row's four incident columns. */
async function reconcilePrIncidents(
  data: DataLayer,
  base: string,
  headers: EngineHeaderSource,
  finish?: IncidentPrFinisher,
) {
  const all = await prsTracking(data).all();
  for (const pr of all) {
    // No live instance to inspect (never created, mid-transition, or terminal — the run has
    // finished or was given up, so its instance is gone) → make sure no stale incident lingers on
    // the row, then move on. ADR-0065: classify on the DERIVED terminal edge, not the base transient
    // — a PR terminated out-of-band keeps its base `status` frozen at `converging` but reads
    // `abandoned` on `derived_status`, so a base read would keep reconciling incidents against a dead
    // instance. Reuses the canonical `TERMINAL_STATUSES` so incident logic can't drift from the rest
    // of the status machine. Writes stay on the base `prs`.
    if (!pr.process_key || TERMINAL_STATUSES.includes(pr.derived_status)) {
      if (finish && hasPendingTerminalFinalization(pr)) {
        await retryPendingTerminalFinalization(data, finish.engine, pr, finish.token).catch((err) => {
          console.error(`[poller] incidents ${pr.pr_key}: finish pending retirement failed: ${err}`);
        });
      }
      await clearIncidentMirror(pr, (patch) => prs(data).update(pr.pr_key, patch));
      continue;
    }

    let active: IncidentSearchItem | null | undefined;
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
        await clearIncidentMirror(pr, (patch) => prs(data).update(pr.pr_key, patch));
        continue;
      }
    }

    await writeIncidentMirror(pr, active, (patch) => prs(data).update(pr.pr_key, patch));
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
  const all = await deliveryGraphRunsTracking(data).all();
  for (const run of all) {
    if (!run.process_key || terminal.includes(effectiveDeliveryRunStatus(run))) {
      await clearIncidentMirror(run, (patch) => deliveryGraphRuns(data).update(run.run_key, patch));
      continue;
    }

    let active: IncidentSearchItem | null | undefined;
    try {
      active = await fetchActiveIncident(base, headers, run.process_key);
    } catch (err) {
      console.error(`[poller] incidents ${run.run_key}: ${err}`);
      continue;
    }
    if (active === undefined) continue;

    await writeIncidentMirror(run, active, (patch) => deliveryGraphRuns(data).update(run.run_key, patch));
  }
}

/** Null all four incident columns when any is set (a terminal / instance-less record must not keep
 * a stale mirror). Shared by both reconcile halves so the clearing shape can never drift. */
async function clearIncidentMirror(
  row: IncidentMirror,
  update: (patch: IncidentMirror & { updated_at: string }) => Promise<unknown>,
) {
  if (row.incident_key || row.incident_type || row.incident_message || row.incident_since) {
    await update({ incident_key: null, incident_type: null, incident_message: null, incident_since: null, updated_at: now() });
  }
}

/** Write the mirrored incident onto the row — or clear it when `active` is null — updating (and
 * bumping `updated_at`) only on an actual change so a steady state doesn't churn the grid. */
async function writeIncidentMirror(
  row: IncidentMirror,
  active: IncidentSearchItem | null,
  update: (patch: IncidentMirror & { updated_at: string }) => Promise<unknown>,
) {
  const next: IncidentMirror = {
    incident_key: active?.incidentKey ?? null,
    incident_type: active?.errorType ?? null,
    incident_message: active?.errorMessage ?? null,
    incident_since: active?.creationTime ?? null,
  };
  if (
    next.incident_key !== (row.incident_key ?? null) ||
    next.incident_type !== (row.incident_type ?? null) ||
    next.incident_message !== (row.incident_message ?? null) ||
    next.incident_since !== (row.incident_since ?? null)
  ) {
    await update({ ...next, updated_at: now() });
  }
}

/** The `wave-merged` message name (`resources/processes/plan-fanout.bpmn`): the `wait-wave-merged`
 * catch event opens a subscription for it (correlated on `=planKey`) once the token arrives, and
 * the poller publishes it to release the next wave. Single source of truth for the string shared by
 * the publish and the subscription probe. */
const WAVE_MERGED_MESSAGE = "wave-merged";

/** The subset of a Camunda-8 `/v2/message-subscriptions/search` result item this app reads to tell
 * whether the plan-fanout instance is *currently parked* at `wait-wave-merged`. `messageName` is the
 * awaited message; `correlationKey` is the plan key the catch event binds; `messageSubscriptionState`
 * is `CREATED` while the subscription is open (waiting) and `CORRELATED`/`DELETED` once consumed. */
interface MessageSubscriptionSearchItem {
  processInstanceKey?: string | number | null;
  messageName?: string;
  correlationKey?: string | null;
  messageSubscriptionState?: string;
}

/** Is the plan-fanout instance `processKey` right now parked at `wait-wave-merged` with an OPEN
 * (`CREATED`) subscription correlated on `planKey`? Reads the engine's Camunda-8
 * `/v2/message-subscriptions/search` (the same raw-REST search surface `pollIncidents`/
 * `pollJobActivation` use). Returns `true` (open — safe to release), `false` (no open subscription —
 * the token is either upstream of the wait or has already passed through it), or `null` (transport
 * unhappy / unparseable body — "unknown", so the caller neither publishes nor acts on a guess and
 * simply retries next tick). This is the load-bearing check that makes the barrier level-triggered:
 * we only ever publish `wave-merged` into a subscription we've observed OPEN, so a signal can never
 * be dropped into the void (the #262 wedge) nor buffered to trip a *later* wave's barrier. */
async function waveMergedSubscriptionOpen(
  base: string,
  headers: EngineHeaderSource,
  processKey: string,
  planKey: string,
): Promise<boolean | null> {
  try {
    const res = await fetch(`${base}/message-subscriptions/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({
        filter: {
          processInstanceKey: processKey,
          messageName: WAVE_MERGED_MESSAGE,
          messageSubscriptionState: "CREATED",
        },
        page: { limit: 20 },
      }),
    });
    if (!res.ok) return null; // engine unhappy → "unknown", retry next pass
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: MessageSubscriptionSearchItem[] };
    // Re-filter defensively in case the engine ignores a filter field: an OPEN (`CREATED`)
    // subscription for the `wave-merged` message, correlated on THIS plan key, is the barrier we may
    // publish into. Every field must be PRESENT and match explicitly — we never default a
    // missing/null `messageName`, `correlationKey`, or `messageSubscriptionState` to its expected
    // value. Doing so would treat an unverifiable item as OPEN and re-introduce the exact #262
    // failure class (publishing into a subscription we never confirmed open, buffering a message that
    // trips a later wave's barrier). An item that omits a field is "unknown", so we simply don't
    // match it: a false negative only costs a retry next pass, whereas a false positive is a wedge.
    // State is compared case-insensitively so a future casing tweak can't silently drop the match.
    return (body.items ?? []).some(
      (it) =>
        it.messageName === WAVE_MERGED_MESSAGE &&
        it.correlationKey === planKey &&
        typeof it.messageSubscriptionState === "string" &&
        it.messageSubscriptionState.toUpperCase() === "CREATED",
    );
  } catch (err) {
    console.error(`[poller] wave-merged subscription ${planKey}: ${err}`);
    return null; // transport threw → "unknown", retry next pass
  }
}

/** Wave-merge barrier poll pass (issue #262). After `record-wave` hands off a wave that has a
 * successor, the plan-fanout instance eventually parks at the `wait-wave-merged` catch event and
 * `plans.gate_wave` records that wave's index. Here we reconcile, on EVERY pass and idempotently,
 * the external GitHub fact "every OPENED PR in that wave has MERGED" against the engine fact "is
 * there an OPEN `wait-wave-merged` subscription for this plan right now?", publishing `wave-merged`
 * (correlated on the plan key) to release the next wave's implementation whenever BOTH hold.
 *
 * This is deliberately LEVEL-triggered, not the old single-shot edge trigger. The gate is armed at
 * wave handoff — long before the token traverses `select-wave → trial-merge (a slow agent job) →
 * … → wait-wave-merged` and opens the subscription. If the wave's PRs merged while the token was
 * still upstream, the old code published its one `wave-merged` into NO open subscription (dropped)
 * AND cleared `gate_wave`, so it never republished and the epic wedged forever once the token
 * finally arrived (#262). We fix the class:
 *   • We publish ONLY when {@link waveMergedSubscriptionOpen} confirms the token is parked at the
 *     wait — never into the void — so a merged-before-arrival wave simply waits, and a later pass
 *     (once the token arrives) republishes and correlates.
 *   • We NEVER clear `gate_wave` here. `record-wave` owns its lifecycle (it re-arms it to the next
 *     wave, or clears it to `null` on the final wave), so a signal published into the void can't
 *     strand the gate, and double-advance is guarded by the open-subscription check — which, by the
 *     handoff ordering, always matches the wave whose wait is currently open — not by a premature
 *     clear. A wave whose tasks all ended `blocked`/`skipped` (no opened PR to wait on) has an empty
 *     merge-target set and so is treated as merged; `record-wave` advances it on the next pass. */
export async function pollWaveGatesImpl(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  base: string,
  headers: EngineHeaderSource,
) {
  for (const plan of await plans(data).all()) {
    const gateWave = plan.gate_wave;
    if (gateWave == null) continue;
    const planKey = plan.plan_key;
    try {
      let allMerged = true;
      const tasks = await planTasks(data).find({ plan_key: planKey });
      for (const prKey of waveMergeTargets(tasks, gateWave)) {
        const state = await classifyWaveTarget(data, prKey, token);
        if (state === "closed") {
          // Self-heal (#352): a wave-target PR closed on GitHub WITHOUT merging (abandoned /
          // superseded / perpetually conflicting) can never reach `merged`, so it must NOT keep the
          // barrier armed forever. Retire it through the canonical abandon writer — flipping the
          // `plan_tasks` row terminal so it drops out of `waveMergeTargets` and the epic read model —
          // and treat it as non-blocking: the wave completes on its surviving merged members. This is
          // the wave-gate reach of the SAME abandon path the merge stage uses for a closed member.
          await abandonClosedPr(
            data,
            prKey,
            "wave-target PR was closed on GitHub without merging — reconciling terminal so the wave gate can advance",
          );
          console.log(`[poller] wave-target closed without merging -> ${prKey}`);
          continue;
        }
        if (state === "pending") {
          allMerged = false;
          break;
        }
      }
      if (!allMerged) continue; // wave not landed yet → leave the gate armed, retry next pass
      // The wave has landed on GitHub. Release the barrier ONLY if the token is actually parked at
      // `wait-wave-merged` (an OPEN subscription for this plan): otherwise publishing would be a
      // silent no-op that the old code paired with a gate clear — the edge-triggered wedge (#262).
      if (!plan.process_key) continue; // no instance key to correlate against yet
      const open = await waveMergedSubscriptionOpen(base, headers, plan.process_key, planKey);
      if (open !== true) continue; // not parked here yet / already released / unknown → NEVER clear the gate; retry next pass
      await engine.publishMessage({ name: WAVE_MERGED_MESSAGE, correlationKey: planKey, variables: {} });
      console.log(`[poller] wave ${gateWave} merged -> ${planKey}`);
    } catch (err) {
      console.error(`[poller] wave-gate ${planKey}: ${err}`);
    }
  }
}

/** The readiness-gate process id (`resources/processes/readiness-gate.bpmn`) the capability reconciler
 * starts one instance of per unresolved need — the durable, bounded, resumable wait that escalates to
 * an operator if the capability never ships (#258). Single source of truth for the string. */
const READINESS_GATE_PROCESS_ID = "readiness-gate";

/** Generic sibling of {@link waveMergedSubscriptionOpen}: is `processKey` right now parked at a catch
 * event with an OPEN (`CREATED`) subscription for `messageName` correlated on `correlationKey`? The
 * capability barrier (`wait-caps-resolved`) uses this to stay level-triggered exactly like the
 * wave-merge barrier — we publish `caps-resolved` ONLY into a subscription we've observed open, so a
 * signal is never dropped into the void nor buffered to trip a later task's barrier. Returns `true`
 * (open — safe to release), `false` (no open subscription), or `null` (transport unhappy / unparseable
 * — "unknown", retry next pass). Every field must be present and match explicitly (an item omitting a
 * field is "unknown", not a match) — a false negative only costs a retry, a false positive is a wedge.
 *
 * Unlike the wave-merge barrier (one subscription per plan, correlated on `planKey`), the capability
 * barrier opens ONE subscription PER TASK (each on its own `<planKey>:<taskId>` key), so a single
 * plan-fanout instance can have MANY `caps-resolved` subscriptions open at once. We therefore scope the
 * search server-side by `correlationKey` too — filtering only on process + message could return a page
 * of sibling tasks' subscriptions that overflows the page limit and omits THIS task's, a false negative
 * that wedges the gate forever. The client-side re-filter below is retained defensively. */
export async function messageSubscriptionOpen(
  base: string,
  headers: EngineHeaderSource,
  /** Scope to one instance; `null` searches every instance (the correlation key alone identifies it). */
  processKey: string | null,
  messageName: string,
  correlationKey: string,
): Promise<boolean | null> {
  try {
    const res = await fetch(`${base}/message-subscriptions/search`, {
      method: "POST",
      headers: await resolveEngineHeaders(headers),
      body: JSON.stringify({
        filter: { ...(processKey != null ? { processInstanceKey: processKey } : {}), messageName, correlationKey, messageSubscriptionState: "CREATED" },
        page: { limit: 50 },
      }),
    });
    if (!res.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const body = (await res.json()) as { items?: MessageSubscriptionSearchItem[] };
    return (body.items ?? []).some(
      (it) =>
        it.messageName === messageName &&
        it.correlationKey === correlationKey &&
        typeof it.messageSubscriptionState === "string" &&
        it.messageSubscriptionState.toUpperCase() === "CREATED",
    );
  } catch (err) {
    console.error(`[poller] caps-resolved subscription ${correlationKey}: ${err}`);
    return null;
  }
}

/** The gate timeout (ISO-8601) seeded onto every capability readiness-gate. A capability need carries
 * no per-probe poll policy, so the bound is always the env/default (`NANO_READINESS_POLL_TIMEOUT`,
 * else 30m) — derived from readiness.ts's ONE place so it can't drift from the worker's local budget. */
function capabilityGateTimeout(env: Record<string, string | undefined>): string {
  return readinessTimeout({ kind: "capability", target: "" } satisfies ReadinessProbe, env);
}

function capabilityGatePollEvery(env: Record<string, string | undefined>): string {
  return readinessPollEvery({ kind: "capability", target: "" } satisfies ReadinessProbe, env);
}

/** Capability-edge reconcile pass (issue #289). The host half of the "consumer readiness edge":
 * plan-fanout's per-task fan-out parks at the `wait-caps-resolved` message barrier for any task that
 * declared cross-repo capability `needs` (049_plan_task_needs.sql). Here we reconcile, on EVERY pass
 * and idempotently, each such parked task against the external fact "has every one of its needed
 * capabilities shipped as a published `pkg@version`?", publishing `caps-resolved` (correlated on the
 * per-task barrier key) with the late-bound resolved-dependencies brief to release the agent whenever
 * ALL its needs resolve.
 *
 * The bounded/durable/resumable WAIT is NOT re-implemented here — it lives in the EXISTING
 * `readiness-gate` process (#258), which we start exactly once per need (recording its instance key on
 * `capability_gates.process_key`) so a capability that never ships escalates to an operator instead of
 * wedging the epic. This pass only (a) starts those gates and (b) performs a single DETERMINISTIC
 * provenance lookup per unresolved need (`probeOnce`, the gate's OWN matcher, reused verbatim — never a
 * second poll loop) to capture the resolved `pkg@version` for the late-bind. All state is durable in
 * `capability_gates`, so a host restart re-derives the picture from the DB: it never re-starts a gate,
 * never re-probes a resolved need, and — being level-triggered on the open subscription — never
 * re-publishes into a released barrier.
 *
 * Concurrency correctness (issue #289 §4, inherited from #274): an unrelated upstream release during
 * the wait does NOT resolve the edge (the provenance predicate matches only the capability-bearing
 * version) and does NOT spin an agent (this pass uses the deterministic lookup only — the gated
 * empirical `verifyCommand` fallback lives solely in the gate's worker, never here, so it can never
 * fire per unrelated release). */
export async function pollCapabilityGatesImpl(
  data: DataLayer,
  engine: EngineClient,
  base: string,
  headers: EngineHeaderSource,
  exec: ProbeExec = defaultProbeExec(),
  env: Record<string, string | undefined> = process.env,
) {
  const gateTable = capabilityGates(data);
  const probeTimeout = capabilityGateTimeout(env);
  const probePollEvery = capabilityGatePollEvery(env);
  for (const plan of await plans(data).all()) {
    const planKey = plan.plan_key;
    const processKey = plan.process_key;
    if (!processKey) continue; // no instance key to correlate the barrier against yet
    const needRows = await planTaskNeeds(data).find({ plan_key: planKey });
    if (needRows.length === 0) continue;
    // Group needs by consuming task — a task's barrier releases ONCE, fanning in ALL its needs.
    const needsByTask = new Map<string, CapabilityNeed[]>();
    for (const n of needRows) {
      const list = needsByTask.get(n.task_id) ?? [];
      list.push({
        capabilityRef: n.capability_ref,
        package: n.package,
        ...(n.verify_command ? { verifyCommand: n.verify_command } : {}),
      });
      needsByTask.set(n.task_id, list);
    }
    for (const [taskId, needs] of needsByTask) {
      const barrierKey = capabilityTaskBarrierKey(planKey, taskId);
      try {
        // Only reconcile a task whose fan-out is actually parked at `wait-caps-resolved` (an OPEN
        // subscription): otherwise publishing would be a signal into the void (the #262 wedge class).
        const open = await messageSubscriptionOpen(base, headers, processKey, CAPS_RESOLVED_MESSAGE, barrierKey);
        if (open !== true) continue; // not parked here yet / already released / unknown → retry next pass

        const resolved: ResolvedCapability[] = [];
        let allResolved = true;
        for (const need of needs) {
          const gateKey = capabilityGateKey(planKey, taskId, need.capabilityRef, need.package);
          let row = await gateTable.findOne({ gate_key: gateKey });

          // Shape the need into the readiness-gate's probe input. A handle that names no owner/repo
          // releases source is un-pollable — record it so the operator sees the wedge, and treat the
          // need as unresolved (it can only clear once the handle is corrected on a re-plan).
          let probeInput: ReturnType<typeof capabilityNeedToProbeInput>;
          try {
            probeInput = capabilityNeedToProbeInput(need, { planKey, taskId, probeTimeout, probePollEvery });
          } catch (err) {
            if (err instanceof UnresolvableCapabilityRefError) {
              if (!row) {
                await gateTable.insert({
                  gate_key: gateKey,
                  plan_key: planKey,
                  task_id: taskId,
                  capability_ref: need.capabilityRef,
                  package: need.package,
                  status: "pending",
                  resolved_artifact: null,
                  process_key: null,
                  created_at: now(),
                  updated_at: now(),
                });
              }
              console.error(`[poller] capability-gate ${gateKey}: ${err.message}`);
              allResolved = false;
              continue;
            }
            throw err;
          }

          // First sighting: record the gate row so we start it exactly once and survive a restart.
          if (!row) {
            await gateTable.insert({
              gate_key: gateKey,
              plan_key: planKey,
              task_id: taskId,
              capability_ref: need.capabilityRef,
              package: need.package,
              status: "pending",
              resolved_artifact: null,
              process_key: null,
              created_at: now(),
              updated_at: now(),
            });
            row = await gateTable.findOne({ gate_key: gateKey });
          }

          // Start the EXISTING durable readiness-gate exactly once (bounded wait + operator escalation
          // if the capability never ships). Idempotent: guarded on `process_key`, so a restart never
          // double-starts. A start failure is non-fatal — we retry the start next pass.
          if (row && !row.process_key) {
            try {
              const { processInstanceKey } = await engine.createInstance({
                processDefinitionId: READINESS_GATE_PROCESS_ID,
                variables: {
                  gateKey: probeInput.gateKey,
                  probeTimeout: probeInput.probeTimeout,
                  probePollEvery: probeInput.probePollEvery,
                  onTimeout: probeInput.onTimeout,
                  probe: probeInput.probe,
                },
              });
              await gateTable.update(gateKey, { process_key: processInstanceKey, updated_at: now() });
              row.process_key = processInstanceKey;
            } catch (err) {
              console.error(`[poller] capability-gate ${gateKey} start: ${err}`);
            }
          }

          // Already resolved on an earlier pass → reuse the pinned artifact (never re-probe).
          if (row && row.status === "resolved" && row.resolved_artifact) {
            resolved.push({ capabilityRef: need.capabilityRef, resolvedArtifact: row.resolved_artifact });
            continue;
          }

          // One deterministic provenance lookup (NOT a wait loop): has the capability shipped?
          // Catch per need (issue #1141 review): a permanent ProbeUnobservableError on one need must
          // not skip reconciling (gate start + probe) the remaining needs of this task.
          let result: Awaited<ReturnType<typeof probeOnce>>;
          try {
            result = await probeOnce(probeInput.probe, exec, env);
          } catch (err) {
            console.error(`[poller] capability-gate ${gateKey} probe: ${err}`);
            allResolved = false;
            continue;
          }
          const artifact = result.bind?.resolvedArtifact;
          if (result.ready && artifact) {
            await gateTable.update(gateKey, { status: "resolved", resolved_artifact: artifact, updated_at: now() });
            resolved.push({ capabilityRef: need.capabilityRef, resolvedArtifact: artifact });
          } else {
            allResolved = false;
          }
        }

        // Fan-in: release the task ONLY when every need resolved. The brief pins each
        // `capabilityRef → pkg@version` into the agent's prompt (late-bind, issue #289 §3).
        if (allResolved && resolved.length === needs.length) {
          const resolvedDepsBrief = renderResolvedDepsBrief(resolved);
          await engine.publishMessage({
            name: CAPS_RESOLVED_MESSAGE,
            correlationKey: barrierKey,
            variables: { resolvedDepsBrief },
          });
          console.log(`[poller] capabilities resolved -> ${barrierKey} (${resolved.length})`);
        }
      } catch (err) {
        console.error(`[poller] capability-gate ${barrierKey}: ${err}`);
      }
    }
  }
}

/** Sentinel status fed to `deriveDelivery` for a `plan_tasks.pr_key` whose `pull_requests` row is
 * missing (DB desync). It is deliberately non-terminal and not `merged`, so a dangling PR counts as
 * in-flight — never a false-positive `landed` from a silently-dropped slice. */
const MISSING_PR_STATUS = "missing";

/** Grace period before a `pr_key` whose `pull_requests` row is missing AND whose PR cannot be found on
 * GitHub is declared failed (issue #1089). Measured from the referencing row's `updated_at`. */
export const MISSING_PR_GRACE_MS = 60 * 60 * 1000;

/** What GitHub says about a PR whose `pull_requests` row is missing: a settled terminal, still `open`,
 * definitively `not_found`, or `null` when the lookup could not answer (transport hiccup / no token) —
 * an unknown answer never advances the grace clock into a failure verdict on its own. */
export type MissingPrLookup = "merged" | "closed" | "open" | "not_found" | null;

/** Classify a failed PR lookup (issue #1089). Only a PR-LEVEL miss is a definitive `not_found`:
 * gh's GraphQL "Could not resolve to a PullRequest" (the repository resolved, the number did not). A
 * repo-level "Could not resolve to a Repository", auth/permission errors, rate limits, 5xx and transport
 * failures are all UNKNOWN (`null`) — a token without access to a private repo also sees those, and
 * failing a healthy run on them would be fail-open. A token-mode 404 is ambiguous on its own (GitHub
 * masks a denied PR read as 404) and is classified by the caller only after confirming the token can
 * read the repo's PULL REQUESTS — repo metadata visibility alone does not prove PR access. */
export function classifyMissingPrError(err: unknown): "not_found" | null {
  const msg = err instanceof Error ? err.message : String(err);
  return /could not resolve to a pullrequest/i.test(msg) ? "not_found" : null;
}

/** Pure: classify a state-only PR read through the ONE canonical merge predicate
 * ({@link isConfirmedMerged}) — shared by both `lookupMissingPr` transports (issue #1222). */
export function classifyPrLookup(view: { state?: string | null; mergedAt?: string | null }): MissingPrLookup {
  const state = String(view.state ?? "").toUpperCase();
  if (isConfirmedMerged(view)) return "merged";
  // Any partial/contradictory merge signal (MERGED without mergedAt, mergedAt on an OPEN/CLOSED PR) or
  // an unrecognised state is UNKNOWN — never "merged" (a false landing) nor "open" (a false retraction).
  if (isAmbiguousMergeSignal(view)) return null;
  if (state === "CLOSED") return "closed";
  if (state === "OPEN") return "open";
  return null;
}

/** Default GitHub lookup for {@link reconcileMissingPrRows}: a LIGHTWEIGHT state-only read (`state`,
 * `mergedAt`) — never the full `fetchPrState` (rollup enrichment + thread GraphQL), since this runs per
 * missing key per pass. A token-mode 404 counts as `not_found` only when the SAME token can read the
 * repo's pull-request API (`GET /repos/{repo}/pulls`) — repo metadata visibility is not enough, since a
 * fine-grained PAT / App token can read metadata while PR reads are denied with a masked 404; otherwise (and on any other failure) the answer is unknown (`null`). */
export async function lookupMissingPr(
  repo: string,
  number: number,
  token: string,
  timeoutMs: number = MISSING_PR_LOOKUP_TIMEOUT_MS,
): Promise<MissingPrLookup> {
  try {
    if (await useGh()) {
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const j = JSON.parse(await runGh(["pr", "view", String(number), "--repo", repo, "--json", "state,mergedAt"], { site: "service.lookup-missing-pr",
          timeoutMs,
        })) as {
        state?: string;
        mergedAt?: string | null;
      };
      return classifyPrLookup({ state: j.state, mergedAt: j.mergedAt });
    }
    if (!token) return null;
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
    // ONE deadline bounds the whole token-mode lookup (both requests and the body read).
    const signal = AbortSignal.timeout(timeoutMs);
    const r = await githubFetch(`https://api.github.com/repos/${repo}/pulls/${number}`, { site: "service.lookup-missing-pr", headers, signal });
    if (r.status === 404) {
      const probe = await githubFetch(`https://api.github.com/repos/${repo}/pulls?state=all&per_page=1`, { site: "service.lookup-missing-pr", headers, signal });
      return probe.ok ? "not_found" : null;
    }
    if (!r.ok) return null;
    // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
    const j = (await r.json()) as { merged?: boolean; merged_at?: string | null; state?: string };
    // REST: `merged` true ⇒ normalise to gh's MERGED; `merged` contradicting `state`/`merged_at` → unknown.
    if (j.merged === true && (j.state ?? "").toLowerCase() !== "closed") return null;
    return classifyPrLookup({ state: j.merged === true ? "MERGED" : j.state, mergedAt: j.merged_at ?? null });
  } catch (err) {
    return classifyMissingPrError(err);
  }
}

/** Minimum interval between GitHub lookups for the SAME missing key (issue #1089): an `open`/unknown key
 * is otherwise re-queried every poll pass forever. */
export const MISSING_PR_RECHECK_MS = 5 * 60 * 1000;
/** Hard deadline for ONE missing-PR lookup, across both transports (issue #1089): the lookup is awaited
 * by the self-scheduling poll loop, so an unbounded `gh`/HTTP call would stall every later pass. A
 * timeout is an UNKNOWN answer (`null`). */
export const MISSING_PR_LOOKUP_TIMEOUT_MS = 15 * 1000;
const missingPrLastChecked = new Map<string, number>();
/** PR keys the reconciler last saw DEFINITIVELY `not_found` on GitHub (issue #1089). `pollFeatureDelivery`
 * edge (1) must NOT re-enroll such a key: `submitPr` would insert a `converging` row for a PR that does not
 * exist, the key would then read as "known", and the grace-expiry verdict could never fail the run. Any
 * other answer (or a terminal write) clears the key. */
const missingPrNotFound = new Set<string>();
/** PR keys whose LAST missing-PR lookup was UNKNOWN (`null`: outage, no token, timeout). Edge (1) must not
 * re-enroll these either: enrolling during an outage inserts a `converging` row whose key then reads as
 * "known", so a PR that turns out not to exist could never reach the grace-expiry verdict. Re-enrollment
 * waits for GitHub to POSITIVELY answer (issue #1089). */
const missingPrUnverified = new Set<string>();

/** Insert a TERMINAL `pull_requests` row for a PR the app lost track of, so every reader (epic delivery,
 * feature rollup, run waiters) sees a settled state. `merged` lands; anything else is `abandoned` (the
 * resolved-not-landed terminal shared by both the delivery and PR terminal sets) with the reason on
 * `outcome`. Lost a race with a concurrent writer → the row exists, which is the goal. */
async function writeTerminalPrRow(
  data: DataLayer,
  prKey: string,
  status: "merged" | "abandoned",
  reason: string,
  rootRequestKey: string | null,
) {
  const parsed = parsePr(prKey);
  if (!parsed) return;
  // Serialize with `submitPr` on the SAME per-PR lock: a concurrent enrollment (e.g. converge-feature
  // calling submitPr mid-handoff) read "no row" and is awaiting metadata before its insert; without the
  // lock this terminal insert lands in that window and the submit's insert fails on the primary key.
  // Under the lock, whichever writer runs second re-reads the row and sees it.
  await withPrSubmitLock(prKey, () =>
    writeTerminalPrRowLocked(data, prKey, parsed, status, reason, rootRequestKey ?? prKey),
  );
}

async function writeTerminalPrRowLocked(
  data: DataLayer,
  prKey: string,
  parsed: ParsedPr,
  status: "merged" | "abandoned",
  reason: string,
  rootRequestKey: string,
) {
  const table = prs(data);
  if (await table.get(prKey)) return;
  const ts = now();
  try {
    await table.insert({
      pr_key: prKey,
      repo: parsed.repo,
      number: parsed.number,
      url: canonicalPrUrl(parsed.repo, parsed.number),
      status,
      outcome: reason,
      current_round: 0,
      abandon_token: mintAbandonToken(),
      merged_at: status === "merged" ? ts : null,
      // Same origin root `submitPr` / migration 037 persist (feature, else epic, else self-rooted), so
      // a recovered PR still appears in its lineage thread's drill-down.
      root_request_key: rootRequestKey,
      created_at: ts,
      updated_at: ts,
    });
  } catch (err) {
    if (await table.get(prKey)) return;
    throw err;
  }
}

/** Liveness reconcile for a MISSING `pull_requests` row (issue #1089). A `pr_key` referenced by a `done`
 * epic's slice or by a converging / mid-handoff feature run with no PR row would otherwise keep that run
 * non-terminal FOREVER (the `MISSING_PR_STATUS` in-flight sentinel; the feature's `PR record missing`),
 * hanging every run waiter. For each such key, ask GitHub:
 *   • merged → write a `merged` row; closed → write an `abandoned` row (reason `closed on GitHub`);
 *   • open / unknown → leave it (in flight is the truth; feature edge (1) re-enrolls it);
 *   • not found past {@link MISSING_PR_GRACE_MS} (since the referencing row's `updated_at`) → the slice
 *     gets an `abandoned` row with a reason, and the feature run is marked `failed` with that reason.
 * Idempotent and best-effort per key; never throws. */
export async function reconcileMissingPrRows(
  data: DataLayer,
  token: string,
  opts: {
    lookup?: (repo: string, number: number, token: string) => Promise<MissingPrLookup>;
    nowMs?: number;
    lastChecked?: Map<string, number>;
    notFound?: Set<string>;
    unverified?: Set<string>;
    /** When supplied, a recovered `merged` row runs the SAME idempotent merged-completion hook
     * (`maybeStartRetro`) as `retireTerminalReviewWait`, so a recovered last slice still starts its
     * epic's automatic retrospective. */
    engine?: EngineClient;
  } = {},
): Promise<void> {
  const lookup = opts.lookup ?? lookupMissingPr;
  const nowMs = opts.nowMs ?? Date.now();
  const lastChecked = opts.lastChecked ?? missingPrLastChecked;
  const notFound = opts.notFound ?? missingPrNotFound;
  const unverified = opts.unverified ?? missingPrUnverified;
  const known = new Set((await prs(data).all()).map((r) => r.pr_key));
  // pr_key → the newest referencing timestamp, plus the feature runs referencing it.
  // Each feature carries the incarnation we OBSERVED (process_key + status) for the guarded CAS fold.
  type FeatureRef = {
    featureKey: string;
    processKey: string | null;
    status: FeatureRunStatus;
    updatedAt: string;
  };
  // `featureRoot`/`planRoot`: the origin keys for the recovered row's `root_request_key` (feature first,
  // then epic, else self-rooted — the migration-037 precedence).
  const refs = new Map<
    string,
    { since: number; features: FeatureRef[]; featureRoot: string | null; planRoot: string | null }
  >();
  const note = (prKey: string, at: string | null | undefined, feature?: FeatureRef, planKey?: string) => {
    if (known.has(prKey)) return;
    const t = Date.parse(at ?? "");
    const e = refs.get(prKey) ?? {
      since: Number.isFinite(t) ? t : nowMs,
      features: [],
      featureRoot: null,
      planRoot: null,
    };
    if (Number.isFinite(t)) e.since = Math.max(e.since, t);
    if (feature) {
      e.features.push(feature);
      e.featureRoot ??= feature.featureKey;
    }
    if (planKey) e.planRoot ??= planKey;
    refs.set(prKey, e);
  };
  // One task read per pass (not one per done epic — that grows with settled history), filtered to
  // done epics' slices. Skip the read entirely when no epic is done.
  const donePlanKeys = new Set((await plans(data).find({ status: "done" })).map((p) => p.plan_key));
  if (donePlanKeys.size > 0) {
    for (const t of await planTasks(data).all()) {
      if (t.pr_key && donePlanKeys.has(t.plan_key)) note(t.pr_key, t.updated_at ?? t.created_at, undefined, t.plan_key);
    }
  }
  for (const status of ["converging", "opened"] as const) {
    for (const run of await featureRuns(data).find({ status })) {
      if (!run.pr_key) continue;
      if (status === "opened" && run.converge !== 1) continue;
      note(run.pr_key, run.updated_at ?? run.created_at, {
        featureKey: run.feature_key,
        processKey: run.process_key,
        status,
        updatedAt: run.updated_at,
      });
    }
  }
  // Drop stale verdicts for keys that are now tracked (or no longer referenced). Only after EVERY
  // reference (done-epic slices AND feature runs) is noted, or a throttled pass wipes live verdicts.
  for (const k of notFound) if (!refs.has(k)) notFound.delete(k);
  for (const k of unverified) if (!refs.has(k)) unverified.delete(k);
  for (const [prKey, ref] of refs) {
    try {
      const parsed = parsePr(prKey);
      if (!parsed) continue;
      const last = lastChecked.get(prKey);
      if (last !== undefined && nowMs - last < MISSING_PR_RECHECK_MS) continue;
      lastChecked.set(prKey, nowMs);
      const found = await lookup(parsed.repo, parsed.number, token);
      if (found === "not_found") notFound.add(prKey);
      else if (found !== null) notFound.delete(prKey);
      if (found === null) unverified.add(prKey);
      else unverified.delete(prKey);
      const root = ref.featureRoot ?? ref.planRoot;
      if (found === "merged" || found === "closed") lastChecked.delete(prKey);
      if (found === "merged") {
        await writeTerminalPrRow(data, prKey, "merged", RECOVERED_MERGED_OUTCOME, root);
      } else if (found === "closed") {
        await writeTerminalPrRow(data, prKey, "abandoned", "closed on GitHub (PR row was missing)", root);
      } else if (found === "not_found" && nowMs - ref.since >= MISSING_PR_GRACE_MS) {
        const reason = `PR ${prKey} not found on GitHub after ${MISSING_PR_GRACE_MS / 60000}m grace`;
        await writeTerminalPrRow(data, prKey, "abandoned", reason, root);
        // Referencing feature runs (keyed AND keyless) are folded `failed` by the idempotent sweep below,
        // which re-derives the fold from this PERSISTED row — so a crash after this write is recovered.
        lastChecked.delete(prKey);
        notFound.delete(prKey);
        unverified.delete(prKey);
        console.warn(`[poller] missing PR row: ${reason}`);
      }
    } catch (err) {
      console.error(`[poller] missing PR row ${prKey}: ${err}`);
    }
  }
  await sweepRecoveredPrRows(data, opts.engine);
}

/** `outcome` of a `merged` row this reconciler recovered (its retro hook is re-driven by the sweep). */
const RECOVERED_MERGED_OUTCOME = "merged on GitHub (PR row was missing)";

/** Idempotent follow-up to {@link reconcileMissingPrRows} (issue #1089): the terminal PR row is written
 * BEFORE the referencing keyless feature run is folded, and once the row exists the key is "known" and
 * never re-scanned. A failure or restart between the two writes would strand the run forever, so every
 * pass re-derives the fold from the PERSISTED row rather than from the in-pass lookup:
 *   • a KEYLESS converging / opened+converge run whose PR row is `merged`/`abandoned` is folded
 *     (`merged` → merged; a grace-expiry `abandoned` → failed with that reason; else → closed);
 *   • a KEYED run on a grace-expiry `abandoned` row is folded `failed` with that reason (guarded CAS);
 *   • a recovered `merged` slice of a done epic whose retro is unclaimed re-runs the fire-once `maybeStartRetro`, so a retro start
 *     that failed on the recovery pass is retried. Best-effort per row; never throws. */
async function sweepRecoveredPrRows(data: DataLayer, engine: EngineClient | undefined): Promise<void> {
  try {
    const rows = new Map((await prsTracking(data).all()).map((r) => [r.pr_key, r]));
    for (const status of ["converging", "opened"] as const) {
      for (const run of await featureRuns(data).find({ status })) {
        if (!run.pr_key) continue;
        if (status === "opened" && run.converge !== 1) continue;
        const row = rows.get(run.pr_key);
        const st = row?.derived_status;
        if (!row || (st !== "merged" && st !== ABANDONED_STATUS)) continue;
        try {
          const outcome = row.outcome ?? "";
          const missing = st === ABANDONED_STATUS && /^PR .* not found on GitHub/.test(outcome);
          if (run.process_key) {
            // A KEYED run is otherwise settled by delivery polling, which cannot know the PR went
            // missing — so only the grace-expiry `failed` verdict is replayed here (guarded CAS, #808).
            if (missing) await foldCompletedFeatureRun(data, run.feature_key, run.process_key, "failed", outcome, status);
            continue;
          }
          const { status: to, label } = missing
            ? { status: "failed", label: outcome }
            : deriveFeatureDelivery(st === "merged" ? "merged" : "closed");
          await foldKeylessFeatureRun(
            data,
            run.feature_key,
            { prKey: run.pr_key, status, updatedAt: run.updated_at },
            to,
            label,
          );
        } catch (err) {
          console.error(`[poller] keyless feature ${run.feature_key} fold: ${err}`);
        }
      }
    }
    if (!engine) return;
    const recovered = [...rows.values()].filter((r) => r.derived_status === "merged" && r.outcome === RECOVERED_MERGED_OUTCOME);
    if (recovered.length === 0) return;
    // Only done epics whose retro is still unclaimed: a started retro drops out, so this work is bounded
    // by pending retros, not by settled history. One hook call per plan (not per recovered slice).
    const pendingPlanKeys = new Set(
      (await plans(data).find({ status: "done" })).filter((p) => !p.retro_started_at).map((p) => p.plan_key),
    );
    if (pendingPlanKeys.size === 0) return;
    const recoveredKeys = new Set(recovered.map((r) => r.pr_key));
    const slicePerPlan = new Map<string, string>();
    for (const t of await planTasks(data).all()) {
      if (t.pr_key && pendingPlanKeys.has(t.plan_key) && recoveredKeys.has(t.pr_key) && !slicePerPlan.has(t.plan_key)) {
        slicePerPlan.set(t.plan_key, t.pr_key);
      }
    }
    // Fire-once (plan.retro_started_at guard) and never throws — mirrors retireTerminalReviewWait.
    for (const prKey of slicePerPlan.values()) await maybeStartRetro(data, engine, prKey);
  } catch (err) {
    console.error(`[poller] recovered PR row sweep: ${err}`);
  }
}

/** Recompute an epic's derived `delivery` signal at READ TIME (epic #412) from the SAME pure
 * `deriveDelivery` the `plan_delivery` VIEW encodes — by joining each slice `plan_tasks.pr_key` →
 * `pull_requests.status` (a dangling `pr_key` counts as in-flight, never false-`landed`). The
 * `plans.delivery` column was RETIRED, so the pollers that still need the signal derive it here
 * rather than reading a denormalised column. Non-`done` plans short-circuit to `null` (the view's
 * behaviour) without the per-plan task join. `statusByPrKey` is an optional once-per-pass PR-status
 * map (the pollers preload it to avoid an N+1); when omitted (a one-off caller like the
 * acknowledge-epic op) it loads only THIS plan's slice PRs on demand — never the whole table. */
export async function derivePlanDelivery(
  data: DataLayer,
  plan: Plan,
  statusByPrKey?: Map<string, string>,
): Promise<string | null> {
  if (plan.status !== "done") return null;
  const tasks = await planTasks(data).find({ plan_key: plan.plan_key });
  const prStatuses: string[] = [];
  for (const t of tasks) {
    if (!t.pr_key) continue;
    let status = statusByPrKey?.get(t.pr_key);
    if (status === undefined && !statusByPrKey) {
      // On-demand caller: fetch just this slice's PR row rather than loading the whole table.
      // Read the ADR-0065 derived edge so an out-of-band-terminated slice reads `abandoned`.
      status = (await prsTracking(data).get(t.pr_key))?.derived_status;
    }
    prStatuses.push(status ?? MISSING_PR_STATUS);
  }
  return deriveDelivery(plan.status, prStatuses).delivery;
}

/** Idempotent read-model pass (issue #292 slice S4): project each DEPENDENT epic's inter-epic gate
 * state onto its `plans` row so the epic index/detail views can show — as flat columns — which
 * producer/package a parked dependent is blocked on, its poll cadence + escalation deadline, and the
 * bound `pkg@version` once green. Mirrors `pollDelivery`: joins each plan against its inbound
 * `plan_deps` edges (the S1 read API) and stamps the pure `deriveWaitGate` (app/waitGate.ts) result,
 * writing only when the projection actually changes so a steady-state pass is a no-op. Read-only over
 * the state S1–S3 produce — it NEVER touches admission, scheduling, or `plan.status`.
 *
 * A ROOT epic (no inbound edge) derives `{ null, null }` — no wait-gate; any stale projection left by
 * a prior edge (e.g. an edge later removed) is cleared defensively so the read model never keeps a
 * phantom gate. */
export async function pollWaitGate(data: DataLayer) {
  // Preload every plan_tasks row once per pass and group by plan_key, so deriving each plan's
  // fanned-out signal below is a map lookup rather than a per-plan `planTasks(data).find` (avoids
  // an N+1 that would double this pass's DB work alongside the per-plan `inboundPlanDeps` lookup).
  const wavesByPlanKey = new Map<string, number[]>();
  for (const t of await planTasks(data).all()) {
    if (t.wave == null) continue;
    const list = wavesByPlanKey.get(t.plan_key) ?? [];
    list.push(t.wave);
    wavesByPlanKey.set(t.plan_key, list);
  }
  for (const plan of await plans(data).all()) {
    try {
      const edges = await inboundPlanDeps(data, plan.plan_key);
      // `plans.current_wave` was retired (epic #412); `deriveWaitGate` only consumes its
      // NULL-ness (proof the epic's fan-out began). Derive that at read time: an epic has fanned out
      // iff it has ≥1 levelized `plan_tasks` row (a wave assigned). The value's magnitude is never
      // surfaced here — the epic index/detail read the display `current_wave` off the
      // `plan_wave_label`/`plan_read_model` VIEWs — so any non-null (the frontier's min wave) is
      // faithful for the gate's "has this epic ever fanned out?" test.
      const assignedWaves = wavesByPlanKey.get(plan.plan_key) ?? [];
      const current_wave = assignedWaves.length > 0 ? Math.min(...assignedWaves) : null;
      const { wait_gate, wait_gate_label } = deriveWaitGate(edges, {
        status: plan.status,
        current_wave,
        bound_artifacts: plan.bound_artifacts,
        created_at: plan.created_at,
      });
      if (plan.wait_gate !== wait_gate || plan.wait_gate_label !== wait_gate_label) {
        await plans(data).update(plan.plan_key, {
          wait_gate,
          wait_gate_label,
          updated_at: now(),
        });
      }
    } catch (err) {
      console.error(`[poller] wait-gate ${plan.plan_key}: ${err}`);
    }
  }
}

/** Idempotent promotion pass (issue #299): open — and then track — the `epic/* → <default>`
 * promotion PR for every epic that has LANDED on a custom integration branch. This is the missing
 * counterpart to `ensureBaseBranch`: that creates the `epic/*` branch slices merge into; this
 * delivers the fully-landed branch to the default branch. Derives each epic's `delivery` signal at
 * read time (epic #412 — the `plans.delivery` column was retired) via the same pure `deriveDelivery`.
 *
 * Per promotable plan (`isPromotable`: `delivery = landed` AND base is `epic/*`):
 *   • No promotion PR yet → open ONE `epic/* → <default>` PR (idempotent against a remote head-branch
 *     lookup, so a crash between GitHub-create and the `promotion_pr` write can't duplicate it),
 *     record `promotion_pr`, mark `promotion_state = open`, and enroll it into the convergence + merge
 *     loop via `submitPr` (a real PR that must go green + converge before it merges — never an
 *     auto-merge). If the PR can't be opened this pass (no default branch resolvable, no transport),
 *     leave it at `promotion_state = ready` and retry next pass.
 *   • Promotion PR already recorded → project `promotion_state` from its live status
 *     (`merged → promoted`, else `open`); if its `pull_requests` row is absent (a prior `submitPr`
 *     failed / DB desync) re-enroll it (idempotent).
 *
 * A `main`-based epic (base is not `epic/*`) is never promotable — its slices already landed on the
 * default branch, so there is nothing to promote. Best-effort + per-plan isolated. */
export async function pollPromotion(data: DataLayer, engine: EngineClient, token: string) {
  // Preload every PR status once per pass (mirrors pollDelivery — avoids an N+1 `prs(data).get`).
  // Read the ADR-0065 derived edge (`derived_status`) so a terminated slice reads `abandoned`.
  const statusByPrKey = new Map<string, string>();
  for (const pr of await prsTracking(data).all()) statusByPrKey.set(pr.pr_key, pr.derived_status);
  for (const plan of await plans(data).all()) {
    const base = plan.base_branch;
    // A non-`epic/*` base is never promotable — short-circuit before the per-plan delivery join.
    if (!isEpicIntegrationBranch(base)) continue;
    try {
      // `plans.delivery` was retired (epic #412) — derive the landed signal at READ TIME from the
      // slice PRs (same pure `deriveDelivery` the `plan_delivery` VIEW encodes) instead of reading a
      // denormalised column, then apply the pure `isPromotable` predicate.
      const delivery = await derivePlanDelivery(data, plan, statusByPrKey);
      if (!isPromotable({ delivery, base_branch: base })) continue;
      // Already opened → project state from the promotion PR's live status, and re-enroll it if its
      // convergence row went missing (a prior submit failed, or the app/engine store desynced).
      if (plan.promotion_pr) {
        const prStatus = statusByPrKey.get(plan.promotion_pr) ?? null;
        const nextState = derivePromotionState(true, prStatus === "merged");
        if (plan.promotion_state !== nextState) {
          await plans(data).update(plan.plan_key, { promotion_state: nextState, updated_at: now() });
        }
        if (prStatus === null) {
          const parsed = parsePr(plan.promotion_pr);
          // Thread the epic's escalation-steward opt-in (issue #889 review) so a re-enrolled
          // promotion PR inherits the parent epic's enrolment rather than dropping to the `false`
          // default (which would also overwrite a previously persisted opt-in with 0).
          if (parsed) await submitPr(data, engine, parsed, [], MAX_ROUNDS, false, null, false, plan.auto_resolve_escalations === 1);
        }
        continue;
      }
      // Not opened yet: this epic is ready to promote. Resolve the target (default) branch; without
      // it we can't open the PR this pass, so surface `ready` and retry.
      const target = await fetchDefaultBranch(plan.repo, token);
      if (!target || target === base) {
        // `target === base` is a defensive guard (an `epic/*` base can't be the default), but never
        // open a branch-into-itself PR. Either way, mark ready and retry.
        if (plan.promotion_state !== "ready") {
          await plans(data).update(plan.plan_key, { promotion_state: "ready", updated_at: now() });
        }
        continue;
      }
      const tasks = await planTasks(data).find({ plan_key: plan.plan_key });
      const slicePrKeys = tasks.map((t) => t.pr_key).filter((k): k is string => !!k);
      const epicTitle = coalesceTitle(plan.title, plan.plan_key);
      const title = promotionPrTitle(base, target, epicTitle);
      const body = promotionPrBody(base, target, plan.plan_key, slicePrKeys);
      const result = await ensurePromotionPr(plan.repo, base, target, title, body, token);
      if (!result) {
        // No transport this pass — surface ready-to-promote and retry.
        if (plan.promotion_state !== "ready") {
          await plans(data).update(plan.plan_key, { promotion_state: "ready", updated_at: now() });
        }
        continue;
      }
      const promotionPrKey = `${plan.repo}#${result.number}`;
      // Persist the idempotency key + state BEFORE enrolling, so a submit failure can never lead a
      // later pass to open a second PR (it will see `promotion_pr` set and only re-enroll).
      await plans(data).update(plan.plan_key, {
        promotion_pr: promotionPrKey,
        promotion_state: "open",
        updated_at: now(),
      });
      const parsed = parsePr(promotionPrKey);
      // Thread the epic's escalation-steward opt-in (issue #889 review) so the freshly opened
      // promotion PR is enrolled with the parent epic's enrolment, not the `false` default.
      if (parsed) await submitPr(data, engine, parsed, [], MAX_ROUNDS, false, null, false, plan.auto_resolve_escalations === 1);
      console.log(
        `[poller] promotion PR ${result.created ? "opened" : "reused"} ${promotionPrKey} (${base} -> ${target})`,
      );
    } catch (err) {
      console.error(`[poller] promotion ${plan.plan_key}: ${err}`);
    }
  }
}

/** The ONE PR-snapshot-guarded feature-delivery write (issue #1222 review), shared by edge (1)'s
 * `converging` reconcile and the `opened` handoff. The verdict was derived from a PR row PRELOADED at the
 * top of the pass, so write only while the run is still the status/incarnation we read AND the PR row is
 * still that snapshot (base status, loop `process_key`, derived status — or still absent), and a
 * terminal `merged` only while the PR is still recorded landed. A concurrent false-merge repair or
 * `submitPr` reopen therefore makes a stale verdict a no-op the next pass re-derives. */
export async function writeFeatureDeliveryGuarded(
  data: DataLayer,
  run: { feature_key: string; status: string; pr_key: string | null; process_key?: string | null },
  status: string,
  label: string,
  trackedPr: { pr_key: string; status: string | null; process_key?: string | null; derived_status: string | null } | null,
): Promise<boolean> {
  const res = await data.open().exec(
    `UPDATE "feature_runs" SET "status" = ?, "delivery_label" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "status" = ?
       AND "pr_key" IS ? AND "process_key" IS ?
       AND (? <> 'merged' OR EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ? AND (p."status" = 'merged' OR p."merged_at" IS NOT NULL))
            OR EXISTS (SELECT 1 FROM "merges" m WHERE m."pr_key" = ? AND m."outcome" = 'merged'))
       AND ((? IS NULL AND NOT EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ?))
            OR EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ? AND p."status" IS ? AND p."process_key" IS ?
              AND EXISTS (SELECT 1 FROM "${PR_TRACKING_VIEW}" v WHERE v."pr_key" = p."pr_key" AND v."derived_status" IS ?)))`,
    // PR-loop pin (issue #1222 review): the verdict was derived from the PREloaded PR row, so write
    // only while that row is still the same snapshot (base status + loop `process_key`, or still
    // absent). A concurrent `submitPr` reopen/re-enroll swaps the row, making a stale verdict
    // (e.g. `abandoned`) a no-op that the next pass re-derives from the live loop.
    [
      status,
      label,
      now(),
      run.feature_key,
      run.status,
      run.pr_key,
      run.process_key ?? null,
      status,
      run.pr_key,
      run.pr_key,
      trackedPr ? trackedPr.pr_key : null,
      run.pr_key,
      run.pr_key,
      trackedPr ? trackedPr.status : null,
      trackedPr ? (trackedPr.process_key ?? null) : null,
      // Derived-verdict pin: a concurrent confirmed `pr.merge` audit can flip the VIEW's
      // `derived_status` (e.g. `abandoned` → `merged`) without touching base status/process_key.
      trackedPr ? trackedPr.derived_status : null,
    ],
  );
  return res.changed > 0;
}

/** Reconcile each in-flight FEATURE run against ENGINE truth (fix: Feature history stuck at
 * `converging`; issue #808: raise-only runs wedge in Active). Two idempotent, best-effort edges over
 * the canonical feature reconciliation — no parallel reconciler:
 *
 * 1. CONVERGING → terminal (from its handed-off PR). A feature run ends its own process with
 *    `status = converging` and its PR's live outcome (merged / converged / abandoned) thereafter lives
 *    only on the `pull_requests` row keyed by `pr_key` — so the Feature history grid, which reads
 *    `feature_runs`, showed `converging` forever. The `feature_runs` twin of `pollDelivery`: for each
 *    run currently `converging` with a `pr_key`, project the PR's status onto `feature_runs.status`
 *    (advancing it to the matching terminal outcome once the PR settles) + a human `delivery_label`.
 *
 * 2. COMPLETED → terminal (from the engine instance; issue #808). A raise-only / normally-completing
 *    run ends its process with the non-terminal base `status = running` and is NEVER handed to a PR
 *    loop, so neither edge (1) nor `instanceTracking`'s TERMINATED → `abandoned` edge folds it — it
 *    would wedge in Active forever ("poller owns liveness; never leave a run on a status no pass
 *    scans"). This owns the COMPLETED → terminal fold for such runs, mirroring the taskless-plan pass
 *    ({@link pollTasklessPlanTermination}, #624) and {@link pollDeliveryGraphPhase}. Scoped to
 *    `running` — the only non-terminal, non-parked status that can reach COMPLETED (`escalated` /
 *    `awaiting_operator` keep the instance ALIVE at a user task, owned by their own edges) — so a
 *    `converging` run is untouched by this fold. Liveness is read off the ADR-0065 derived tracking
 *    VIEW (`derived_status`), so a run TERMINATED out of band (folding `derived_status` → `abandoned`)
 *    is left to the `onTerminated` edge and never re-queried every pass. Writes only on a real
 *    COMPLETED read (idempotent — a pass over a still-active or already-terminal run is a no-op).
 *
 * 3. MID-HANDOFF `opened` → terminal (PR #809 review / escalation 162). `record-feature` writes base
 *    `status = opened` for a converge-REQUESTED run too, BEFORE `gw-converge` hands it to
 *    `converge-feature` (which flips it to `converging` and enrolls the PR via `submitPr`). That
 *    transient `opened` + `converge=1` + `pr_key` window is NOT dismissable (`featureReadModel` excludes
 *    it so a premature ack can't drag a still-converging run to History), yet `opened` is no
 *    `instanceTracking` activeStatus and neither edge (1) nor (2) scans it — so a row stranded there has
 *    no owner. This owns that liveness, deciding PR-FIRST (never off the FEATURE instance state alone —
 *    that was the drift surface): the `pull_requests` row keyed by `pr_key` is the single source of truth
 *    for whether `submitPr` enrollment happened. If a PR row EXISTS, enrollment succeeded and the PR is a
 *    live/settled SEPARATE process whose outcome edge (1) owns — fold `opened` → `converging`/terminal via
 *    the same `deriveFeatureDelivery`, NEVER `abandoned` (it is structurally impossible for this edge to
 *    abandon an enrolled PR). ONLY when NO PR row exists (enrollment never happened) is the engine probed:
 *    a mid-handoff row can then only be stranded if its instance died before `submitPr`, so a KNOWN
 *    terminal (or genuinely absent) instance means the handoff was interrupted — fold to the terminal
 *    `abandoned` (mirroring `onTerminated`). That probe applies the reconcile-probe tri-state
 *    (app/reconcile.ts): ACTIVE is left for `converge-feature`, and an instance whose snapshot carries an
 *    empty/unknown state is SPARED (never folded off a wire shape we misread). A key edge (2) folded THIS
 *    pass is skipped (it is already terminalized, not stranded). Read off the derived tracking VIEW so an
 *    out-of-band fold is not re-queried; scoped to `converge=1 AND pr_key` (a raise-only or keyless
 *    `opened` is genuinely terminal, owned by its own dismissable edge). */
export async function pollFeatureDelivery(
  data: DataLayer,
  // Full `EngineClient`: edge (1) re-enrolls a converging run whose PR row is still missing via
  // `submitPr` (which needs `createInstance`), not just the `searchProcessInstances` the fold edges use.
  engine: EngineClient,
  // `github: false` (issue #1183): the re-enroll edge calls `submitPr`, which reads GitHub metadata, so
  // it is withheld while quota pacing defers GitHub passes; the engine-only fold edges still run.
  opts: { missingPrNotFound?: Set<string>; missingPrUnverified?: Set<string>; github?: boolean } = {},
) {
  const githubAllowed = opts.github !== false;
  const notFound = opts.missingPrNotFound ?? missingPrNotFound;
  const unverified = opts.missingPrUnverified ?? missingPrUnverified;
  // Preload every PR status once per pass (mirrors pollDelivery — avoids an N+1 `prs(data).get`).
  // Read the ADR-0065 derived edge (`derived_status`) so a terminated run reads `abandoned`.
  const statusByPrKey = new Map<string, string>();
  // Also index each tracked PR row so edge (1) can distinguish a NEVER-enrolled PR (no row) from a
  // PARTIALLY-enrolled one (row present, but `submitPr` crashed after the row insert and before
  // `createInstance` returned, so `process_key` is NULL and no instance exists — #704/#497 phantom).
  // Keep the whole row (not just the key) so the terminal-status classification below reads the
  // ADR-0065 `.derived_status`, satisfying the derive-only-reader class guard (#503/#704).
  const prRowByKey = new Map<string, TrackedPullRequest>();
  for (const pr of await prsTracking(data).all()) {
    statusByPrKey.set(pr.pr_key, pr.derived_status);
    prRowByKey.set(pr.pr_key, pr);
  }
  // Only `converging` runs are ever reconciled — query them via the `feature_runs(status)` index
  // (db/migrations/028) instead of scanning all history, so this pass stays O(in-flight), not
  // O(total runs), as the table grows.
  for (const run of await featureRuns(data).find({ status: "converging" })) {
    if (!run.pr_key) continue;
    try {
      const prStatus = statusByPrKey.get(run.pr_key) ?? null;
      let trackedPr = prRowByKey.get(run.pr_key) ?? null;
      // RE-ENROLL a converging run whose PR is not actually live, in EITHER of two shapes (PR #809
      // review):
      //   (a) NO `pull_requests` row (`prStatus === null`) — since `converge-feature` writes
      //       `converging` BEFORE `submitPr`, a terminate/crash in that gap (or an old submit failure /
      //       store desync) leaves a converging row whose PR was never enrolled; and
      //   (b) a PARTIALLY-enrolled row — present but with NO `process_key` and a non-terminal status:
      //       `submitPr` inserts the row before `createInstance`, so a create-instance failure/crash
      //       after the insert leaves a `converging` PR row with `process_key` NULL and no instance
      //       (#704/#497 phantom). `prStatus` is non-null there, so the (a) check alone would skip it and
      //       it would wedge `converging` forever with no PR process.
      // Both heal via the SAME idempotent `submitPr`: it is idempotent on the PR key (a redundant call
      // on an already-live PR early-returns `alreadyRunning`), and now treats a keyless non-terminal row
      // as resubmittable, so it re-creates the instance and installs `process_key`. `convergeOnly` and
      // `humanApproval` mirror `converge-feature` — derived from the run's `auto_merge`/`human_approval`.
      const partiallyEnrolled =
        trackedPr != null && trackedPr.process_key == null && !TERMINAL_STATUSES.includes(trackedPr.derived_status);
      // A key the missing-PR reconciler saw definitively absent on GitHub is NOT re-enrolled (issue
      // #1089): enrolling would insert a row for a nonexistent PR and hide it from the grace-expiry
      // failure verdict. The reconciler clears the verdict the moment GitHub reports it again.
      // Likewise a key whose last lookup was UNKNOWN: re-enrollment waits for a positive GitHub answer.
      const verifiedAbsent = prStatus === null && (notFound.has(run.pr_key) || unverified.has(run.pr_key));
      if (githubAllowed && ((prStatus === null && !verifiedAbsent) || partiallyEnrolled)) {
        const parsed = parsePr(run.pr_key);
        if (parsed) {
          await submitPr(
            data,
            engine,
            parsed,
            [],
            // A partially-enrolled row keeps its persisted round budget (issue #1088), resolved
            // under the submit lock so a concurrent stamp is never overwritten by this snapshot.
            PERSISTED_MAX_ROUNDS,
            false,
            run.feature_key,
            run.human_approval === 1,
            // Thread the run's escalation-steward opt-in (issue #889 review) so a re-enrolled PR
            // inherits the feature run's enrolment — and a partial-enrollment repair never overwrites
            // the PR row's previously persisted opt-in with the `false` default.
            run.auto_resolve_escalations === 1,
            // Merge intent (issue #916): the canonical positive `autoMerge`, derived from the run's
            // durable `auto_merge` flag (mirrors `converge-feature`).
            run.auto_merge === 1,
            // Operator steering (issue #956 review): the run's durable instruction text, so a
            // poller-driven (re-)enrollment — which has no job variables — recovers the same
            // steering the `converge-feature` worker would have forwarded.
            null,
            null,
            typeof run.custom_instructions === "string" ? run.custom_instructions : null,
          );
          // This pass itself (re-)enrolled the PR loop: re-pin the CAS below to the loop it installed,
          // so only a CONCURRENT swap (not our own enrollment) voids the write.
          trackedPr = (await prsTracking(data).get(run.pr_key)) ?? null;
        }
      }
      const { status, label } = deriveFeatureDelivery(prStatus);
      if (run.status !== status || run.delivery_label !== label) {
        // Guarded compare-and-set (issue #1222 review): the PR status was preloaded at the top of the
        // pass, so a concurrent false-merge repair may have retracted it since. Write only while the run
        // is still the status we read, still the SAME incarnation (pr_key/process_key, null-safe — a
        // concurrent `startFeature` replacement must never inherit the old PR's verdict) AND, for a terminal `merged`, while the PR is still recorded landed.
        await writeFeatureDeliveryGuarded(data, run, status, label, trackedPr);
      }
    } catch (err) {
      console.error(`[poller] feature delivery ${run.feature_key}: ${err}`);
    }
  }
  // Edge (2): COMPLETED → terminal for a normally-completing `running` run (issue #808). Read the
  // derived tracking VIEW so a base-`running` row whose instance TERMINATED out of band (derived
  // `abandoned`) is skipped here (the `onTerminated` edge owns it) and never re-queried the engine.
  // Feature keys this edge folds this pass are tracked in `foldedByCompletion` so edge (3) — which
  // re-reads the DB and would otherwise see a row edge (2) just moved to `opened` in the SAME pass —
  // leaves them alone (PR #809 review): edge (2) has already assigned such a row its terminal outcome.
  const foldedByCompletion = new Set<string>();
  for (const run of await featureRunsTracking(data).find({ status: "running" })) {
    if (!run.process_key) continue;
    if (run.derived_status !== "running") continue;
    const processKey = run.process_key;
    try {
      const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
      const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
      if (state !== "COMPLETED") continue;
      const { status, label } = deriveFeatureCompletion(run);
      // Guarded CAS (not a blind update-by-key): a concurrent `startFeature` may have re-seeded this
      // same row to a fresh `running` incarnation (new `process_key`) in the window since the engine
      // read above — the guard makes such a lost race a no-op instead of clobbering the new run.
      if (await foldCompletedFeatureRun(data, run.feature_key, processKey, status, label)) {
        foldedByCompletion.add(run.feature_key);
        // The instance was just observed COMPLETED: persist the engine-completion marker so a folded
        // `opened` row is dismissable (issue #810 §B). A lost race here is healed by edge (4).
        if (status === "opened") await stampFeatureEngineCompleted(data, run.feature_key, processKey);
      }
    } catch (err) {
      console.error(`[poller] feature completion ${run.feature_key}: ${err}`);
    }
  }
  // Edge (3): mid-handoff `opened` → `abandoned` for a run whose instance died before convergence (PR
  // #809 review, issue #808 follow-up). `record-feature` writes base `status="opened"` for a
  // converge-REQUESTED run TOO, BEFORE `gw-converge` hands it to `converge-feature` (which flips it to
  // `converging`). That transient `opened` + `converge=1` + non-null `pr_key` window is deliberately
  // NOT dismissable (`featureReadModel` excludes it, so a premature ack can't drag a still-converging
  // run to History) — but `opened` is not an `instanceTracking` activeStatus (nano.app.json), and
  // neither the converging edge (1) nor the running edge (2) scans it, so an instance TERMINATED in
  // that window would strand the row in Active FOREVER with `ack_open=0` and no reconciler. This edge
  // owns that liveness: a mid-handoff row can only LEAVE `opened` by writing `converging` (a clean
  // handoff) — so if its instance is a KNOWN terminal (or genuinely absent) while the row still reads
  // `opened`, the handoff was interrupted (out-of-band terminate / crash) and the run is folded to the
  // terminal `abandoned` (the same edge `instanceTracking.onTerminated` applies to a tracked run's
  // out-of-band termination). The snapshot is read with the SAME tri-state as the reconcile probe
  // (app/reconcile.ts): a still-ACTIVE instance is left untouched (`converge-feature` will advance it),
  // and an instance present with an empty/unknown/newly-introduced state is SPARED, never folded off a
  // wire shape we misread. A row edge (2) folded to `opened` in THIS pass is skipped (`foldedByCompletion`)
  // — it is already terminalized, not a stranded handoff. Read the derived tracking VIEW so a row
  // already folded `abandoned` out of band is skipped and never re-queried. Guarded CAS on the OLD
  // `process_key` + `status='opened'`, so a concurrent `startFeature` re-seed is a no-op, never a
  // clobber. Scoped to `converge=1 AND pr_key` — a raise-only (`converge=0`) or keyless (`pr_key IS
  // NULL`) `opened` is genuinely terminal and owned by its own dismissable edge, so it is never queried here.
  for (const run of await featureRunsTracking(data).find({ status: "opened" })) {
    if (!run.process_key || !run.pr_key || run.converge !== 1) continue;
    if (run.derived_status !== "opened") continue;
    // Edge (2) may have folded a COMPLETED `running` run to `opened` in THIS pass (thread 1): that row
    // is already terminalized by its own derivation, not a stranded mid-handoff — never re-fold it here.
    if (foldedByCompletion.has(run.feature_key)) continue;
    const processKey = run.process_key;
    try {
      // PR-DERIVED liveness FIRST (PR #809 review / escalation 162 decision 2): a `pull_requests` row
      // keyed by `pr_key` is the single source of truth for "did `submitPr` enrollment actually happen".
      // If one EXISTS, `converge-feature` already enrolled the PR — it is a live/settled SEPARATE process
      // whose outcome edge (1) owns — so the handoff was NOT interrupted regardless of the FEATURE
      // instance's engine state. Project the PR's derived outcome onto the row (fold `opened` →
      // `converging`/terminal via the SAME `deriveFeatureDelivery` edge (1) uses) and NEVER abandon it.
      // This makes it structurally impossible for the handoff edge to abandon an enrolled PR — inferring
      // "interrupted" from the FEATURE instance state alone was the drift surface. The engine probe below
      // is reached ONLY when no PR row exists (enrollment never happened), the genuine interrupted handoff.
      const prStatus = statusByPrKey.get(run.pr_key) ?? null;
      if (prStatus !== null) {
        const { status, label } = deriveFeatureDelivery(prStatus);
        // Same PR-snapshot-guarded CAS as edge (1) (issue #1222 review): the verdict came from the
        // preloaded PR row, so a concurrent repair/reopen voids this write instead of going stale.
        await writeFeatureDeliveryGuarded(data, run, status, label, prRowByKey.get(run.pr_key) ?? null);
        continue;
      }
      // A key the missing-PR reconciler verified ABSENT on GitHub is owned by its grace-period verdict
      // (issue #1089): folding it `abandoned`/`handoff interrupted` here would bypass the grace window
      // and the intended `failed` outcome (with its missing-PR reason). Leave it to the reconciler.
      // Likewise an UNKNOWN lookup (unverified): the PR may yet be found merged, or fail past grace —
      // abandoning here would drop it from every later missing-PR pass and lose that outcome.
      if (notFound.has(run.pr_key) || unverified.has(run.pr_key)) continue;
      const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
      const match = snapshots.find((s) => String(s.processInstanceKey) === processKey);
      // Interpret the snapshot with the SAME tri-state semantics as the reconcile engine-probe
      // (app/reconcile.ts): ACTIVE → still mid-handoff; a KNOWN terminal state or a genuinely-absent
      // instance → the handoff was interrupted (fold); an instance present with an empty/unknown/
      // newly-introduced state → a partial answer this app cannot interpret, so spare the row rather
      // than fold a possibly still-live run to `abandoned` off a wire shape we misread (thread 3).
      const state = match ? String(match.state ?? "").trim().toUpperCase() : null;
      if (state === "ACTIVE") continue; // still mid-handoff — converge-feature will advance it
      if (state !== null && !ENGINE_TERMINAL_STATES.has(state)) continue; // unknown/empty → spare
      // state === null (engine answered, instance absent) OR a known terminal → interrupted handoff.
      await foldCompletedFeatureRun(data, run.feature_key, processKey, "abandoned", "handoff interrupted", "opened");
    } catch (err) {
      console.error(`[poller] feature handoff ${run.feature_key}: ${err}`);
    }
  }
  // Edge (4): ENGINE-COMPLETION marker for a finished `opened` run (issue #810 §B). `record-feature`
  // writes `opened` BEFORE the instance runs `gw-blocked`/`gw-converge`/End, so the row reads `opened`
  // while its instance is still ACTIVE; the read model therefore gates an `opened` row's dismissability
  // on the persisted `engine_completed_at` marker, and THIS edge owns stamping it. Scoped to the rows
  // edge (3) does not own (a raise-only `converge=0` or keyless `pr_key IS NULL` run) — a mid-handoff
  // row leaves `opened` via `converging`, or is folded `abandoned` by edge (3). Same tri-state snapshot
  // read as edge (3): ACTIVE or an unknown/empty state is spared (stays non-dismissable, re-probed next
  // pass); a KNOWN terminal or a genuinely-absent instance is settled. A row with no `process_key` (a
  // crash after the engine accepted the start but before its key was saved) has no instance to probe,
  // so it can never be shown live — it is stamped, so it cannot wedge un-dismissable in Active forever.
  for (const run of await featureRunsTracking(data).find({ status: "opened" })) {
    if (run.engine_completed_at != null) continue;
    if (run.derived_status !== "opened") continue;
    if (run.pr_key && run.converge === 1 && run.process_key) continue; // edge (3)'s mid-handoff row
    try {
      if (run.process_key) {
        const processKey = run.process_key;
        const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
        const match = snapshots.find((s) => String(s.processInstanceKey) === processKey);
        const state = match ? String(match.state ?? "").trim().toUpperCase() : null;
        if (state === "ACTIVE") continue;
        if (state !== null && !ENGINE_TERMINAL_STATES.has(state)) continue;
        await stampFeatureEngineCompleted(data, run.feature_key, processKey);
      } else {
        // A null `process_key` may be a launch still awaiting `createInstance` (PR #1329 review), not a
        // settled phantom: stamp it UNDER the same per-key launch lock, so it runs only after any in-flight
        // launch settled. The stamp's `process_key IS NULL` CAS is then a no-op once the key is installed,
        // and only a genuinely keyless phantom is stamped.
        await withFeatureLaunchLock(run.feature_key.toLowerCase(), () => stampFeatureEngineCompleted(data, run.feature_key, null));
      }
    } catch (err) {
      console.error(`[poller] feature engine-completion ${run.feature_key}: ${err}`);
    }
  }
}

/** The `pull_requests` statuses a PR instance can be parked-and-active on, DERIVED from the single
 * source of truth (`instanceTracking.pull_requests.activeStatuses` in nano.app.json) so the app-side
 * scan can never drift from the reconciler's notion of "in-flight". `pollUserTasks` scans only these
 * for an open `wait-answer` escalation, so the pass stays O(in-flight PRs), not O(all PRs). */
export const PR_ACTIVE_STATUSES: readonly string[] = activeStatusesFor("pull_requests");

/** The `plans` statuses a plan instance can be parked-and-active on, DERIVED from the same single
 * source of truth (`instanceTracking.plans.activeStatuses`) so `pollUserTasks`' plan scan can never
 * drift from the reconciler — mirroring `PR_ACTIVE_STATUSES` rather than hard-coding a second list. */
export const PLAN_ACTIVE_STATUSES: readonly string[] = activeStatusesFor("plans");

/** The `feature_runs` statuses a feature instance can be parked-and-active on, DERIVED from the same
 * single source of truth (`instanceTracking.feature_runs.activeStatuses`) so `pollUserTasks`' feature
 * scan can never drift from the reconciler — mirroring `PR_ACTIVE_STATUSES`/`PLAN_ACTIVE_STATUSES`
 * rather than hard-coding a second list. Notably includes the non-terminal `awaiting_operator`, so a
 * run that terminates while parked at `feature-blocked` still gets the `onTerminated` reconciliation
 * (rather than stranding at `awaiting_operator` and blocking re-dispatch). Narrowed to the typed
 * `FeatureRunStatus` union (throwing on any manifest status the code doesn't know) so the derived
 * list can feed `featureRuns(data).find({ status })` directly. */
function toFeatureRunStatus(status: string): FeatureRunStatus {
  for (const known of FEATURE_RUN_STATUSES) if (known === status) return known;
  throw new Error(`nano.app.json: feature_runs.activeStatuses has unknown status "${status}"`);
}
export const FEATURE_ACTIVE_STATUSES: readonly FeatureRunStatus[] =
  activeStatusesFor("feature_runs").map(toFeatureRunStatus);

/** The subset of a Camunda-8 `/v2/user-tasks/search` result item this app reads for the engine-first
 * sweep. `userTaskKey` is the completable key; `elementId` is the BPMN element (the escalation kind);
 * `processInstanceKey` is the instance the task parks on (the raw REST surface carries it — the typed
 * `EngineClient.openUserTasks` seam deliberately omits it from `UserTaskSummary`); `state` is the task
 * lifecycle (`CREATED` while open/answerable). Keys are stringified defensively (the wire may send
 * either a JSON number or string). */
interface UserTaskSearchItem {
  userTaskKey?: string | number;
  elementId?: string;
  processInstanceKey?: string | number;
  /** The top-level ancestor process instance in this task's callActivity hierarchy — present for
   *  hierarchies created on an engine carrying the read-model parent/root keys (Magikcraft/nano-bpm#977,
   *  engine-wasm ≥ 0.8.4). Equals `processInstanceKey` for a top-level task; for a task parked inside a
   *  callActivity CHILD instance (the shared `human-escalation`/`implement-cell` cells, ADR 0006 S4) it
   *  is the PARENT run's instance, so the poller can correlate the child-instance task back to the
   *  tracked feature/plan subject (issue #633). Absent (`null`) on a pre-#977 engine or a top-level
   *  task. The wire may send a JSON number or string. */
  rootProcessInstanceKey?: string | number | null;
  /** The element instance the task parks on (the scope its task-local variables live in). The wire may
   *  send a JSON number or string; absent on surfaces that omit it. */
  elementInstanceKey?: string | number | null;
  state?: string;
  /** The engine's resolution of the task's `.form` linkage (its `formId="X"`) to the deployed form's
   *  key, attached to the open task. Denormalised onto the row so the collapsed Tasks grid can render
   *  the deployed form per row (issue #461). The wire may send a JSON number or string. */
  formKey?: string | number;
}

/** One discovered open escalation user task, normalised for projection. */
interface OpenUserTask {
  userTaskKey: string;
  elementId: string;
  processInstanceKey: string;
  /** The top-level ancestor instance key (`""` when the engine did not report one — a pre-#977 engine
   *  or a top-level task), used to correlate a callActivity child-instance task back to its parent run
   *  (issue #633). */
  rootProcessInstanceKey: string;
  /** The engine-reported `formKey`, or "" when the search omitted it (the poller then falls back to the
   *  kind's static `.form` linkage). */
  formKey: string;
  /** The element instance the task parks on, or "" when the search omitted it. */
  elementInstanceKey: string;
}

/** Engine-first sweep (issue #358): read EVERY open (`CREATED`) native user task from the engine over
 * the raw Camunda-8 `/v2/user-tasks/search` surface (the same raw-REST search surface
 * `pollIncidents`/`pollJobActivation`/`pollWaveGates` use) and keep those whose `elementId` is a
 * surfaced escalation kind (`USER_TASK_KIND_LABELS`). This is the authoritative "what is open" set —
 * a task is discovered IFF the ENGINE reports it open, regardless of whether any tracked subject row
 * references its instance — so an escalation on an untracked/orphaned instance (the reported 19153
 * case) is surfaced too. Pages defensively so a large open set is never silently truncated to the
 * first page; best-effort transport (a failed page projects what was gathered and retries next pass).
 * Deduped by `userTaskKey` so a page overlap can't double-project one task. */
async function sweepOpenEscalationTasks(
  base: string,
  headers: EngineHeaderSource,
  signal?: AbortSignal,
): Promise<{ tasks: OpenUserTask[]; complete: boolean }> {
  const out: OpenUserTask[] = [];
  let complete = false;
  const seen = new Set<string>();
  const limit = 100;
  let from = 0;
  for (let guard = 0; guard < 1000; guard++) {
    if (signal?.aborted) break; // caller's deadline elapsed → INCOMPLETE
    let items: UserTaskSearchItem[];
    try {
      const res = await fetch(`${base}/user-tasks/search`, {
        signal,
        method: "POST",
        headers: await resolveEngineHeaders(headers),
        body: JSON.stringify({ filter: { state: "CREATED" }, page: { from, limit } }),
      });
      if (!res.ok) break; // engine unhappy (e.g. 401) → INCOMPLETE; → project what we have, retry next pass
      // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
      const body = (await res.json()) as { items?: UserTaskSearchItem[] };
      items = body.items ?? [];
    } catch (err) {
      console.error(`[poller] user-task sweep: ${err}`);
      break;
    }
    for (const it of items) {
      // Re-filter state defensively in case the wire filter is ignored — only OPEN (`CREATED`) tasks are
      // answerable, so a lagging COMPLETED/CANCELED read must never surface a dead affordance (#294).
      if (typeof it.state === "string" && it.state.toUpperCase() !== "CREATED") continue;
      const elementId = typeof it.elementId === "string" ? it.elementId : undefined;
      if (!elementId || userTaskKindLabel(elementId) === undefined) continue;
      const userTaskKey = it.userTaskKey == null ? "" : String(it.userTaskKey);
      if (!userTaskKey || seen.has(userTaskKey)) continue;
      seen.add(userTaskKey);
      out.push({ userTaskKey, elementId, processInstanceKey: it.processInstanceKey == null ? "" : String(it.processInstanceKey), rootProcessInstanceKey: it.rootProcessInstanceKey == null ? "" : String(it.rootProcessInstanceKey), formKey: it.formKey == null ? "" : String(it.formKey), elementInstanceKey: it.elementInstanceKey == null ? "" : String(it.elementInstanceKey) });
    }
    // Only an EMPTY page proves the end (issue #940): an engine that clamps `page.limit` below the
    // requested size returns a full-but-short page, and treating that as the last page silently
    // truncated the open set while still reporting it COMPLETE — an open escalation past the clamp
    // never reached `user_tasks`, and the complete-set delete gate even retired its row.
    if (items.length === 0) {
      complete = true; // reached the end: the open set is authoritative
      break;
    }
    from += items.length;
  }
  return { tasks: out, complete };
}

/** Read-time freshness for `listEscalations` (issue #1207): the engine's CURRENT open escalation
 * `userTaskKey` set, from the SAME canonical sweep the poller uses ({@link sweepOpenEscalationTasks}) —
 * no second sweep. Answers `null` when the sweep was partial/failed, so the caller keeps the persisted
 * rows unfiltered (the poller's #1122 delete gate: absence is decided only on a COMPLETE open set). */
export const ENGINE_OPEN_ESCALATION_TIMEOUT_MS = 4000;
export async function engineOpenEscalationKeys(
  engineRest?: EngineRest,
  opts: { timeoutMs?: number } = {},
): Promise<Set<string> | null> {
  const tasks = await engineOpenEscalationTasks(engineRest, opts);
  return tasks ? new Set(tasks.map((t) => t.userTaskKey)) : null;
}

/** The engine's CURRENT open escalation tasks (key + owning instance), from the SAME canonical paged
 * sweep as {@link engineOpenEscalationKeys}; `null` when the sweep was partial/failed/timed out. */
export async function engineOpenEscalationTasks(
  engineRest?: EngineRest,
  opts: { timeoutMs?: number } = {},
): Promise<{ userTaskKey: string; elementId: string; processInstanceKey: string }[] | null> {
  const rest = engineRest ?? { restAddress: resolveEngineAddress().restAddress };
  const base = rest.restAddress.replace(/\/+$/, "");
  const headers = engineHeaderSource({ "content-type": "application/json" }, rest.auth);
  // This runs on the user-facing GET /escalations path, so it is BOUNDED: a hung/slow engine must not
  // hang the listing. The signal aborts in-flight fetches; the race also covers a hang outside fetch
  // (e.g. header/token resolution). On timeout → null → persisted rows unfiltered.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, opts.timeoutMs ?? ENGINE_OPEN_ESCALATION_TIMEOUT_MS);
  });
  const sweep = sweepOpenEscalationTasks(base, headers, controller.signal)
    .then((s) => (s.complete && !controller.signal.aborted ? s.tasks : null))
    .catch(() => null);
  try {
    return await Promise.race([sweep, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Answer fallback (issue #1479): the owning process instance of an open escalation task the
 * `user_tasks` read model has NOT projected, located through the canonical PAGED engine sweep. A
 * bare-key completion of an unprojected task otherwise falls back to an unscoped `openUserTasks()`,
 * which reads only the engine's first page and 404s on a busy engine. Returns `undefined` when the
 * task is projected (the completer scopes through the read model itself), or when the engine does not
 * report it open / the sweep is unavailable (the completer's own resolution then decides). */
export async function unprojectedEscalationInstance(
  data: DataLayer,
  userTaskKey: string,
  engineRest?: EngineRest,
): Promise<string | undefined> {
  const key = userTaskKey.trim();
  if (!key) return undefined;
  try {
    if (await userTasks(data).get(key)) return undefined;
  } catch {
    // read model unavailable → still try the engine
  }
  const open = await engineOpenEscalationTasks(engineRest);
  const pik = open?.find((t) => t.userTaskKey === key)?.processInstanceKey.trim();
  return pik || undefined;
}

/** Reconcile the unified Tasks-inbox read-model (`user_tasks`) against the engine's currently-open
 * native user-task escalations (issues #236, #358). The Tasks page lists EVERY open escalation awaiting
 * a human decision — the feature kinds (`feature-escalation` / `feature-blocked`), the epic/PR kinds
 * (`plan-review-decision`, `trial-merge-decision`, `wait-answer` / `wait-merge-answer`), and the
 * conformance ack (`conformance-escalation`) — that otherwise had no app-side pointer, so the pages
 * could not drive their completion.
 *
 * The source of truth for WHICH escalations are open is the ENGINE, not the tracked subject set (#358):
 *   • When the raw-REST surface is available (`engineRest`, always supplied in production), an
 *     engine-first sweep (`sweepOpenEscalationTasks`) lists every open escalation the engine reports —
 *     tracked OR orphaned — so a task on an untracked/orphaned instance (the reported 19153 case) is
 *     surfaced and answerable, not stranded invisible.
 *   • Subject rows only ENRICH (they never gate): `subjectByInstance` maps the task's
 *     `processInstanceKey` to its feature/plan/PR/conformance subject for `subject_title` / `subject_url`
 *     / `question`. A task whose instance no subject row references falls back to a stable non-blank
 *     subject (the instance key) and a null question, so it still renders.
 *
 * Without `engineRest` (unit tests / a degraded no-REST host) it falls back to the typed-seam
 * per-active-subject scan: the `openUserTasks` seam carries no `processInstanceKey`, so a task can only
 * be reached THROUGH a tracked subject whose instance key we already hold — hence that path is
 * tracked-only. Both paths feed the SAME `project`/`contextFor` enrichment derivation, so a tracked task
 * projects identically however it was discovered; only DISCOVERY differs by capability (no duplicate
 * enrichment). `reconcileUserTasks` then diffs the desired open set against the persisted rows so a
 * completed task's row is deleted (answered here, via the task inbox, or out-of-band) and `showCount`
 * reflects live pending work. Best-effort + idempotent — per-instance failures are isolated so one bad
 * instance never stalls the pass. */
/** The subset of a Camunda-8 `/v2/process-instances/search` result item this app reads to walk a
 * callActivity instance hierarchy (issue #633). `processInstanceKey` is the instance; the engine's
 * read-model parent/root keys (Magikcraft/nano-bpm#977) let a caller relate a child instance to its
 * ancestors — this pass only needs `processInstanceKey` (it filters BY `parentProcessInstanceKey`, so
 * every returned row is by construction a child of the queried parent). Keys are stringified
 * defensively (the wire may send a JSON number or string). */
interface ProcessInstanceSearchItem {
  processInstanceKey?: string | number;
}

/** Enumerate every DESCENDANT process instance of `rootKey` in its callActivity hierarchy (issue #633)
 * over the raw Camunda-8 `/v2/process-instances/search` surface, walking `parentProcessInstanceKey`
 * breadth-first. Returns the descendant instance keys (NOT including `rootKey` itself). The engine
 * exposes a `parentProcessInstanceKey` filter but no `rootProcessInstanceKey` one, so the hierarchy is
 * walked level by level (parent → children → grandchildren): the fine-grained cells nest two deep
 * (`plan-fanout` → `implement-cell` → `human-escalation`), and a deeper future graph is covered by the
 * BFS. Bounded by a total-instance guard so a pathological/looping hierarchy can neither explode nor
 * spin; best-effort transport — a failed page/level returns what was gathered so far. Deduped so a
 * re-parented row can't be walked twice. */
async function searchDescendantInstanceKeys(base: string, headers: EngineHeaderSource, rootKey: string): Promise<{ keys: string[]; complete: boolean }> {
  const out: string[] = [];
  // `complete` is false when ANY page/level failed (401 during an auth outage, transport error, guard
  // hit): a caller deciding on ABSENCE (e.g. "no escalation task open anywhere in the tree") must not
  // act on a partial walk (issue #1122).
  let complete = true;
  const seen = new Set<string>([rootKey]);
  let frontier = [rootKey];
  const limit = 100;
  const MAX_INSTANCES = 1000; // hard cap so a pathological hierarchy can't unbounded-fan-out this pass
  for (let depth = 0; depth < 64 && frontier.length > 0 && out.length < MAX_INSTANCES; depth++) {
    const next: string[] = [];
    for (const parent of frontier) {
      let from = 0;
      for (let guard = 0; guard < 1000; guard++) {
        let items: ProcessInstanceSearchItem[];
        try {
          const res = await fetch(`${base}/process-instances/search`, {
            method: "POST",
            headers: await resolveEngineHeaders(headers),
            body: JSON.stringify({ filter: { parentProcessInstanceKey: parent }, page: { from, limit } }),
          });
          if (!res.ok) {
            complete = false; // engine unhappy → walk what we have (INCOMPLETE), retry next pass
            break;
          }
          // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
          const body = (await res.json()) as { items?: ProcessInstanceSearchItem[] };
          items = body.items ?? [];
        } catch (err) {
          console.error(`[poller] process-instance hierarchy walk (${parent}): ${err}`);
          complete = false;
          break;
        }
        for (const it of items) {
          const key = it.processInstanceKey == null ? "" : String(it.processInstanceKey);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          out.push(key);
          next.push(key);
          if (out.length >= MAX_INSTANCES) break;
        }
        if (out.length >= MAX_INSTANCES) {
          complete = false; // capped: unvisited instances remain
          break;
        }
        if (items.length < limit) break; // last page
        from += items.length;
        if (guard === 999) complete = false; // page guard exhausted with more pages pending
      }
    }
    frontier = next;
  }
  if (frontier.length > 0) complete = false; // depth guard hit with unwalked children
  return { keys: out, complete };
}

/** Gather the element instances of an epic's plan-fanout instance AND every callActivity DESCENDANT of
 * it (issue #633) into ONE flat list the canonical `deriveEpicPhaseLive` reads — so once a wave/slice
 * runs as a child cell instance (ADR 0006 S4) the "furthest-reached live element" derivation still sees
 * the token position INSIDE the child, not just the parent spine. Extends the derivation's INPUT via the
 * engine's native parent/root traversal rather than adding a second phase deriver (derivation over
 * duplication). Without the raw-REST surface (`rest` null — unit tests / a degraded no-REST host) it
 * degrades to the parent instance alone (the pre-composition behaviour), since the typed seam cannot
 * enumerate children. */
async function gatherHierarchyElementInstances(
  engine: Pick<EngineClient, "searchElementInstances">,
  rest: { base: string; headers: EngineHeaderSource } | null,
  rootKey: string,
): Promise<Awaited<ReturnType<EngineClient["searchElementInstances"]>>> {
  const instanceKeys = [rootKey];
  if (rest) {
    const descendants = await searchDescendantInstanceKeys(rest.base, rest.headers, rootKey);
    // An incomplete walk (auth outage, transport error, guard cap) may have missed the furthest-active
    // child, so a phase derived from it could regress the stored phase: fail so the caller keeps it.
    if (!descendants.complete) throw new Error("descendant-instance walk incomplete");
    instanceKeys.push(...descendants.keys);
  }
  const all: Awaited<ReturnType<EngineClient["searchElementInstances"]>> = [];
  for (const key of instanceKeys) {
    all.push(...(await engine.searchElementInstances({ processInstanceKey: key })));
  }
  return all;
}

/** Poll pass (S8, #542 / ADR 0006 §4b): reconcile each LIVE epic's `plans.epic_phase` from the engine
 * element-instance model — the PURE read-model derivation that RETIRES the write-time stamp the spine
 * workers used to write. For each plan still live (`EPIC_LIVE_STATUSES`) with a running instance, read
 * its element instances (`searchElementInstances`, nano-ide#473) — the plan-fanout instance AND, once
 * the raw-REST surface is available, every callActivity CHILD cell instance (ADR 0006 S4, #603/#633),
 * gathered via the engine's native parent/root traversal (`gatherHierarchyElementInstances`) so the
 * furthest-reached element INSIDE a child cell is seen — and project the furthest-reached active spine
 * element onto its domain phase (`deriveEpicPhaseLive`, app/epicPhase.ts — the SAME `ELEMENT_PHASE`
 * structural map the stamp used). The wave label rides the `plan_wave_progress` rollup VIEW (the single
 * wave-frontier source, 060/082), so the Implementing band reads `wave n/t` without a second wave
 * derivation. Writes only on a real change (a steady-state pass is a no-op) and leaves the last phase
 * untouched when nothing active marks one (`null`), so a plan parked on non-spine plumbing never
 * clobbers to blank. The terminal `Dispatched` phase is a COMPLETION marker (no ACTIVE token to read
 * once the instance ends), so a second pass derives it from the durable terminal status
 * (`deriveTerminalEpicPhase` over `done` epics) rather than the fleeting ACTIVE `record-results` token
 * a coarse poll would miss. Best-effort + idempotent — a per-plan failure is isolated. */
export async function pollEpicPhase(
  data: DataLayer,
  engine: Pick<EngineClient, "searchElementInstances">,
  engineRest?: EngineRest,
) {
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;
  const waveByPlan = new Map<string, { current: number | null; total: number | null }>();
  for (const w of await data
    .table<{ plan_key: string; wave_count: number | null; current_wave: number | null }>(
      "plan_wave_progress",
      "plan_key",
    )
    .all()) {
    // Coerce SQL NULL to `null` so a missing `current_wave`/`wave_count` stays MISSING through the
    // wave label — a wave number that coerced to `0` would otherwise mislabel an unknown wave as
    // `wave 1/t` (the derivation guards this too, see `toWave`, which treats `null`/`undefined` alike).
    waveByPlan.set(w.plan_key, {
      current: w.current_wave ?? null,
      total: w.wave_count ?? null,
    });
  }
  for (const status of EPIC_LIVE_STATUSES) {
    for (const plan of await plans(data).find({ status })) {
      if (!plan.process_key) continue;
      try {
        const elements = await gatherHierarchyElementInstances(engine, rest, plan.process_key);
        const phase = deriveEpicPhaseLive(elements, waveByPlan.get(plan.plan_key) ?? undefined);
        if (phase !== null && phase !== plan.epic_phase) {
          await plans(data).update(plan.plan_key, { epic_phase: phase, updated_at: now() });
        }
      } catch (err) {
        console.error(`[poller] epic phase ${plan.plan_key}: ${err}`);
      }
    }
  }
  // Terminal "Fleet dispatched" phase: a COMPLETION marker, derived from the durable terminal status
  // rather than a fleeting ACTIVE `record-results` token a coarse poll would miss (#542 review). A
  // `done` epic that dispatched ≥1 slice freezes at Dispatched; a taskless `done` and any non-`done`
  // terminal are left untouched (`deriveTerminalEpicPhase` returns null). Idempotent — writes only on
  // a real change, so a steady-state pass over already-Dispatched rows is a no-op.
  for (const plan of await plans(data).find({ status: "done" })) {
    const phase = deriveTerminalEpicPhase(plan.status, plan.task_count);
    if (phase !== null && phase !== plan.epic_phase) {
      await plans(data).update(plan.plan_key, { epic_phase: phase, updated_at: now() });
    }
  }
}

/** Poll pass (issue #624): own the taskless plan's COMPLETED → `done` transition from ENGINE truth.
 *
 * A taskless plan (`task_count = 0`, the planner emitted no tasks) is NO LONGER collapsed to terminal
 * `done` by `record-plan` — "the planner produced nothing this pass" is an INTERMEDIATE state, not an
 * ended process (the plan-fanout instance is still live and may re-plan, escalate, or be cancelled).
 * So the plan stays non-terminal (`planning`) until its process instance ACTUALLY ends, and terminal
 * `plans.status` follows engine instance liveness rather than the empty-plan heuristic that rendered
 * the epic "Done" over a live (in fact looping) instance.
 *
 * This pass owns the COMPLETED → `done` edge for such plans, mirroring the delivery-graph
 * COMPLETED → `done` transition ({@link pollDeliveryGraphPhase}): `instanceTracking`'s `onTerminated`
 * edge reconciles only TERMINATED (→ `abandoned` on `derived_status`), never COMPLETED, so a taskless
 * plan whose instance ends GREEN would otherwise stay `planning` forever. A taskful plan reaches
 * `done` through its own `record-results` finalizer, so this pass is scoped to `task_count = 0` and to
 * the live rows only. Liveness is read off the ADR-0065 derived tracking VIEW (`plansTracking`'s
 * `derived_status`), NOT the base `plans.status`: a taskless plan whose instance TERMINATED out of
 * band keeps base `status = planning`/`dispatched` while `derived_status` folds to `abandoned`, so a
 * base-status scan would re-query the engine for that already-dead row every pass forever. Skipping
 * rows whose `derived_status` is no longer live confines the engine read to genuinely-live plans and
 * never races a worker-owned terminal. Best-effort +
 * idempotent: writes only on a real COMPLETED read, so a steady-state pass over a still-active
 * instance is a no-op (the acceptance guarantee — a taskless plan is never terminal while active). */
export async function pollTasklessPlanTermination(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances">,
) {
  for (const status of EPIC_LIVE_STATUSES) {
    for (const plan of await plansTracking(data).find({ status })) {
      if (plan.task_count !== 0 || !plan.process_key) continue;
      // Base `status` is live, but the instance may have TERMINATED out of band (folding
      // `derived_status` → `abandoned`); skip such derive-only-terminal rows so the pass only
      // queries the engine for genuinely-live plans (ADR-0065).
      if (!EPIC_LIVE_STATUSES.some((s) => s === plan.derived_status)) continue;
      const processKey = plan.process_key;
      try {
        const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [processKey] });
        const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
        if (state === "COMPLETED") {
          // Guarded CAS, never a blind update: the engine read is async, so an operator decision (e.g.
          // the lock-drain abandon, `foldAbandonedPlan`) or a resubmitted incarnation can land between
          // the scan and this write. Fold only the EXACT incarnation observed, still taskless and live.
          await data
            .open()
            .exec(
              `UPDATE "plans" SET "status" = ?, "outcome" = COALESCE("outcome", ?), "updated_at" = ? WHERE "plan_key" = ? AND "process_key" = ? AND "task_count" = 0 AND "status" IN (${EPIC_LIVE_STATUSES.map(() => "?").join(", ")})`,
              ["done", "planner emitted no tasks", now(), plan.plan_key, processKey, ...EPIC_LIVE_STATUSES],
            );
        }
      } catch (err) {
        console.error(`[poller] taskless plan termination ${plan.plan_key}: ${err}`);
      }
    }
  }
}

/** Poll pass (ADR 0005 slice S5): reconcile each RUNNING delivery-graph run's derived phase from
 * engine truth, and complete it when its instance ends. A delivery graph is a DYNAMIC compiled
 * process with no happy-path host worker, so — unlike `plans`/`feature_runs`, whose spine workers
 * write their own terminal row — this pass owns both the parked-node projection AND the COMPLETED→done
 * transition (instanceTracking's `onTerminated` edge reconciles only TERMINATED, never COMPLETED, so
 * a graph that ends normally would otherwise stay `running` forever). Generalises the `epic_phase`
 * derived-phase machinery to a graph whose element ids aren't known ahead of time: the parked-node
 * label is derived from the run row's stamped `human_labels` + the instance's live USER_TASK parks.
 * The parked node is read from the unified element-instance wait-state channel
 * (`searchElementInstanceWaitStates({ waitStateType: "USER_TASK" })`, S8, #542/nano-ide#473) — the
 * Zeebe-parity source of truth now that the engine projects USER_TASK wait states (Magikcraft/nano-bpm#1042;
 * #596 reverts the #594 interim `searchUserTasks` fallback). `deriveDeliveryPhase` consumes only `elementId`.
 * Scoped to `running` rows (an `awaiting-approval` run has no instance yet), so it stays O(in-flight). */
export async function pollDeliveryGraphPhase(
  data: DataLayer,
  engine: Pick<EngineClient, "searchProcessInstances" | "searchElementInstanceWaitStates" | "searchUserTasks" | "searchVariables" | "cancelInstance" | "publishMessage" | "searchElementInstances">,
) {
  // A cancelled graph instance never reaches its steps' lock release: free (and confirm) the repo locks
  // its steps hold or queue (PR #1363 review). Throws when unconfirmed so the caller keeps the cleanup
  // retryable on the next pass.
  // Keyed by the graph RUN (its lock run-key prefix), not a rediscovered instance: an unconfirmed release
  // from an earlier pass is retried even after the cancelled instance stopped being ACTIVE.
  const releaseGraphLocks = async (runKey: string, processKey?: string): Promise<void> => {
    const lock = await releaseGraphRunLocksConfirmed(data, engine, runKey, 3, processKey);
    if (!lock.confirmed) throw new Error(`could not release the repo locks of graph run ${runKey}: ${lock.error ?? "unknown"}`);
  };
  // Owners whose engine check failed this pass: the lock sweep retains their locks (fail closed).
  const inconclusive = new Set<string>();
  for (const run of await deliveryGraphRuns(data).find({ status: "running" })) {
    if (!run.process_key) {
      // #852: a launch claim that never got an instance key within the TTL died mid-launch (the dispatch
      // process went down before deploy, so its own `markClaimFailed` never ran). Reconcile it to
      // `failed` so the cockpit stops showing a phantom in-flight run; a re-dispatch re-claims it. The
      // flip is a CAS on the snapshot we read (via `reconcileStaleLaunchClaim`), so a claim a concurrent
      // dispatch has already re-claimed between our `find()` and here is left untouched, never clobbered.
      // Reconcile-before-retire (issue #852 review — thread deliveryGraphRun.ts:180): the crash may have
      // happened AFTER `createInstance` succeeded but BEFORE the key was stamped, leaving a LIVE instance
      // executing this graph's side-effecting nodes. Retiring the row to `failed` and letting a
      // re-dispatch relaunch would then double-run those nodes. Cancel any still-ACTIVE instance of THIS
      // run (matched by its seeded `runKey` variable) BEFORE retiring the claim, so the recovery stays
      // at-most-once. Best-effort: a reconcile read failure must not wedge the pass — log and skip the
      // retire this pass (the row stays stale-claim `running` and is retried next pass). The definition
      // id is derived from the row's `digest` (`delivery-graph-<digest>`), NOT the `process_definition_id`
      // column — that column is stamped only AFTER a successful launch, so it is NULL on exactly the
      // crashed-mid-launch claim this path exists to recover.
      //
      // Fence the engine cancellation with the stale-claim CAS lease (issue #853 review — thread
      // service.ts:3077): the cancel is passed to `reconcileStaleLaunchClaim` as `finalize`, run INSIDE
      // the CAS transaction ONLY after the lease flip lands. Two races close:
      //   • a FRESH `running`/NULL-key claim (still within its TTL) is non-stale, so
      //     `reconcileStaleLaunchClaim` returns before the flip and the cancel never runs — a legitimate
      //     just-launched instance (createInstance succeeded, key stamp pending) is never cancelled; and
      //   • a concurrent dispatch that RE-CLAIMS the row first (refreshing `updated_at`) makes the CAS
      //     match zero rows, so `finalize` never runs and the live replacement is never cancelled — the
      //     retire is finalized only for the lease owner, and the lease is non-reclaimable for the
      //     cancel's duration (the flipped `failed` row fails the dispatch's `status <> 'running'` guard).
      // Best-effort: a reconcile read failure must not wedge the pass — `finalize` throws, the
      // transaction rolls back (the row stays stale-claim `running`), we log and skip the retire this
      // pass, and the next pass retries. A fail-closed `ReconcileConflictError` (an ACTIVE
      // same-definition instance with no readable run-root `runKey`, e.g. a pre-upgrade legacy original)
      // takes this same path: the retire is deferred rather than relaunching a possible duplicate.
      const cancelOriginal = async () => {
        if (!run.digest) return;
        const cancelled = await reconcileOriginalInstanceBeforeRelaunch(engine, {
          runKey: run.run_key,
          processDefinitionId: `${DELIVERY_GRAPH_PROCESS_ID}-${run.digest}`,
        });
        if (cancelled.length > 0) {
          console.error(`[poller] delivery graph ${run.run_key}: cancelled a still-running original instance before retiring the stale claim: ${cancelled.join(", ")}`);
        }
        await releaseGraphLocks(run.run_key);
      };
      try {
        await reconcileStaleLaunchClaim(data, run, cancelOriginal);
      } catch (err) {
        console.error(`[poller] delivery graph ${run.run_key}: reconcile-before-retire failed, leaving the claim for next pass: ${err}`);
      }
      continue;
    }
    const processKey = run.process_key;
    try {
      const [snapshots, parks] = await Promise.all([
        engine.searchProcessInstances({ processInstanceKeys: [processKey] }),
        engine.searchElementInstanceWaitStates({ processInstanceKey: processKey, waitStateType: "USER_TASK" }),
      ]);
      const state = snapshots.find((s) => String(s.processInstanceKey) === processKey)?.state ?? null;
      // A null snapshot read is inconclusive too: the active-element check was skipped, so the sweep
      // must retain this owner's locks rather than trust a cached terminal edge (issue #1494 review).
      if (state === null) inconclusive.add(run.run_key);
      const activeElements = await activeElementIdsOf(engine, processKey, state);
      if (activeElements.length > 0) {
        console.error(`[poller] delivery graph ${run.run_key}: engine reports ${state} for ${processKey} but ${activeElements.length} element(s) are still ACTIVE (${activeElements.join(", ")}) — holding the run running`);
      }
      const derived = deriveDeliveryPhase(state, parks, parseHumanLabels(run.human_labels), activeElements);
      // An inconclusive instance read (no snapshot for this key) skips the active-element read, so it
      // cannot confirm the mismatch has cleared: preserve any stored flag rather than clearing it and
      // flipping the effective status back to the cached terminal edge (issue #1494 review).
      // Preserve the mismatch PHASE too — the UI shows `phase`, so replacing it would hide the warning.
      const projection =
        state === null && run.engine_mismatch ? { ...derived, phase: run.phase ?? derived.phase, phase_node_id: null, engine_mismatch: run.engine_mismatch } : derived;
      // Terminal reconciliation releases the steps' repo locks FIRST (a step that held to the end, or one
      // cut off by a terminate); an unconfirmed release leaves the row `running` so the next pass retries.
      if (DELIVERY_GRAPH_TERMINAL_STATUSES.includes(projection.status)) await releaseGraphLocks(run.run_key, processKey);
      if (
        run.status !== projection.status ||
        run.phase !== projection.phase ||
        run.phase_node_id !== projection.phase_node_id ||
        (run.engine_mismatch ?? null) !== projection.engine_mismatch
      ) {
        // CAS on the snapshot we projected from (issue #1111 review): a dispatch may have settled this row
        // and launched a REPLACEMENT instance between our `find()` and here. Matching only `run_key` would
        // write the OLD instance's COMPLETED projection over the live replacement (marking it `done` and
        // inviting a duplicate dispatch), so require the row still be `running` on the observed process key.
        await data
          .open()
          .exec(
            `UPDATE "delivery_graph_runs" SET "status" = ?, "phase" = ?, "phase_node_id" = ?, "engine_mismatch" = ?, "updated_at" = ? WHERE "run_key" = ? AND "status" = 'running' AND "process_key" = ?`,
            [projection.status, projection.phase, projection.phase_node_id, projection.engine_mismatch, now(), run.run_key, processKey],
          );
      }
    } catch (err) {
      inconclusive.add(run.run_key);
      console.error(`[poller] delivery graph ${run.run_key}: ${err}`);
    }
  }
  // Issue #1494: a run stored terminal (`done`/`abandoned`) while its instance still had ACTIVE elements
  // — misclassified before the mismatch guard existed — is reopened to `running` so the pass above follows
  // it from the next poll. Scoped to UNACKNOWLEDGED terminal rows (an operator-dismissed run is filed
  // history), so the scan stays bounded by the Active grid rather than all of history.
  // Filtered IN the database (PR #1500 review) so a poll never materialises dismissed history.
  const unacknowledgedTerminal = await data
    .open()
    .query<DeliveryGraphRun>(
      `SELECT * FROM "delivery_graph_runs" WHERE "status" IN ('done', 'abandoned') AND "acknowledged_at" IS NULL AND "process_key" IS NOT NULL`,
    );
  for (const run of unacknowledgedTerminal) {
    try {
      if (await reopenMisclassifiedTerminalRun(data, engine, run)) {
        console.error(`[poller] delivery graph ${run.run_key}: reopened a ${run.status} run whose instance ${run.process_key} still has ACTIVE elements`);
      }
    } catch (err) {
      inconclusive.add(run.run_key);
      console.error(`[poller] delivery graph ${run.run_key}: ${err}`);
    }
  }
  // Lock-row sweep (PR #1363 review): reclaims graph-step locks of runs that left `running` without this
  // pass (orphaned by the instance reconciler) or that a delayed acquire inserted after terminal cleanup.
  // Runs LAST (issue #1494 review): the passes above flag/reopen engine-state mismatches first, so the
  // sweep's mismatch-aware liveness never reclaims the locks of a run whose gates are still ACTIVE.
  try {
    await sweepStrandedGraphLocks(data, engine, inconclusive);
  } catch (err) {
    console.error(`[poller] delivery graph lock sweep: ${err}`);
  }
}

/** Poll pass (ADR 0005 Decision 7): age out staged delivery-graph proposals whose TTL has elapsed by
 * flipping them to `expired`, so they drop out of the cockpit's staged grid rather than lingering there
 * only to fail dispatch. The grid filters purely on `status = 'staged'` (its datasource cannot express an
 * `expires_at > now` comparison), so this reconciliation sweep is what realises the proposal TTL. It is
 * data-only and idempotent — a proposal already terminal is left untouched. */
export async function pollDeliveryProposals(data: DataLayer) {
  try {
    await sweepExpiredProposals(data);
  } catch (err) {
    console.error(`[poller] delivery graph proposals sweep: ${err}`);
  }
}

/** Budget for the optional probe-number lookup in {@link readinessPreflightLabel}: well under the 15 s task
 *  deadline, so a slow full-value read drops only the `probe #N` tag, never the known blocker. */
export const PROBE_POSITION_LOOKUP_DEADLINE_MS = 3_000;

/** The "waiting on …" clause for a parked feature-preflight `readiness-escalation-pf` task (issue #1350).
 *  Reads the probe that timed out from the task's own element-instance scope (`escalatedProbe`); when
 *  that can't be resolved, names the run's configured `readinessProbes` as configured prerequisites. A
 *  search row the engine clipped (`isTruncated`) is re-read in full via `fetchFull`. `null` when nothing
 *  is readable. */
export async function readinessPreflightLabel(
  engine: Pick<EngineClient, "searchVariables" | "searchElementInstanceWaitStates">,
  processInstanceKey: string,
  userTaskKey: string,
  fetchFull: (variableKey: string) => Promise<string | undefined>,
  opts: {
    /** The task's element instance when the discovery surface already reported it: skips the wait-state
     *  lookup entirely (some gateways reject its `USER_TASK` filter). */
    elementInstanceKey?: string;
    /** Per-poll memo of the instance's USER_TASK wait states, so sibling escalations share ONE lookup. */
    waitStates?: Map<string, Promise<readonly { waitStateType?: string; userTaskKey?: string | number | null; elementInstanceKey?: string | number | null }[]>>;
    /** Per-poll memo of the instance's configured-prerequisites label, so sibling tasks on a pre-#1350
     *  definition (no `escalatedProbe`) fetch and decode `readinessProbes` ONCE per instance per poll. */
    configuredLabels?: Map<string, Promise<string | null>>;
    /** Per-poll memo of the instance's decoded `readinessProbes` list and its probe→position index, so N
     *  parked tasks on one instance read and scan the list ONCE per poll. */
    configuredProbes?: Map<string, Promise<{ list: unknown[]; index: Map<string, number[]> } | null>>;
  } = {},
): Promise<string | null> {
  // A blank owning instance key would reach the variable search as an empty filter, which adapters drop:
  // the query would then match ANOTHER run's probes. Fail closed before any lookup.
  processInstanceKey = processInstanceKey.trim();
  if (!processInstanceKey) return null;
  const decodeRow = async (row: { value: string; isTruncated?: boolean; variableKey?: string } | undefined): Promise<unknown> => {
    if (!row) return undefined;
    let raw: string | undefined = row.value;
    if (row.isTruncated === true) raw = row.variableKey ? await fetchFull(row.variableKey) : undefined;
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  };
  // The timed-out probe's 1-based position in the configured list, so same-origin http probes stay
  // distinguishable. Only http probes need it (other kinds name their own target); it is read only then,
  // and only a UNIQUE structural match counts — an ambiguous or failed lookup omits the number.
  // The configured list is read and indexed ONCE per instance per poll (shared via `opts.configuredProbes`
  // across sibling tasks), and reused by the configured-prerequisites fallback below.
  const configuredProbes = (): Promise<{ list: unknown[]; index: Map<string, number[]> } | null> => {
    let pending = opts.configuredProbes?.get(processInstanceKey);
    if (!pending) {
      pending = (async () => {
        const rows = await engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name: "readinessProbes" });
        const list = await decodeRow(rows.find((r) => r.name === "readinessProbes"));
        if (!Array.isArray(list)) return null;
        const index = new Map<string, number[]>();
        for (const [i, p] of list.entries()) {
          const k = JSON.stringify(p);
          index.set(k, [...(index.get(k) ?? []), i + 1]);
        }
        return { list, index };
      })();
      opts.configuredProbes?.set(processInstanceKey, pending);
    }
    return pending;
  };
  const positionOf = async (probe: unknown): Promise<number | null> => {
    // Every kind needs it: http shows only its origin, a redacted target nothing, and an issue and an epic
    // probe on one issue share a label — while Acknowledge affects only this task's probe.
    // Bounded well inside the task's budget: a slow lookup omits the number rather than delaying the
    // known blocker past the task deadline (the question must still name it).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROBE_POSITION_LOOKUP_DEADLINE_MS);
    });
    try {
      const configured = await Promise.race([configuredProbes(), timeout]);
      const hits = configured?.index.get(JSON.stringify(probe)) ?? [];
      return hits.length === 1 ? (hits[0] ?? null) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    let scopeKey = opts.elementInstanceKey?.trim() ?? "";
    if (!scopeKey) {
      let pending = opts.waitStates?.get(processInstanceKey);
      if (!pending) {
        pending = engine.searchElementInstanceWaitStates({ processInstanceKey, waitStateType: "USER_TASK" });
        opts.waitStates?.set(processInstanceKey, pending);
      }
      const parks = await pending;
      const park = parks.find((p) => p.waitStateType === "USER_TASK" && String(p.userTaskKey ?? "") === userTaskKey);
      scopeKey = park?.elementInstanceKey == null ? "" : String(park.elementInstanceKey);
    }
    if (scopeKey) {
      const rows = await engine.searchVariables({ processInstanceKey, scopeKey, name: "escalatedProbe" });
      const probe = await decodeRow(rows.find((r) => r.name === "escalatedProbe"));
      const label = probe === undefined || probe === null ? null : readinessWaitLabel([probe], "blocker", await positionOf(probe));
      if (label) return label;
    }
  } catch (err) {
    console.error(`[poller] readiness preflight escalated probe (${processInstanceKey}): ${err}`);
  }
  try {
    // A pre-#1350 run has no `escalatedProbe`, but each multi-instance iteration still carries its own
    // `probe`: read it through the task's effective scope chain before falling back to the root list.
    const rows = await engine.searchVariables({ processInstanceKey, userTaskKey, name: "probe" });
    const probe = await decodeRow(rows.find((r) => r.name === "probe" && (r.processInstanceKey === undefined || String(r.processInstanceKey) === processInstanceKey)));
    const label = probe === undefined || probe === null ? null : readinessWaitLabel([probe], "blocker", await positionOf(probe));
    if (label) return label;
  } catch (err) {
    console.error(`[poller] readiness preflight task probe (${processInstanceKey}): ${err}`);
  }
  const readConfigured = async (): Promise<string | null> => {
    const configured = await configuredProbes();
    return configured ? readinessWaitLabel(configured.list, "configured") : null;
  };
  let configured = opts.configuredLabels?.get(processInstanceKey);
  if (!configured) {
    configured = readConfigured();
    opts.configuredLabels?.set(processInstanceKey, configured);
  }
  return await configured;
}

/** The full-value variable reader bound to a poll's raw-REST context, so a clipped variable is re-read
 *  from the SAME engine (address + auth) the poll searched, not the process-wide defaults. */
export function fullVariableReader(
  engineRest?: EngineRest,
  fetchImpl?: typeof fetch,
): (variableKey: string) => Promise<string | undefined> {
  return (k) => fetchFullVariableValue(k, { restAddress: engineRest?.restAddress, auth: engineRest?.auth, fetchImpl });
}

/** Options for the escalation-inbox reconcile ({@link reconcileEscalationInbox} / {@link pollUserTasks}). */
export interface UserTaskReconcileOpts {
  /** PR conversation-comment reader for the human-assessment marker resume (issue #1037). Defaults
   *  to the GitHub reader when `githubToken` is set; absent both, no marker resume is attempted. */
  readAssessmentComments?: (repo: string, prNumber: number) => Promise<IssueComment[] | null>;
  githubToken?: string;
  /** Full-value read for a variable the engine search clipped (`isTruncated`); defaults to the
   *  engine REST `GET /variables/{key}` with the canonical engine auth. A test seam. */
  fetchFullVariable?: (variableKey: string) => Promise<string | undefined>;
}

/** The outcome of one escalation-inbox reconcile: the desired (engine-open, enriched) rows, and whether
 *  the engine open set was COMPLETE (deletes are applied only then). */
export interface EscalationInboxReconcile {
  desired: UserTaskRow[];
  complete: boolean;
  /** PR answer tasks parked on a human assessment, whose GitHub marker read is deferred to the caller. */
  assessmentCandidates: AssessmentCandidate[];
}

/** A parked PR answer task awaiting a `nano-assessment: accept <head>` marker (issue #1037). */
export interface AssessmentCandidate {
  userTaskKey: string;
  elementId: string;
  processInstanceKey: string;
  repo: string;
  prNumber: number;
  head: string;
  subjectKey: string;
}

/** Upper bound on the shared reconcile's engine sweep (issue #1479 review). */
export const ESCALATION_RECONCILE_SWEEP_TIMEOUT_MS = 60_000;

/** Upper bound on ONE task's enrichment inside the shared reconcile (issue #1479 review). Mutable only so
 * tests can shorten it; a timed-out enrichment is treated exactly like a failed one. */
export const escalationEnrichmentTimeout = { ms: 15_000 };

/** Shared per-pass time budget for the feature-preflight blocker lookups (issue #1520): `pollUserTasks`
 * would otherwise await each parked preflight task's lookup in turn, and a clipped row's full-value read
 * can take seconds each. Once spent, the remaining tasks use the subject's fallback label without a
 * lookup. Mutable only so tests can shorten it. */
export const readinessPreflightPassBudget = { ms: 10_000 };

let escalationInboxInflight: Promise<EscalationInboxReconcile> | null = null;

/** Reconcile the `user_tasks` escalation read model against the ENGINE's open user tasks (issue #1479).
 *
 * The ONE canonical ingestion path for the escalation inbox / `escalations list`. It is engine-only and
 * GitHub-independent (the assessment-marker read is deferred to `pollUserTasks`), so it is run from THREE places:
 * the main poll pass (`pollUserTasks`), a dedicated engine-only loop in `main.ts` that is NOT queued
 * behind the GitHub-consuming stages (on 2026-12-18 a pass stalled on GitHub timeouts and the inbox
 * stopped ingesting for an hour while the engine held 38 open escalations), and `listEscalations` when
 * the engine reports an open task the read model lacks (read-time adoption).
 *
 * Single-flight: a call while another is running joins it rather than starting a second, concurrent
 * insert/delete plan over the same rows. */
export function reconcileEscalationInbox(
  data: DataLayer,
  engine: EngineClient,
  engineRest?: EngineRest,
  fetchFullVariable?: (variableKey: string) => Promise<string | undefined>,
): Promise<EscalationInboxReconcile> {
  if (escalationInboxInflight) return escalationInboxInflight;
  const run = reconcileEscalationInboxPass(data, engine, engineRest, fetchFullVariable).finally(() => {
    escalationInboxInflight = null;
  });
  escalationInboxInflight = run;
  return run;
}

async function reconcileEscalationInboxPass(
  data: DataLayer,
  engine: EngineClient,
  engineRest: EngineRest | undefined,
  fetchFullVariable: ((variableKey: string) => Promise<string | undefined>) | undefined,
): Promise<EscalationInboxReconcile> {
  const at = now();
  // Raw-REST context (present in production; the reduced-capability seam host passes no `engineRest`) —
  // used by the engine-first sweep AND the escalation self-heal's callActivity-hierarchy confirmation.
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;

  // ── Enrichment: subject descriptors keyed by the ENGINE process-instance the task parks on ────────
  // Built from EVERY subject row (regardless of status), so a task on a subject whose row already went
  // terminal is still enriched from it. `activeConformanceReviews` carries the retro instance + audit
  // summary for the `conformance-escalation` ack (its instance is tracked on `plan_conformance`, not a
  // delivery aggregate).
  interface Subject {
    type: "feature" | "plan" | "pr" | "delivery" | "friction" | "triage";
    key: string;
    title?: string | null;
    url?: string | null;
    deliveryLabel?: string | null;
    conformanceSummary?: string | null;
    /** The parked human-node instruction labels for a delivery run, keyed by user-task element id
     *  (`delivery-human-task__<node>`) — the run row's stamped `human_labels`, denormalised so the
     *  Tasks-inbox "Decision context" can explain a parked delivery-graph `human` node (issue #772). */
    humanLabels?: Record<string, string>;
    /** The subject's at-a-glance "waiting on <capability> · …" rollup, denormalised for the readiness
     *  escalation question (issue #674): the wait-gate projection on `plans.wait_gate_label`, or the
     *  feature run's `delivery_label` for the inline preflight. */
    waitGateLabel?: string | null;
    /** A friction sweep's operator summary (issue #1073). */
    frictionSummary?: string | null;
    /** An issue-triage run's before-video review context (issue #1157). */
    triageReview?: string | null;
    /** A merged PR's follow-up review question (issue #1259). */
    followUpQuestion?: string | null;
  }
  const subjectByInstance = new Map<string, Subject>();
  for (const run of await featureRuns(data).all()) {
    if (run.process_key) {
      subjectByInstance.set(run.process_key, { type: "feature", key: run.feature_key, title: run.title, url: run.issue_url, deliveryLabel: run.delivery_label, waitGateLabel: run.delivery_label });
    }
  }
  for (const plan of await plans(data).all()) {
    if (plan.process_key) subjectByInstance.set(plan.process_key, { type: "plan", key: plan.plan_key, title: plan.title, url: plan.issue_url, waitGateLabel: plan.wait_gate_label });
  }
  for (const pr of await prs(data).all()) {
    if (pr.process_key) subjectByInstance.set(pr.process_key, { type: "pr", key: pr.pr_key, title: pr.title, url: pr.url });
  }
  for (const review of await activeConformanceReviews(data)) {
    if (!review.process_key) continue;
    const plan = await plans(data).get(review.plan_key);
    subjectByInstance.set(review.process_key, { type: "plan", key: review.plan_key, title: plan?.title ?? null, url: plan?.issue_url ?? null, conformanceSummary: review.summary });
  }
  // A delivery-graph `human` node parks on its run's engine instance; enrich from the run row so the
  // Tasks inbox shows the graph's title (its `run_key` as the stable subject key), mirroring the
  // feature/plan/pr enrichment. The row's inlined `delivery-human-task__<node>` id is recognised by
  // the shared `userTaskKindLabel` predicate, and buckets as `delivery` (below).
  for (const run of await deliveryGraphRuns(data).all()) {
    if (run.process_key) subjectByInstance.set(run.process_key, { type: "delivery", key: run.run_key, title: run.title, url: null, humanLabels: parseHumanLabels(run.human_labels) });
  }

  // A friction-sweep summary (issue #1073) parks on the sweep's own instance — the sweep row is keyed by
  // it. Its "Decision context" is the same summary (with every opened/updated issue link) the form renders.
  for (const sweep of await frictionSweeps(data).all()) {
    subjectByInstance.set(sweep.sweep_key, {
      type: "friction",
      key: sweep.sweep_key,
      title: `Friction sweep ${sweep.window_start} → ${sweep.window_end}`,
      url: `${frictionAppBaseUrl()}/app/pages/friction`,
      frictionSummary: frictionSweepSummary(sweep, frictionAppBaseUrl()),
    });
  }

  // An issue-triage run's before-video review (issue #1157) parks on the run's own instance.
  for (const run of await triageRuns(data).all()) {
    if (run.process_key) {
      subjectByInstance.set(run.process_key, { type: "triage", key: run.triage_key, title: run.title, url: run.issue_url, triageReview: triageReviewQuestion(run) });
    }
  }

  // A merged PR's follow-up review (issue #1259) parks on its own `followup-review` instance; its subject
  // is the merged PR and its "Decision context" lists the deferred follow-ups.
  for (const r of await followUpReviewSubjects(data)) {
    const pr = parsePr(r.prKey);
    subjectByInstance.set(r.processKey, { type: "pr", key: r.prKey, title: `Follow-ups of ${r.prKey}`, url: pr ? `https://github.com/${pr.repo}/pull/${pr.number}` : null, followUpQuestion: r.question });
  }

  // Per-element subject type for an ORPHANED task (no subject row) — the kind implies its aggregate even
  // when tracking is lost, so the fallback row still buckets correctly on the page.
  const DEFAULT_SUBJECT_TYPE: Readonly<Record<string, "feature" | "plan" | "pr" | "friction" | "triage">> = {
    [FRICTION_SUMMARY_ELEMENT]: "friction",
    [TRIAGE_REVIEW_ELEMENT]: "triage",
    [FEATURE_ESCALATION_ELEMENT]: "feature",
    [HUMAN_ESCALATION_ELEMENT]: "feature",
    [FEATURE_BLOCKED_ELEMENT]: "feature",
    [PLAN_REVIEW_ELEMENT]: "plan",
    [TRIAL_MERGE_ELEMENT]: "plan",
    [CONFORMANCE_ESCALATION_ELEMENT]: "plan",
    [READINESS_ESCALATION_PF_ELEMENT]: "feature",
    [READINESS_ESCALATION_ELEMENT]: "plan",
    [LOCK_DRAIN_ESCALATION_ELEMENT]: "feature",
    [PR_WAIT_ANSWER_ELEMENT]: "pr",
    [PR_WAIT_MERGE_ANSWER_ELEMENT]: "pr",
    [PR_MERGE_APPROVAL_ELEMENT]: "pr",
    // The batched issue-labelling review (issue #896) has no subject row: its subject is the triage
    // instance itself (`subjectKey` falls back to the process instance key).
    [ISSUE_LABELLING_REVIEW_ELEMENT]: "triage",
    [FOLLOWUP_REVIEW_ELEMENT]: "pr",
  };

  // PR subject recovery for an instance NO row tracks (issue #940): a PR's `process_key` names only ONE
  // loop instance at a time, but a merge-loop can still be parked on `wait-merge-answer` after the row was
  // re-pointed (a reconverge hand-back, a re-submit, a repeated `startMerge`). Keyed by the instance, that
  // task fell back to `subject_key = processInstanceKey`, so it was missing from `/app/api/escalations`
  // and from `/status` `openEscalation` while the row read `escalated`. Every review/merge-loop instance
  // is seeded with its `prKey`, so recover the subject from that variable — the PR's ONE canonical key.
  const prSubjectByPrKey = new Map<string, Subject>();
  for (const pr of await prs(data).all()) {
    prSubjectByPrKey.set(pr.pr_key, { type: "pr", key: pr.pr_key, title: pr.title, url: pr.url });
  }
  // Recovery is keyed on the OWNING instance, never on the PR alone: a PR can carry several open
  // escalations from different (replaced) loop instances, so an old parked task must read ITS OWN
  // escalation (the instance's seeded `escalationId`), never the PR's newest one — otherwise it could
  // surface (and, via an accepted assessment marker, auto-complete on) a replacement instance's question.
  const recoveredByInstance = new Map<string, { prKey: string | null; escalationId: number | null }>();
  const recoveredEscalationIdByInstance = new Map<string, number | null>();
  const prSubjectFromInstanceVars = async (elementId: string, processInstanceKey: string): Promise<Subject | undefined> => {
    if (DEFAULT_SUBJECT_TYPE[elementId] !== "pr" || !processInstanceKey) return undefined;
    if (typeof engine.searchVariables !== "function") return undefined;
    let rec = recoveredByInstance.get(processInstanceKey);
    if (rec === undefined) {
      rec = { prKey: null, escalationId: null };
      try {
        for (const name of ["prKey", "escalationId"]) {
          const rows = await engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name });
          for (const row of rows) {
            if (row.name !== name || String(row.scopeKey) !== processInstanceKey) continue;
            const v: unknown = JSON.parse(row.value);
            if (name === "prKey" && typeof v === "string" && v.trim() !== "") rec.prKey = v.trim();
            if (name === "escalationId" && typeof v === "number" && Number.isInteger(v)) rec.escalationId = v;
          }
        }
      } catch (err) {
        console.error(`[poller] PR subject recovery (${processInstanceKey}): ${err}`);
      }
      recoveredByInstance.set(processInstanceKey, rec);
    }
    if (rec.prKey === null) return undefined;
    recoveredEscalationIdByInstance.set(processInstanceKey, rec.escalationId);
    return prSubjectByPrKey.get(rec.prKey) ?? { type: "pr", key: rec.prKey, title: null, url: null };
  };

  // The SINGLE enrichment derivation both discovery paths feed: resolve one open escalation task (by
  // element + the instance it parks on) into its desired-row context, enriching from its subject row
  // when the instance is tracked or a per-kind fallback when it is orphaned. Returns `null` for a
  // non-escalation element (the leak guard) so an arbitrary internal user task can never reach the inbox.
  //
  // Parent/root correlation (#603/#633): a task parked inside a callActivity CHILD instance (the shared
  // `human-escalation`/`implement-cell` cells, ADR 0006 S4) has a `processInstanceKey` no subject row
  // tracks — its owning feature/plan run is the PARENT run, tracked under the `rootProcessInstanceKey`
  // the engine reports (Magikcraft/nano-bpm#977). So the subject resolves off the DIRECT instance first
  // and falls back to the ROOT (top-level ancestor) instance, correlating the child-instance escalation
  // back to the parent run rather than stranding it as an orphan.
  // One wait-state lookup per instance per poll, shared by sibling readiness escalations (#1350 review).
  const waitStatesByInstance = new Map<string, Promise<readonly { waitStateType?: string; userTaskKey?: string | number | null; elementInstanceKey?: string | number | null }[]>>();
  const configuredLabelsByInstance = new Map<string, Promise<string | null>>();
  const configuredProbesByInstance = new Map<string, Promise<{ list: unknown[]; index: Map<string, number[]> } | null>>();
  // Issue #1520: ONE time budget shared by every preflight blocker lookup in this pass. It starts at the
  // FIRST lookup (not pass start), so slow discovery/enrichment never pre-spends it.
  let preflightDeadline: number | null = null;
  const contextFor = async (elementId: string, userTaskKey: string, processInstanceKey: string, rootProcessInstanceKey: string, formKey: string, elementInstanceKey = ""): Promise<UserTaskContext | null> => {
    if (userTaskKindLabel(elementId) === undefined) return null;
    const root = rootProcessInstanceKey.trim();
    const subj =
      subjectByInstance.get(processInstanceKey) ??
      (root && root !== processInstanceKey ? subjectByInstance.get(root) : undefined) ??
      (await prSubjectFromInstanceVars(elementId, processInstanceKey));
    // Orphaned-task fallback: the kind implies its aggregate even when no subject row references the
    // instance. A delivery-human node's id is inlined (`delivery-human-task__<node>`), so its bucket is
    // derived from the predicate rather than the static per-element table.
    const subjectType = subj?.type ?? DEFAULT_SUBJECT_TYPE[elementId] ?? (isDeliveryHumanElement(elementId) ? "delivery" : "plan");
    const subjectKey = subj?.key ?? processInstanceKey;
    // Denormalise the engine `formKey` so the collapsed Tasks grid renders the deployed `.form` per row
    // (issue #461). Prefer the engine-resolved key the search reported; fall back to the fixed-form kind's
    // static `.form` linkage (`escalationFormId`) when the search omitted it — the delivery-graph `human`
    // node has no static form (varies per node), so it relies wholly on the engine-reported key.
    const resolvedFormKey = formKey.trim() || escalationFormId(elementId) || null;
    let question: string | null = null;
    switch (elementId) {
      case FEATURE_ESCALATION_ELEMENT:
      case HUMAN_ESCALATION_ELEMENT:
        // The escalate arm writes the synthesised question to `feature_escalations` keyed by the subject
        // (a standalone slice's `feature_key`, or the epic's `plan_key` for a plan-embedded slice, which
        // has no standalone `feature_runs` row) — the same key `subjectKey` resolves to for either subject.
        // The shared `human-escalation` cell (`escalation`) is the same feature-escalation task relocated
        // into a callActivity child, so it reads the SAME `feature_escalations` log via the correlated
        // (parent/root) subject.
        question = latestFeatureEscalationQuestion(await featureEscalations(data).find({ feature_key: subjectKey }));
        break;
      case FEATURE_BLOCKED_ELEMENT:
        // Issue #1081: record-feature appends the run's reported question/summary (never blank) as the
        // newest `feature_escalations` row on a `blocked` outcome; fall back to the delivery label, then
        // the canonical static reason, so the operator never sees a blank question.
        question =
          latestFeatureEscalationQuestion(await featureEscalations(data).find({ feature_key: subjectKey })) ??
          subj?.deliveryLabel ??
          blockedFeatureQuestion({});
        break;
      case PLAN_REVIEW_ELEMENT:
        question = latestPlanReviewFindings(await planReviews(data).find({ plan_key: subjectKey }));
        break;
      case TRIAL_MERGE_ELEMENT:
        question = latestTrialMergeQuestion(await trialMergeAudits(data, subjectKey));
        break;
      case PR_WAIT_ANSWER_ELEMENT:
      case PR_WAIT_MERGE_ANSWER_ELEMENT:
        if (recoveredEscalationIdByInstance.has(processInstanceKey)) {
          // A recovered (untracked) instance reads ONLY its own escalation; on a missing/mismatched id the
          // question is the explicit unavailable marker, so no steward/automated completer can take it.
          const ownId = recoveredEscalationIdByInstance.get(processInstanceKey);
          const own = ownId == null ? [] : (await prEscalations(data).find({ pr_key: subjectKey, status: "open" })).filter((r) => r.id === ownId);
          // An unidentifiable owner is EXPLICITLY unavailable (not null): it keeps the task human-only.
          question = latestOpenEscalationQuestion(own) ?? ESCALATION_CONTEXT_UNAVAILABLE_QUESTION;
        } else {
          question = latestOpenEscalationQuestion(await prEscalations(data).find({ pr_key: subjectKey, status: "open" }));
        }
        break;
      case FRICTION_SUMMARY_ELEMENT:
        question = subj?.frictionSummary ?? null;
        break;
      case TRIAGE_REVIEW_ELEMENT:
        question = subj?.triageReview ?? null;
        break;
      case FOLLOWUP_REVIEW_ELEMENT:
        question = subj?.followUpQuestion ?? null;
        break;
      case CONFORMANCE_ESCALATION_ELEMENT:
        question = conformanceEscalationQuestion(subj ? { summary: subj.conformanceSummary } : undefined);
        break;
      case READINESS_ESCALATION_PF_ELEMENT:
      case READINESS_ESCALATION_ELEMENT:
        // The leading readiness/capability gate stalled: surface WHAT it is waiting on. The wait-gate
        // projection already rendered that clause on the subject row (`plans.wait_gate_label`, or the
        // feature preflight's `delivery_label`), with a static readiness-stalled fallback (#674).
        if (elementId === READINESS_ESCALATION_PF_ELEMENT) {
          // Issue #1350 review: derive the feature preflight's blocker clause from the instance's OWN probes
          // at the moment it is parked, never a persisted `delivery_label` (stale once the preflight exits).
          // Prefer the ONE probe whose timeout opened THIS task (`escalatedProbe`, local to the user task's
          // element instance); fall back to the root `readinessProbes` list, labelled as configured
          // prerequisites (not current blockers). Fail-open to the subject's label.
          let pfLabel: string | null = null;
          preflightDeadline ??= Date.now() + readinessPreflightPassBudget.ms;
          const remaining = preflightDeadline - Date.now();
          if (remaining > 0) {
            try {
            let budgetTimer: ReturnType<typeof setTimeout> | undefined;
            const budget = new Promise<null>((resolve) => {
              budgetTimer = setTimeout(() => resolve(null), remaining);
            });
            pfLabel = await Promise.race([budget, readinessPreflightLabel(engine, processInstanceKey, userTaskKey, fetchFullVariable ?? (engineRest ? fullVariableReader(engineRest) : async () => undefined), {
              elementInstanceKey,
              waitStates: waitStatesByInstance,
              configuredLabels: configuredLabelsByInstance,
              configuredProbes: configuredProbesByInstance,
            })]).finally(() => clearTimeout(budgetTimer));
          } catch (err) {
            console.error(`[poller] readiness preflight probes (${processInstanceKey}): ${err}`);
          }
          }
          question = readinessEscalationQuestion(pfLabel ?? subj?.waitGateLabel ?? null, "feature-preflight");
        } else {
          question = readinessEscalationQuestion(subj?.waitGateLabel ?? null, "readiness-gate");
        }
        break;
      case LOCK_DRAIN_ESCALATION_ELEMENT:
        question = lockDrainEscalationQuestion(subj?.key?.match(/^([^/#\s]+\/[^/#\s]+)#/)?.[1] ?? null);
        break;
      case ISSUE_LABELLING_REVIEW_ELEMENT:
        // The low-confidence proposals this triage instance parked, read from the decision ledger.
        question = labellingReviewQuestion(await escalatedForInstance(data, processInstanceKey));
        break;
    }
    // A delivery-graph `human` node's user-task id is inlined per node (`delivery-human-task__<node>`
    // and its `…__esc` twin), so it can't be a static `case` above (issue #772). Fill its "Decision
    // context" from the run's stamped `human_labels` — otherwise the panel is blank and, because this
    // surface seeds no form variables, the operator has no idea what the run is waiting on. A URL the
    // author embedded in the node instruction is lifted onto `subject_url` so the row's "Link" column /
    // detail link is clickable (issue #813); a delivery run carries no other subject URL (`subj.url` is
    // null), so this is the only link a delivery human task can offer.
    let deliverySubjectUrl: string | null = null;
    if (question === null && isDeliveryHumanElement(elementId)) {
      let livePrompt: string | null = null;
      if (needsLiveDeliveryPrompt(subj?.humanLabels, elementId)) {
        // An agent/wait/connector escalation twin: read the task's OWN compiler-rendered `prompt`, local
        // to the user task's element instance (fail-open to the static fallback on any read error).
        try {
          const [ei] = await engine.searchElementInstances({ processInstanceKey, elementId, state: "ACTIVE" });
          if (ei) {
            const [row] = await engine.searchVariables({ scopeKey: String(ei.elementInstanceKey), name: "prompt" });
            livePrompt = decodeLivePrompt(row);
          }
        } catch (err) {
          console.error(`[poller] delivery escalation prompt (${processInstanceKey}/${elementId}): ${err}`);
        }
      }
      question = deliveryHumanContextQuestion(subj?.humanLabels, elementId, livePrompt);
      deliverySubjectUrl = deliveryHumanContextUrl(subj?.humanLabels, elementId);
    }
    return { userTaskKey, elementId, subjectType, subjectKey, subjectTitle: subj?.title ?? null, subjectUrl: subj?.url ?? deliverySubjectUrl, question, processKey: processInstanceKey, formKey: resolvedFormKey };
  };

  // Desired set, deduped by completable key (a task is open at most once; guard a page overlap / a
  // subject seen under two statuses mid-pass).
  const desiredByKey = new Map<string, UserTaskRow>();
  // Keys auto-resumed from a durable adjudication this pass (issue #806). The reduced-capability scan
  // visits each instance twice (direct + callActivity hierarchy), and both queries snapshot the task
  // BEFORE the resume removes it, so the second visit would otherwise re-attempt a now-gone completion
  // and fall through to projecting the very row we just retired. Recording the key keeps the resume
  // one-shot and out of the inbox.
  const resumedByKey = new Set<string>();
  const assessmentCandidates: AssessmentCandidate[] = [];
  // `live()` turns false once the per-task enrichment bound fires: a timed-out enrichment that later
  // resumes must not apply late mutations (project a row, record a resume, queue an assessment, or
  // auto-complete a task) on top of the fallback decision already taken for it.
  const project = async (elementId: string | undefined, userTaskKey: string, processInstanceKey: string, rootProcessInstanceKey: string, formKey: string, live: () => boolean, elementInstanceKey = "") => {
    if (!elementId) return;
    const rowKey = userTaskKey.trim();
    if (!rowKey || desiredByKey.has(rowKey) || resumedByKey.has(rowKey)) return;
    const ctx = await contextFor(elementId, userTaskKey, processInstanceKey, rootProcessInstanceKey, formKey, elementInstanceKey);
    if (!ctx || !live()) return;
    // Durable adjudication auto-resume (issue #806): before surfacing a NEW convergence `wait-answer`
    // to a human, check whether THIS PR already has a settled adjudication for the SAME question
    // (canonical `questionFingerprint`). If it does, resume the loop with the recorded answer through
    // the canonical `completeUserTaskAttributed` door — attributed to the prior adjudicator and marked
    // `auto_applied` (a machine replay, reversible so a human can still override) so it is never
    // laundered into a first-hand irreversible human authority (Copilot review of #806) — instead of
    // re-parking a human on an already-answered question (PR #800 / proc 46310: the same design
    // question escalated at round 2 and again at round 13). Scoped to the review loop's `wait-answer`
    // on a real PR key; on any resolution failure the task still projects, so an un-resumable question
    // always reaches a human (fail-open to the human).
    // HUMAN-ASSESSMENT RESUME (issue #1037): a PR escalation parked on a human assessment of a
    // "Needs a closer look" verdict for head H resumes as soon as a trusted human posts the
    // `nano-assessment: accept <H>` PR comment — the canonical poller observes the marker and completes
    // the parked task through the ONE attributed human door, attributed to the marker's author, so the
    // resumed `pr.merge` sees a first-hand human acceptance of THIS park. On the convergence loop's
    // `wait-answer` the completion carries `assessmentResume`, routing the token straight back to the
    // converge-gate (which re-checks the marker for the current head) instead of dispatching another
    // review round whose push would invalidate the accepted head. Such a task is human-only, so the
    // adjudication auto-resume below never replays onto it. Any read/complete failure fails open to the
    // inbox (the task still projects).
    const assessedHead = assessmentHeadFromQuestion(ctx.question);
    if (assessedHead !== null) {
      const pr = ctx.subjectType === "pr" ? parsePr(ctx.subjectKey) : null;
      // The GitHub marker read is DEFERRED out of this shared, single-flighted reconcile (issue #1479
      // review): a stalled GitHub read here would block every joiner (the engine-only timer and
      // read-time adoption). The task projects now; `pollUserTasks` reads the marker afterwards.
      if (pr && (elementId === PR_WAIT_ANSWER_ELEMENT || elementId === PR_WAIT_MERGE_ANSWER_ELEMENT)) {
        assessmentCandidates.push({ userTaskKey: rowKey, elementId, processInstanceKey, repo: pr.repo, prNumber: pr.number, head: assessedHead, subjectKey: ctx.subjectKey });
      }
    }
    if (assessedHead === null && elementId === PR_WAIT_ANSWER_ELEMENT && ctx.subjectType === "pr" && ctx.question && parsePr(ctx.subjectKey)) {
      try {
        // The adjudication LOOKUP lives inside this fail-open `try` (not just the resume) so a transient
        // `pr_adjudications.find` error never rejects `project` and aborts `pollUserTasks` mid-pass — the
        // task still projects and the question always reaches a human (SPEC: adjudication-resolution
        // failures fail open to the human).
        const adjudication = matchAdjudication(await prAdjudications(data).find({ pr_key: ctx.subjectKey }), ctx.question);
        // Only auto-resume when the prior adjudicator's provenance is KNOWN. A settled row with a blank
        // `adjudicated_by` (completed out of band, so `latestAdjudicator` returned no actor) must NOT be
        // manufactured into a synthetic `human` actor — that would audit an unknown-provenance replay as
        // a first-hand human decision. Fail open to a fresh human task instead (Copilot review of #806).
        const adjudicatedBy = adjudication?.adjudicated_by?.trim();
        if (!live()) return;
        if (adjudication && adjudicatedBy) {
          const resumed = await completeEscalationAutoApplied(data, engine, {
            userTaskKey: rowKey,
            // The sweep already discovered this task's owning instance — hand it to the resolve so the
            // auto-apply scans that ONE instance, not every open user task engine-wide (issue #806
            // Copilot review: an unfiltered per-task scan makes a single poll pass O(N²) across N
            // already-adjudicated PRs). `contextFor`/the sweep report the task's direct instance, so the
            // filtered scan finds exactly this task; a miss still fails open to the human.
            processInstanceKey,
            question: ctx.question ?? null,
            variables: { answer: adjudication.answer },
            actor: {
              kind: adjudication.adjudicated_kind === "agent" ? "agent" : "human",
              id: adjudicatedBy,
            },
            // Link the auto-apply back to the replayed adjudication (issue #806) so a human revert of the
            // resulting completion invalidates this exact decision instead of it being silently re-applied.
            adjudicationId: adjudication.id,
            // Fence the side effects themselves (issue #1479 review): a completion lookup that stalls
            // past the enrichment deadline must not write the ledger or complete the task late.
            live,
          });
          if (resumed.ok && live()) {
            resumedByKey.add(rowKey);
            return;
          }
        }
      } catch (err) {
        console.error(`[poller] adjudication auto-resume (${ctx.subjectKey}): ${err}`);
      }
    }
    if (!live()) return;
    const row = buildUserTaskRow(ctx, at);
    if (row) desiredByKey.set(rowKey, row);
  };

  let sweepComplete = true;
  const persistedBefore = await userTasks(data).all();
  // Fault isolation (issue #1479): one task's enrichment failing (a read-model error, a hung/failed
  // GitHub assessment read, an auto-resume throw) must never abort the reconcile and leave EVERY other
  // open escalation un-ingested. Fall back to the bare engine-derived row (kind + instance) so the task
  // is still listed and answerable, and treat the pass as incomplete so no delete is decided on it.
  const projectIsolated = async (elementId: string | undefined, userTaskKey: string, processInstanceKey: string, rootProcessInstanceKey: string, formKey: string, elementInstanceKey = "") => {
    // Bounded per task (issue #1479 review): a stalled enrichment read (engine variable/element search,
    // read-model query) must not hold the shared single flight and starve every later healthy task.
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        alive = false;
        reject(new Error(`enrichment timed out after ${escalationEnrichmentTimeout.ms}ms`));
      }, escalationEnrichmentTimeout.ms);
    });
    try {
      await Promise.race([project(elementId, userTaskKey, processInstanceKey, rootProcessInstanceKey, formKey, () => alive, elementInstanceKey), bound]);
    } catch (err) {
      alive = false;
      console.error(`[poller] user task ${userTaskKey}: enrichment failed, projecting the bare engine row: ${err}`);
      sweepComplete = false;
      if (!elementId || desiredByKey.has(userTaskKey) || resumedByKey.has(userTaskKey)) return;
      // Preserve the previously enriched row (its question carries the human-only assessment marker
      // that `refuseAutomatedAssessment` relies on) rather than overwriting it with a bare one.
      const previous = persistedBefore.find((r) => r.user_task_key === userTaskKey);
      if (previous) {
        desiredByKey.set(userTaskKey, previous);
        return;
      }
      // Fail CLOSED for the PR loop's answer tasks: a bare row (question null) would read as an ordinary,
      // agent-answerable question, but the task may be a human-only assessment. Leave it unprojected —
      // the agent completer then refuses it as "not yet projected" — until enrichment succeeds.
      if (elementId === PR_WAIT_ANSWER_ELEMENT || elementId === PR_WAIT_MERGE_ANSWER_ELEMENT) return;
      const subjectType = DEFAULT_SUBJECT_TYPE[elementId] ?? (isDeliveryHumanElement(elementId) ? "delivery" : "plan");
      const row = buildUserTaskRow({ userTaskKey, elementId, subjectType, subjectKey: processInstanceKey, processKey: processInstanceKey || null, formKey: formKey.trim() || escalationFormId(elementId) || null }, at);
      if (row) desiredByKey.set(userTaskKey, row);
    } finally {
      clearTimeout(timer);
    }
  };
  if (rest) {
    // Bounded (issue #1479 review): the shared reconcile owns the sweep's cancellation, so a stalled
    // engine read can never hold the single flight (and every joiner) indefinitely.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ESCALATION_RECONCILE_SWEEP_TIMEOUT_MS);
    const sweep = await sweepOpenEscalationTasks(rest.base, rest.headers, controller.signal).finally(() => clearTimeout(timer));
    if (!sweep.complete || controller.signal.aborted) sweepComplete = false;
    for (const t of sweep.tasks) {
      await projectIsolated(t.elementId, t.userTaskKey, t.processInstanceKey, t.rootProcessInstanceKey, t.formKey, t.elementInstanceKey);
    }
  } else {
    // Reduced-capability fallback (no raw-REST surface): typed-seam per-active-subject scan. The typed
    // seam now carries the parent/root keys (`@nanobpm/urban` ≥ 0.90 / `@nanobpm/engine-wasm` ≥ 0.8.6,
    // Magikcraft/nano-bpm#977), so — unlike the pre-#646 tracked-only path — a task parked inside a
    // callActivity CHILD instance (the shared `human-escalation`/`implement-cell` cells, ADR 0006 S4)
    // correlates back to this tracked subject too: each subject instance is scanned BOTH directly (its
    // own top-level escalations) AND across its whole callActivity hierarchy via the `rootProcessInstanceKey`
    // filter (its native-child cell escalations), so an `implement-cell` → `human-escalation` grandchild
    // escalation surfaces on this path exactly as it does on the raw-REST sweep (issue #633/#646). Deduped
    // by `userTaskKey` in `project`, so the direct + hierarchy passes never double-project a shared task.
    const seen = new Set<string>();
    const scanInstance = async (processKey: string | null | undefined) => {
      if (!processKey || seen.has(processKey)) return;
      seen.add(processKey);
      let direct: { userTaskKey: string; elementId?: string; formKey?: string }[];
      let hierarchy: { userTaskKey: string; elementId?: string; processInstanceKey?: string; rootProcessInstanceKey?: string; formKey?: string }[];
      try {
        [direct, hierarchy] = await Promise.all([
          engine.openUserTasks({ processInstanceKey: processKey }),
          engine.openUserTasks({ rootProcessInstanceKey: processKey }),
        ]);
      } catch (err) {
        console.error(`[poller] user tasks (${processKey}): ${err}`);
        sweepComplete = false;
        return;
      }
      // Direct tasks park on the subject's OWN instance, so their process/root instance IS `processKey`.
      for (const t of direct) await projectIsolated(t.elementId, t.userTaskKey, processKey, processKey, t.formKey ?? "");
      // Hierarchy tasks carry their own (child) `processInstanceKey` and the shared `rootProcessInstanceKey`
      // (= this subject) the engine reports, so `contextFor` correlates the child-instance task to the
      // tracked subject via the root rather than stranding it as an orphan.
      for (const t of hierarchy) await projectIsolated(t.elementId, t.userTaskKey, t.processInstanceKey ?? processKey, t.rootProcessInstanceKey ?? processKey, t.formKey ?? "");
    };
    for (const status of FEATURE_ACTIVE_STATUSES) for (const run of await featureRuns(data).find({ status })) await scanInstance(run.process_key);
    for (const status of PLAN_ACTIVE_STATUSES) for (const plan of await plans(data).find({ status })) await scanInstance(plan.process_key);
    for (const status of PR_ACTIVE_STATUSES) for (const pr of await prs(data).find({ status })) await scanInstance(pr.process_key);
    for (const review of await activeConformanceReviews(data)) await scanInstance(review.process_key);
    // A delivery-graph `human` node parks on its RUNNING run's engine instance (an awaiting-approval run
    // has no instance yet — mirrors `pollDeliveryGraphPhase`). Scan it too so the inlined
    // `delivery-human-task__<node>` gate surfaces on this reduced-capability path exactly as it does on
    // the engine-first sweep — otherwise the typed-seam host silently drops every delivery human gate.
    for (const run of await deliveryGraphRuns(data).find({ status: "running" })) await scanInstance(run.process_key);
    // A friction sweep's summary task (issue #1073) parks on the sweep's own instance (`sweep_key`) and
    // auto-closes after 24h, so only a recently filed sweep can still hold one — bound the scan to those.
    // A triage run's `triage-review` task parks on the run's own instance (issue #1157).
    for (const run of await triageRuns(data).find({ status: "awaiting_review" })) await scanInstance(run.process_key);
    for (const sweep of await frictionSweeps(data).find({ status: "filed" })) {
      if (frictionSummaryMayBeOpen(sweep, at)) await scanInstance(sweep.sweep_key);
    }
    // An issue-labelling instance parked on its batched review task (issue #896) is tracked only by its
    // `escalated` ledger rows.
    for (const row of await issueLabellingDecisions(data).find({ status: "escalated" })) await scanInstance(row.process_key);
    // A merged PR's follow-up review (issue #1259) until its decisions are recorded.
    for (const key of await openFollowUpReviewKeys(data)) await scanInstance(key);
  }

  const desired = [...desiredByKey.values()];
  const persisted = await userTasks(data).all();
  const { inserts, updates, deletes } = reconcileUserTasks(persisted, desired);
  for (const row of inserts) await userTasks(data).insert(row);
  for (const row of updates) {
    const { user_task_key, created_at, ...patch } = row;
    await userTasks(data).update(user_task_key, { ...patch, updated_at: at });
  }
  // Deletion is decided on ABSENCE, so it needs a COMPLETE open set: a truncated/failed sweep (a 401
  // from an unavailable auth provider, a transport error, a failed per-instance scan) would otherwise
  // delete still-open tasks from the inbox. Skip deletes this pass; the next complete pass reconciles.
  if (sweepComplete) for (const key of deletes) await userTasks(data).delete(key);
  else if (deletes.length > 0) console.error(`[poller] user-task sweep incomplete: kept ${deletes.length} row(s) pending a complete pass`);
  return { desired, complete: sweepComplete, assessmentCandidates };
}

/** Resume parked PR answer tasks whose human-assessment marker (`nano-assessment: accept <H>`, issue
 *  #1037) a trusted human posted. Runs OUTSIDE the shared reconcile flight (issue #1479 review) so a
 *  stalled GitHub read never blocks engine-only ingestion. Any read/complete failure fails open: the
 *  task stays in the inbox. Returns the resumed keys. */
async function resumeAssessedEscalations(
  data: DataLayer,
  engine: EngineClient,
  candidates: AssessmentCandidate[],
  readAssessmentComments: (repo: string, prNumber: number) => Promise<IssueComment[] | null>,
): Promise<Set<string>> {
  const resumed = new Set<string>();
  for (const c of candidates) {
    try {
      const comments = await readAssessmentComments(c.repo, c.prNumber);
      const acceptor = comments ? assessmentAcceptor(comments, c.head) : null;
      // A steward acceptance (issue #1358) is never resumed as a HUMAN decision: the steward's
      // record step completes the task itself, with agent attribution.
      if (!acceptor || acceptor === STEWARD_ACCEPTOR) continue;
      const done = await completeEscalationAsHuman(data, engine, {
        userTaskKey: c.userTaskKey,
        operatorId: acceptor,
        processInstanceKey: c.processInstanceKey,
        variables: c.elementId === PR_WAIT_ANSWER_ELEMENT ? { answer: "accept", assessmentResume: true } : { answer: "accept" },
      });
      if (!done.ok) continue;
      resumed.add(c.userTaskKey);
      await userTasks(data).delete(c.userTaskKey);
    } catch (err) {
      console.error(`[poller] assessment marker resume (${c.subjectKey}): ${err}`);
    }
  }
  return resumed;
}

export async function pollUserTasks(
  data: DataLayer,
  engine: EngineClient,
  engineRest?: EngineRest,
  opts: UserTaskReconcileOpts = {},
) {
  const at = now();
  const rest = engineRest
    ? {
        base: engineRest.restAddress.replace(/\/+$/, ""),
        headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth),
      }
    : null;
  const reconciled = await reconcileEscalationInbox(data, engine, engineRest, opts.fetchFullVariable);
  const readAssessmentComments =
    opts.readAssessmentComments ??
    (opts.githubToken !== undefined ? (repo: string, n: number) => listIssueComments(repo, n, opts.githubToken ?? "") : undefined);
  const resumed = readAssessmentComments
    ? await resumeAssessedEscalations(data, engine, reconciled.assessmentCandidates, readAssessmentComments)
    : new Set<string>();
  const desired = reconciled.desired.filter((row) => !resumed.has(row.user_task_key));

  // ── Self-heal: `escalated` holds ONLY while parked (issue #642) ──────────────────────────────────
  // `record-feature-escalation` is the sole writer of `status="escalated"`, but the answer loop-back
  // now stamps `running` (via `record-feature-implementing`). This read-side sweep heals any row that
  // is ALREADY stranded at `escalated` — e.g. runs that escalated before the write-side twin shipped
  // (#632), or any future missed transition — by reconciling against the ENGINE's authoritative
  // open-escalation set. But it must NOT decide on absence from THIS pass's `desired` set:
  // `sweepOpenEscalationTasks` is best-effort and breaks early on a paging/transport error, so a
  // truncated `desired` would wrongly flip a genuinely-parked run whose task lived on an unreached page.
  // Confirm each escalated run POSITIVELY, per-instance, against `openUserTasks` (which pins
  // `state:"CREATED"`), and skip healing when that query errors — durable state is mutated only on
  // positive evidence that no `feature-escalation` task is open for the instance (parity with the PR
  // `status="escalated"` contract). Confined to rows with a known `process_key` so an untracked instance
  // is never guessed at.
  //
  // Presence in THIS pass's `desired` set is itself POSITIVE evidence of parking (truncation only ever
  // DROPS tasks, never invents one), so a run whose escalation task was already swept is genuinely
  // parked — skip its per-instance `openUserTasks` RPC entirely (an avoidable N+1 on every tick). Only a
  // run NOT confirmed parked by the sweep falls through to the per-instance check below.
  //
  // A run's escalation may park on its OWN inline `feature-escalation` (same instance as `process_key`)
  // OR — once its implement step runs as a callActivity child cell (ADR 0006 S4, #603/#633) — on the
  // shared `human-escalation` cell's `escalation` element inside a CHILD instance, correlated back to
  // the run via the parent/root key (so the desired row's `subject_key` is the run's `feature_key`, not
  // the child instance). So the swept set is keyed by BOTH the task's own `process_key` AND its
  // correlated `subject_key`, and a run counts as parked when either matches (`process_key` for the
  // inline case, `feature_key` for the child-cell case).
  const sweptParkedEscalations = new Set<string>();
  for (const r of desired) {
    if (r.element_id !== FEATURE_ESCALATION_ELEMENT && r.element_id !== HUMAN_ESCALATION_ELEMENT) continue;
    if (r.subject_type !== "feature") continue;
    if (r.process_key) sweptParkedEscalations.add(r.process_key);
    if (r.subject_key) sweptParkedEscalations.add(r.subject_key);
  }
  for (const run of await featureRuns(data).find({ status: "escalated" })) {
    if (!run.process_key) continue;
    if (sweptParkedEscalations.has(run.process_key) || sweptParkedEscalations.has(run.feature_key)) continue; // already seen parked this pass — no RPC, no heal
    // A just-written escalation may not have its `feature-escalation` user task yet: the sole writer,
    // `record-feature-escalation`, stamps `updated_at` immediately BEFORE the engine creates the task.
    // Skip healing inside the grace window so this pass never races that transition and steals a fresh
    // escalation; a genuinely-stranded (old, or timestamp-less) row is past the window and still healed.
    const escalatedAt = Date.parse(run.updated_at ?? "");
    if (Number.isFinite(escalatedAt) && Date.now() - escalatedAt < FEATURE_ESCALATION_HEAL_GRACE_MS) continue;
    // Confirm across the run's WHOLE callActivity hierarchy, not just its parent instance: a child-cell
    // escalation (ADR 0006 S4, #603/#633) parks on the shared `human-escalation` cell's `escalation`
    // element inside a DESCENDANT instance that the parent's `openUserTasks` never reports. Confirming
    // the parent alone would read "no escalation open" and wrongly flip a genuinely-parked child-cell run
    // back to `running` whenever THIS pass's sweep missed it (truncated/unavailable, so it is absent from
    // `desired`). The typed seam now carries the parent/root keys (`@nanobpm/urban` ≥ 0.90, #646), so BOTH
    // surfaces walk the hierarchy: the raw-REST surface enumerates descendant instances, and the
    // reduced-capability seam (no `rest`) confirms via the `rootProcessInstanceKey` filter — a
    // root-scoped `openUserTasks` reports every open task across the run's whole tree in one query. Any
    // query error is negative evidence, not proof the run is unparked — skip the heal and leave the row
    // for a later pass (parity with before).
    let stillParked = false;
    let queryErrored = false;
    try {
      if (rest) {
        const walk = await searchDescendantInstanceKeys(rest.base, rest.headers, run.process_key);
        // An INCOMPLETE walk (e.g. a 401 mid-page during an auth outage) cannot prove "no escalation
        // open anywhere in the tree" — treat it as a query error so the heal never acts on partial data.
        if (!walk.complete) throw new Error("descendant-instance walk incomplete");
        const confirmInstances = [run.process_key, ...walk.keys];
        for (const instanceKey of confirmInstances) {
          const openTasks = await engine.openUserTasks({ processInstanceKey: instanceKey });
          if (openTasks.some((t) => t.elementId === FEATURE_ESCALATION_ELEMENT || t.elementId === HUMAN_ESCALATION_ELEMENT)) {
            stillParked = true;
            break;
          }
        }
      } else {
        // Reduced path: one root-scoped query covers the parent AND every callActivity descendant.
        const openTasks = await engine.openUserTasks({ rootProcessInstanceKey: run.process_key });
        stillParked = openTasks.some((t) => t.elementId === FEATURE_ESCALATION_ELEMENT || t.elementId === HUMAN_ESCALATION_ELEMENT);
      }
    } catch (err) {
      console.error(`[poller] escalated-run self-heal (${run.feature_key} @ ${run.process_key}): ${err}`);
      queryErrored = true;
    }
    if (queryErrored || stillParked) continue;
    await featureRuns(data).update(run.feature_key, { status: "running", updated_at: at });
  }

  // ── Self-heal: a convergence PR row holds `escalated` ONLY while parked (issue #828) ─────────────
  // The convergence-path twin of the feature self-heal above (issue #642). `pr.persist-escalation` is
  // the sole writer of a PR's `status="escalated"`, and the sole writer that moves it back off is the
  // `pr.answer-escalation` worker (the guarded `UPDATE … SET status='converging'` on user-task
  // completion). When that write is lost — e.g. the app restarts while a `wait-answer` completion /
  // `answer-escalation` job is in flight — the engine resumes the loop (token back on `review-round`,
  // no open user task) but the PR row stays `escalated` forever, since NOTHING on the PR path repairs
  // it (unlike the feature path). `/status` then shows `status="escalated"` with a null derived
  // `openEscalation` indefinitely, inviting a human to answer an already-answered question.
  //
  // Heal it engine-first, on the SAME positive-evidence contract as the feature sweep: a PR at
  // `status="escalated"` is reconciled back to `converging` only when the engine confirms NO open PR
  // escalation task (`wait-answer` / `wait-merge-answer`) for its instance. As above, presence in THIS
  // pass's `desired` set is itself positive evidence of parking (truncation only ever DROPS tasks), so a
  // PR whose escalation task was already swept is genuinely parked — skip its per-instance RPC. Only a
  // PR not confirmed parked by the sweep falls through to the per-instance `openUserTasks` check, and a
  // query error is negative evidence (skip the heal), so durable state flips only on positive proof.
  //
  // Candidate set: read through the ADR-0065 derived tracking VIEW and require `derived_status="escalated"`
  // (Copilot review of #829). A PR TERMINATED while its base status was `escalated` keeps that frozen base
  // status forever — the reconciler never rewrites it (app/instanceTracking.ts) — so a raw `prs.find({
  // status:"escalated" })` scan would reselect every such HISTORICAL row on every poll and burn up to three
  // sequential engine RPCs on each, indefinitely. The VIEW folds the terminal edge to `derived_status`
  // (out-of-band terminate → `abandoned`), so filtering on `derived_status="escalated"` bounds the pass to
  // LIVE/UNKNOWN candidates and leaves terminal rows to tracking as intended; the ACTIVE-instance gate below
  // is the correctness backstop for a candidate the VIEW hasn't yet reconciled. Writes still target `prs`.
  const sweptParkedPrEscalations = new Set<string>();
  for (const r of desired) {
    if (r.element_id !== PR_WAIT_ANSWER_ELEMENT && r.element_id !== PR_WAIT_MERGE_ANSWER_ELEMENT) continue;
    if (r.subject_type !== "pr") continue;
    if (r.process_key) sweptParkedPrEscalations.add(r.process_key);
    if (r.subject_key) sweptParkedPrEscalations.add(r.subject_key);
  }
  for (const pr of await prsTracking(data).find({ derived_status: "escalated" })) {
    if (!pr.process_key) continue;
    if (sweptParkedPrEscalations.has(pr.process_key) || sweptParkedPrEscalations.has(pr.pr_key)) continue; // parked this pass — no RPC, no heal
    // Don't race a just-raised escalation: `pr.persist-escalation` stamps `updated_at` immediately
    // before the engine creates the user task, so heal only rows past the grace window.
    const escalatedAt = Date.parse(pr.updated_at ?? "");
    if (Number.isFinite(escalatedAt) && Date.now() - escalatedAt < PR_ESCALATION_HEAL_GRACE_MS) continue;
    // Snapshot the PR generation (`process_key` + `updated_at`) and the `open` escalation rows we observe
    // NOW — BEFORE the remote engine reads below. The repair writes are fenced on this snapshot, so a
    // FRESH escalation the SAME instance opens in the read→write window is neither clobbered nor retired.
    // The convergence loop REUSES one process instance across rounds, so a re-escalation keeps the same
    // `process_key`; the discriminator is `updated_at`, which `pr.persist-escalation` re-stamps every time
    // it writes `status="escalated"`. Capturing the open-escalation ids here (not re-reading `status=open`
    // after the write) means a fresh escalation row — a NEW id inserted after this point — is never retired
    // to `stale` even though it is `open`, since it was not part of the snapshot we healed (issue #829).
    const snapshotProcessKey = pr.process_key;
    const snapshotUpdatedAt = pr.updated_at ?? null;
    const snapshotOpenEscalationIds = (await escs(data).find({ pr_key: pr.pr_key, status: "open" })).map((e) => e.id);
    let stillParked = false;
    let escalationInFlight = false;
    let instanceActive = false;
    let queryErrored = false;
    try {
      const openTasks = await engine.openUserTasks({ processInstanceKey: pr.process_key });
      stillParked = openTasks.some((t) => t.elementId === PR_WAIT_ANSWER_ELEMENT || t.elementId === PR_WAIT_MERGE_ANSWER_ELEMENT);
      // An empty open-task set is NOT yet proof the escalation is dead. Two distinct DB/engine boundaries
      // each leave the row `escalated` with NO open user task while an escalation is genuinely live:
      //
      //   1. The ANSWER side. `pr.answer-escalation` (`record-answer` / `record-merge-answer`) is the sole
      //      writer that moves a PR OFF `escalated`, and both BPMN models flow the completed `wait-answer` /
      //      `wait-merge-answer` user task DIRECTLY to that service task. So a normal answer has a window
      //      where the user task is already gone (this query returns none) while the answer-recording job is
      //      still queued or running.
      //   2. The PRODUCER side. `pr.persist-escalation` (the `PR_ESCALATION_PRODUCER_ELEMENTS`) COMMITS the
      //      `open` row and `status="escalated"` IMMEDIATELY BEFORE the engine creates the `wait-answer` /
      //      `wait-merge-answer` user task. The raise-time grace window covers the normal case, but if that
      //      producer service task stays ACTIVE past the grace (e.g. an app restart / lease delay between
      //      the DB commit and the job completing) the row is old enough to heal yet no user task exists.
      //   3. The PRODUCER→USER-TASK TOCTOU BETWEEN THE TWO READS. `openUserTasks` (read 1) can return empty
      //      while a persist producer is still ACTIVE; that producer then COMPLETES and the engine creates
      //      the `wait-answer` / `wait-merge-answer` user task BEFORE `searchElementInstances` (read 2). Read 2
      //      then sees an ACTIVE WAIT element — not the producer. Because user-task creation does NOT re-stamp
      //      the PR row's `updated_at` (only `pr.persist-escalation` does, before the task exists), the row is
      //      past the grace, so neither the grace nor the producer/answer-recorder check covers it. Treat an
      //      ACTIVE wait element as positive evidence here too, or the CAS wins and stales a live escalation.
      //
      // In EITHER window the escalation is arbitrarily old (past the raise-time grace), so the grace above
      // does not cover it. Healing here flips the row to `converging` and retires the still-`open`
      // escalation to `stale`, and the live escalation is lost — the answer-recorder finds no target and
      // silently drops the operator's answer, or the just-raised question never surfaces (issue #829). An
      // ACTIVE answer-recording, persist-escalation, OR wait-answer/wait-merge-answer element instance is
      // positive evidence an escalation is in flight, so treat it exactly like an open task and skip the
      // heal. But even a PR with NEITHER an open task NOR any ACTIVE escalation element is NOT yet
      // heal-eligible — it must ALSO be a confirmed-ACTIVE instance (the positive-liveness gate below);
      // a terminal/absent instance matches this negative shape too but never resumed (the #828 tear).
      if (!stillParked) {
        const elements = await engine.searchElementInstances({ processInstanceKey: pr.process_key });
        escalationInFlight = elements.some(
          (el) =>
            el.state === "ACTIVE" &&
            (el.elementId === PR_RECORD_ANSWER_ELEMENT ||
              el.elementId === PR_RECORD_MERGE_ANSWER_ELEMENT ||
              el.elementId === PR_WAIT_ANSWER_ELEMENT ||
              el.elementId === PR_WAIT_MERGE_ANSWER_ELEMENT ||
              (el.elementId != null && PR_ESCALATION_PRODUCER_ELEMENTS.includes(el.elementId))),
        );
      }
      // "No open task and no in-flight escalation element" is necessary but NOT sufficient to heal
      // (Copilot review of #829). A TERMINAL or ABSENT process instance — one cancelled, completed, or
      // dropped from the read model — ALSO reports no open task and no ACTIVE escalation element, yet its
      // loop never resumed: flipping such a frozen `escalated` row to `converging` and retiring its audit
      // rows fabricates a live loop the engine will never advance. Terminal/absent PRs are owned by the
      // ADR-0065 derived tracking + reconciliation (they read `abandoned`/settled on `derived_status`), so
      // leave them be. Require POSITIVE engine-truth that the instance is `ACTIVE` before healing — the
      // same tri-state contract as the feature-handoff probe (search ~L2562) and `makeEngineActiveProbe`
      // (app/reconcile.ts): ONLY a confirmed `ACTIVE` state heals; a known-terminal or genuinely-absent
      // instance is left to tracking; a missing/empty/unknown `state` (or a query error) is spared, never
      // healed off a wire shape we misread. So a healed row is provably the #828 lost-write tear: an
      // ACTIVE loop that resumed but whose `status="converging"` flip was lost.
      const snapshots = await engine.searchProcessInstances({ processInstanceKeys: [pr.process_key] });
      const match = snapshots.find((s) => String(s.processInstanceKey) === pr.process_key);
      instanceActive = match != null && String(match.state ?? "").trim().toUpperCase() === "ACTIVE";
    } catch (err) {
      console.error(`[poller] escalated-pr self-heal (${pr.pr_key} @ ${pr.process_key}): ${err}`);
      queryErrored = true;
    }
    if (queryErrored || stillParked || escalationInFlight || !instanceActive) continue;
    // Repair conditionally and atomically (Copilot review of #829). The read→write window between the
    // engine reads above and here is wide (two remote RPCs), so the PR may have re-escalated on the same
    // instance meanwhile; a blind `update` would then overwrite that fresh `escalated` status and retire
    // its new `open` escalation. The PR flip is therefore a SINGLE guarded UPDATE fenced on the inspected
    // snapshot — still `escalated`, same `process_key`, same `updated_at` — an atomic compare-and-swap
    // (SQLite serialises it against the worker's guarded writes in the other process). Only when that CAS
    // WON (`changed === 1`) do we retire the snapshot's own orphan escalation rows, in the SAME
    // transaction: a crash can never leave a healed PR with a dangling `open` row, nor an un-healed PR
    // with retired rows — a rolled-back heal is simply retried by a later pass. Retiring by the captured
    // snapshot ids (never a fresh `status=open` re-read) means a just-opened escalation is left untouched.
    const db = data.open();
    await serialTx(db, async (t) => {
      const flipped = await t.exec(
        `UPDATE "pull_requests" SET "status" = 'converging', "updated_at" = ? WHERE "pr_key" = ? AND "status" = 'escalated' AND "process_key" IS ? AND "updated_at" IS ?`,
        [at, pr.pr_key, snapshotProcessKey, snapshotUpdatedAt],
      );
      if (flipped.changed !== 1) return; // snapshot moved (a fresh escalation re-stamped the row) — leave it for a later pass
      // Retire the orphaned `open` escalation rows so the audit trail matches the healed PR row — the
      // `answer-escalation` write that would have answered/retired them was the very write we lost. We
      // mark them `stale` (not `answered`) because no operator answer was recorded for them.
      for (const escId of snapshotOpenEscalationIds) {
        await t.exec(`UPDATE "escalations" SET "status" = 'stale' WHERE "id" = ? AND "status" = 'open'`, [escId]);
      }
    });
  }
}

/** Escalation-steward tick (issue #889): start ONE `escalation-steward` instance per interval when the
 * loop is enabled (`NANO_ESCALATION_STEWARD` not off) and the previous tick's instance has finished.
 * The collect step's own overlap guard is the authoritative no-op for a still-active prior run; this
 * pass adds the interval pacing + the master switch. Self-scheduled via `pollOnce`; the interval is
 * `NANO_ESCALATION_STEWARD_INTERVAL` (default `R/PT30M` — the poll reads its `PT…` duration part).
 * Best-effort + idempotent — a failed start is logged and retried next pass, never wedges the loop. */
let lastStewardTick = 0;
export async function pollEscalationSteward(engine: EngineClient) {
  const disabled = /^(0|off|false|no)$/i.test(readEnvOr("NANO_ESCALATION_STEWARD", "1"));
  if (disabled) return;
  // Parse the interval through the ONE canonical ISO-8601 duration parser (`isoDurationToMs`,
  // app/reviewWait.ts) so the pacing can never drift from the grammar every other timer in the app
  // uses. The env may carry a bare duration (`PT30M`) or a repeat interval (`R/PT30M`); strip an
  // optional `R…/` prefix and parse the `P…` period. A malformed value falls back to 30 min; a
  // zero/negative interval is clamped to that fallback so a steward never starts every poll.
  const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
  const cycle = readEnvOr("NANO_ESCALATION_STEWARD_INTERVAL", "PT30M");
  const period = cycle.includes("/") ? cycle.slice(cycle.lastIndexOf("/") + 1) : cycle;
  const parsedMs = isoDurationToMs(period, "PT30M");
  const intervalMs = parsedMs > 0 ? parsedMs : DEFAULT_INTERVAL_MS;
  const nowMs = Date.now();
  if (nowMs - lastStewardTick < intervalMs) return;
  // Overlap guard (cheap, pre-start): don't start a new tick while a prior one is still ACTIVE.
  const active = await engine.searchProcessInstances({ processDefinitionId: ESCALATION_STEWARD_PROCESS_ID, state: "ACTIVE" });
  if (active.length > 0) return;
  const minAgeMs = Number(readEnvOr("NANO_ESCALATION_STEWARD_MIN_AGE_MS", "300000"));
  // Advance the tick ONLY after a successful start: if `createInstance` throws, leaving
  // `lastStewardTick` untouched lets the next pass retry immediately rather than suppressing retries
  // for the whole interval (the "retried next pass" contract).
  // Seed the canonical agent-task SLA (`agentSlaTimeout`, issue #849) so the steward-agent's
  // interrupting timer boundary (`be_steward_sla`) bounds a hung agent run — without it a wedged
  // agent parks the instance ACTIVE forever and the overlap guard above suppresses every later tick
  // (issue #889 review).
  await engine.createInstance({
    processDefinitionId: ESCALATION_STEWARD_PROCESS_ID,
    variables: { minAgeMs, agentSlaTimeout: AGENT_SLA_TIMEOUT },
  });
  lastStewardTick = nowMs;
}

/** Friction-sweep tick (issue #1100) — the same scheduled-agent-loop pattern as
 * {@link pollEscalationSteward}: start ONE `friction-sweep` instance per `NANO_FRICTION_INTERVAL`
 * (default 12h) ONLY when the sweep is opted in (`NANO_FRICTION_REPO` set — unset means OFF). It
 * deliberately does NOT gate on ACTIVE instances: an instance wedged on an incident (or an analyst
 * that never completes) stays ACTIVE forever and would block every later sweep. Overlap is owned by
 * the singleton lease + watermark inside the process — an overlapping start records itself as
 * `skipped`, and a crashed holder's lease lapses after NANO_FRICTION_LEASE_TTL_MS. Best-effort: a
 * failed start leaves the tick un-advanced so the next pass retries. */
let lastFrictionTick = 0;
export async function pollFrictionSweep(_data: DataLayer, engine: EngineClient) {
  if (frictionRepo() === null) return;
  const nowMs = Date.now();
  if (lastFrictionTick !== 0 && nowMs - lastFrictionTick < frictionIntervalMs()) return;
  await engine.createInstance({ processDefinitionId: FRICTION_PROCESS_ID, variables: {} });
  lastFrictionTick = nowMs;
}

/** The unmanaged-PR scan's view of one repo's tracked PRs (issue #1223): `managed` = a row whose loop
 *  is live (active, not orphaned) or finished-but-kept (`converged` — handed to a human merge);
 *  `known` = ANY row this app ever tracked (abandoned/orphaned → the open PR is `orphaned`). */
/** The process keys an operator cancel committed — the ONE read both the tracked index and the
 *  in-lock automatic-adoption recheck use (issue #1379), so the two admission checks cannot drift. */
async function committedCancellationKeys(data: DataLayer): Promise<Set<string>> {
  return new Set(
    (await data.open().query<{ k: string | null }>(`SELECT process_key AS k FROM run_cancellations WHERE committed = 1`)).map((r) => String(r.k)),
  );
}

export async function unmanagedTrackedIndex(data: DataLayer, repo: string): Promise<TrackedIndex> {
  // Case-insensitive (GitHub repo names are): a loop submitted as `acme/app#42` must index the
  // watched `Acme/App`'s PR, incl. historical mixed-case rows. Keys are `identityOf` form.
  const managed = new Set<string>();
  const known = new Set<string>();
  const want = identityOf(repo);
  // Issue #1379: deliberately removed PRs (a `leave:` release or a committed operator cancel) are
  // never auto-adopted — only an explicit operator re-entry clears that decision.
  // Fold any not-yet-ingested `leave:` answer first, so a pending answer is honoured here too.
  const released = new Set([...(await ingestLeaveAnswers(sqlPrReleaseStore(data.open())))].map(identityOf));
  const cancelled = await committedCancellationKeys(data);
  for (const p of await prsTracking(data).find({})) {
    if (identityOf(p.repo) !== want) continue;
    known.add(identityOf(p.pr_key));
    if (isManagedPrRow(p)) managed.add(identityOf(p.pr_key));
    else if (p.process_key != null && cancelled.has(String(p.process_key))) released.add(identityOf(p.pr_key));
  }
  return { managed, known, released };
}

/** Whether a tracked row has a LIVE loop driving it (issue #1223). Defined POSITIVELY — the derived
 *  status is an in-flight stage of the loop (the manifest's active set) WITH a dispatched instance
 *  (`process_key` set — a keyless active row is a partial enrollment whose `createInstance` failed, so
 *  nothing drives it), or `converged` (parked for merge/approval; needs no live instance). Every other
 *  shape (abandoned, orphaned, failed/cancelled, an unknown status) fails closed to "not managed". */
export function isManagedPrRow(p: { derived_status: string; process_key?: string | null }): boolean {
  if (p.derived_status === "converged") return true;
  return activeStatusesFor("pull_requests").includes(p.derived_status) && p.process_key != null && p.process_key !== "";
}

/** Whether Adopt must NOT (re)start a loop for this tracked row: it is already managed, or it landed.
 *  A locally-`merged` row is only settled when GitHub CONFIRMS the merge (#1223 review): the local
 *  terminal state can disagree with GitHub (the mismatch app/orphanPrSweep.ts handles), and a PR that
 *  is still open must stay adoptable. An unreadable state (`null`) THROWS a retryable error (#1223 review):
 *  treating it as settled would let Adopt (and the auto-adopt scan) drop the unmanaged row with no loop. */
async function adoptionSettled(
  p: { derived_status: string; process_key?: string | null } | null | undefined,
  confirmMerged: () => Promise<boolean | null>,
): Promise<boolean> {
  if (p == null) return false;
  if (isManagedPrRow(p)) return true;
  if (p.derived_status !== "merged") return false;
  const merged = await confirmMerged();
  if (merged == null) throw new Error("could not confirm the PR's merge state on GitHub — retry Adopt later");
  return merged;
}

/** Reads whether GitHub reports the PR merged (`null` = unreadable). Injectable for tests. */
export type AdoptMergedReader = (repo: string, number: number) => Promise<boolean | null>;

/** Bounded state-only read (#1223 review): Adopt is awaited by the poller's auto-adopt, so the merged
 *  confirmation must not run the unbounded, enrichment-heavy `fetchPrState`. A stalled/unreadable
 *  read yields `null`, on which `adoptionSettled` throws a retryable error (the PR stays listed). */
export const defaultAdoptMergedReader: AdoptMergedReader = async (repo, number) => {
  const st = await lookupMissingPr(repo, number, readEnv("GITHUB_TOKEN") ?? "");
  // `not_found`/unknown → `null` (fails closed); only an answered state is a verdict.
  return st === "merged" ? true : st === "open" || st === "closed" ? false : null;
};

/** A locally-`merged` row GitHub reports OPEN is restarted by Adopt; `submitPr` clears `merged_at`, but
 *  the canonical derivation (app/prTrackingReadModel.ts `landedEdge`) ALSO reads `merged` from any
 *  `merges.outcome='merged'` audit — which would keep the fresh loop reading `merged` and let a replayed
 *  Adopt start a second instance (#1223 review). Retag the contradicted audit (kept for history, not
 *  deleted) so the derivation reflects GitHub's truth before the restart. */
export const CONTRADICTED_MERGE_OUTCOME = "merged-contradicted";
async function retireContradictedMergeAudit(data: DataLayer, prKey: string): Promise<void> {
  await data.open().exec("UPDATE merges SET outcome = ? WHERE pr_key = ? AND outcome = 'merged'", [CONTRADICTED_MERGE_OUTCOME, prKey]);
}

/** Adopt an unmanaged open PR (issue #1223): start its convergence loop through the ONE canonical
 *  `submitPr`, then drop its `unmanaged_prs` row once management is established. Serialized per PR on
 *  the SAME auto-accept policy lock `startConvergenceLoop` uses, and inside it:
 *    - an already-managed (live or `converged`) or merged PR is NOT restarted (a replayed Adopt must
 *      not reopen a converged PR or replace its merge intent) — it reports `alreadyRunning`;
 *    - a NEWLY admitted run clears any stale per-run `autoAcceptAfterRounds` override a previous run
 *      left behind (Adopt supplies no opt-in, so the repo default must apply).
 *  `autoMerge` undefined = the global default policy. */
export type AdoptHeadReader = (repo: string, number: number) => Promise<{ headRef: string | null; headRepo: string | null; maintainerCanModify?: boolean } | null>;

/** Deadline for Adopt's fork preflight head read: it is awaited by the poller's auto-adopt, so a
 *  stalled read must abort (leaving the PR listed) rather than block `pollOnce` (#1223 review). */
export const ADOPT_HEAD_TIMEOUT_MS = SUBMIT_META_TIMEOUT_MS;

export const defaultAdoptHeadReader: AdoptHeadReader = (repo, number) =>
  fetchPrHead(repo, number, readEnv("GITHUB_TOKEN") ?? "", { timeoutMs: ADOPT_HEAD_TIMEOUT_MS });

/** Reject a cross-repo (fork) PR the loop cannot serve BEFORE enrollment (issue #1223 review, #1441):
 *  the convergence loop's first task (`capture-head`) refuses such a head, so admitting one would
 *  report success, drop its unmanaged row, and wedge the loop. Classifies through the ONE canonical
 *  `classifyPrHead` capture-head uses: a fork whose author allows maintainer edits is converged (its
 *  workspace clones the fork); a fork without that permission, or whose repository is gone, is
 *  refused. An unreadable PR (`null`) is left to the loop, which classifies it the same way. */
export async function assertAdoptableHead(repo: string, number: number, readHead: AdoptHeadReader, verb = "adopted"): Promise<void> {
  const refusal = forkRefusal(repo, number, classifyPrHead(repo, await readHead(repo, number)), verb);
  if (refusal !== null) throw new Error(refusal);
}

export async function adoptUnmanagedPr(
  data: DataLayer,
  engine: EngineClient,
  requested: ParsedPr,
  autoMerge: boolean | undefined,
  readHead: AdoptHeadReader = defaultAdoptHeadReader,
  readMerged: AdoptMergedReader = defaultAdoptMergedReader,
  /** Issue #1379: `true` for the poller's unattended auto-adoption — it re-checks operator releases
   *  under the enrollment lock (after the head preflight) and never clears a release. */
  automatic = false,
) {
  // A fork PR the loop can't push to fails BEFORE enrollment and keeps the unmanaged row listed.
  await assertAdoptableHead(requested.repo, requested.number, readHead);
  // The policy lock is keyed on the lowercase identity, so every case variant queues here; resolve the
  // EXISTING tracked identity INSIDE it, so a queued caller sees a row a case-variant caller just
  // admitted and never starts a second loop.
  const want = identityOf(requested.prKey);
  let parsed = requested;
  const result = await withKeyLock(autoAcceptPolicyLockKey(requested.prKey), async () => {
    const existingKey = (await prsTracking(data).find({})).find((p) => identityOf(p.pr_key) === want)?.pr_key;
    parsed = (existingKey && existingKey !== requested.prKey && parsePr(existingKey)) || requested;
    // Issue #1379: a `leave:` answer recorded during the preflight/lock waits still wins (fail the
    // adoption so the caller keeps the unmanaged row listed for a manual Adopt).
    if (automatic && (await ingestLeaveAnswers(sqlPrReleaseStore(data.open()))).has(identityOf(parsed.prKey))) {
      throw new Error(`${parsed.prKey} was released by an operator leave answer; not auto-adopting`);
    }
    const confirm = () => readMerged(parsed.repo, parsed.number);
    const row = await prsTracking(data).get(parsed.prKey);
    // Likewise an operator cancel committed during the waits: never replace a cancelled loop's key.
    if (automatic && row && !isManagedPrRow(row) && row.process_key != null && (await committedCancellationKeys(data)).has(String(row.process_key))) {
      throw new Error(`${parsed.prKey} was cancelled by an operator; not auto-adopting`);
    }
    if (await adoptionSettled(row, confirm)) return { prKey: parsed.prKey, alreadyRunning: true as const };
    // Reaching here with a `merged` row means GitHub confirmed it NOT merged: reconcile the audit too.
    if (row?.derived_status === "merged") await retireContradictedMergeAudit(data, parsed.prKey);
    // `undefined` (not `false`): a fresh adoption inherits the project default (PR #1371 review).
    // The ONE policy resolver (issue #1139), lock already held: Adopt supplies no opt-in, so a newly
    // admitted run clears any stale per-run override (crash-safe), and an adopted live run keeps its own.
    const admitted = await admitWithAutoAcceptPolicyHeld(
      data,
      parsed.prKey,
      undefined,
      () => submitPr(data, engine, parsed, [], MAX_ROUNDS, false, null, false, undefined, autoMerge, null, null, null, null, false, !automatic),
      (r) => !("alreadyRunning" in r && r.alreadyRunning === true),
    );
    if (!("alreadyRunning" in admitted.result && admitted.result.alreadyRunning === true)) await clearFollowUpPolicy(data, parsed.prKey);
    return admitted.result;
  });
  // Only drop the row once a loop actually owns the PR — never on a no-op submit.
  // Post-submit: a row a fresh loop now owns is managed; a still-`merged` row (submit no-op) is
  // re-confirmed against GitHub so an open PR is never dropped from the list without a loop.
  if (await adoptionSettled(await prsTracking(data).get(parsed.prKey), () => readMerged(parsed.repo, parsed.number))) {
    await deleteUnmanagedRows(data.open(), [parsed.prKey, requested.prKey]);
  }
  return result;
}

/** The orphan-scan poller pass (issue #1223): rate-limited inside `scanUnmanagedPrs`; best-effort. */
export async function pollUnmanagedPrs(data: DataLayer, engine: EngineClient, opts: { force?: boolean; autoAdopt?: boolean } = {}): Promise<void> {
  try {
    await scanUnmanagedPrs({
      force: opts.force,
      autoAdopt: opts.autoAdopt,
      db: data.open(),
      tracked: (repo) => unmanagedTrackedIndex(data, repo),
      adopt: async (prKey, autoMerge) => {
        const parsed = parsePr(prKey);
        if (!parsed) throw new Error(`unparseable PR key ${prKey}`);
        // Issue #1379: automatic — re-checks releases under the enrollment lock and THROWS when a
        // `leave:` answer won, so scanUnmanagedPrs keeps the row listed instead of treating it as adopted.
        return adoptUnmanagedPr(data, engine, parsed, autoMerge, defaultAdoptHeadReader, defaultAdoptMergedReader, true);
      },
    });
  } catch (err) {
    console.error(`[poller] unmanaged-prs: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The GitHub-consuming follow-up stages of {@link pollOnce} (quota-paced with the others). */
async function pollGithubFollowUps(data: DataLayer, engine: EngineClient, token: string): Promise<void> {
  // Issue #1133: dispatch auto-accept follow-ups whose PR has merged (never before — the fix needs
  // the accepted code on the base branch).
  try {
    await pollAutoAcceptFollowUps(
      data,
      defaultFollowUpStarter(
        data,
        engine,
        (repo, base) => admitPlan(data, repo, base, token, { confirmDefaultBase: true, allowSharedBase: true }),
        async (prKey) => {
          const pr = parsePr(prKey);
          return pr !== null && (await fetchPrState(pr.repo, pr.number, token))?.merged === true;
        },
        (issue) => issueDependencyReadiness(issue, token),
      ),
    );
  } catch (err) {
    console.error(`[poller] auto-accept follow-ups: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1259: harvest merged PRs' follow-ups → ONE review task per PR (or auto-dispatch), then
  // dispatch/close the decided ones through the SAME dispatch loop and starter as auto-accept.
  try {
    const isMerged = async (prKey: string) => {
      const pr = parsePr(prKey);
      return pr !== null && (await fetchPrState(pr.repo, pr.number, token))?.merged === true;
    };
    await pollFollowUps(data, {
      github: defaultFollowUpGithub(token, isMerged),
      engine,
      // Fail closed on an unreadable descriptor: the harvest retries next pass instead of recording `task`.
      repoPolicy: async (repo) => {
        const protocol = await loadMergeProtocolChecked(repo, token);
        if (protocol === null) throw new Error(`merge protocol unreadable for ${repo}`);
        return protocol.followUps ?? null;
      },
      planDelivery: (plan) => derivePlanDelivery(data, plan),
      dispatch: defaultFollowUpStarter(
        data,
        engine,
        (repo, base) => admitPlan(data, repo, base, token, { confirmDefaultBase: true, allowSharedBase: true }),
        isMerged,
        (issue) => issueDependencyReadiness(issue, token),
      ),
    });
  } catch (err) {
    console.error(`[poller] follow-ups: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #907: retry every owed-but-unconfirmed "PR opened" issue link (best-effort, never throws).
  await retryOutstandingIssuePrLinks(data, token);
  // Issue #1221: the orphan-PR sweep — open nwf PRs no live loop owns raise ONE escalation (throttled).
  try {
    await pollOrphanPrSweep(
      async () => {
        // Issue #1379: a loop ended by a COMMITTED operator cancel is a deliberate removal.
        const cancelled = new Set(
          (
            await data
              .open()
              .query<{ k: string | null }>(`SELECT process_key AS k FROM run_cancellations WHERE committed = 1`)
          ).map((r) => String(r.k)),
        );
        return (await prsTracking(data).all()).map((r) => ({
          pr_key: String(r.pr_key),
          derived_status: String(r.derived_status ?? ""),
          repo: String(r.repo ?? ""),
          operator_cancelled: r.process_key != null && cancelled.has(String(r.process_key)),
        }));
      },
      engine,
      featureEscalationsOrphanStore(featureEscalations(data)),
      token,
      ESCALATION_SLA_TIMEOUT,
      {
        releases: sqlPrReleaseStore(data.open()),
        readLinkedPrKeys: async () =>
          (
            await data
              .open()
              .query<{ k: string | null }>(
                `SELECT pr_link_want_pr_key AS k FROM feature_runs WHERE pr_link_want_pr_key IS NOT NULL UNION SELECT pr_linked_pr_key FROM feature_runs WHERE pr_linked_pr_key IS NOT NULL`,
              )
          ).map((r) => String(r.k)),
      },
    );
  } catch (err) {
    console.error(`[poller] orphan-PR sweep: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One full poll pass: advance the review stage, the merge stage, the wave-merge barrier, and
 * (when the engine REST endpoint is supplied) the job-activation visibility pass and the
 * technical-incident surfacing pass. Called on the self-scheduling loop in `main.ts`.
 *
 * The wave-merge barrier is now level-triggered and probes the engine's message-subscription state
 * over the same raw-REST search surface, so it runs only when `engineRest` is supplied (as in
 * production — `main.ts` always passes it). */
export async function pollOnce(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  engineRest?: EngineRest,
  opts: { github?: boolean; reviews?: boolean } = {},
) {
  // Issue #1344: the whole pass reuses the snapshots its prefetch validated (pass-scoped lifetime).
  return runInPollPass(() => withTrackedRunsScanMemo(() => pollOncePass(data, engine, token, engineRest, opts)));
}

async function pollOncePass(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  engineRest: EngineRest | undefined,
  opts: { github?: boolean; reviews?: boolean },
) {
  // `github: false` skips the GitHub-consuming stages (quota-paced by the caller, issue #1183) while
  // the local/engine reconciliation stages still run on the base cadence.
  const github = opts.github !== false;
  // Issue #1421: a quota-paced tick (`github: false`) still runs the review sweep when the caller
  // grants it from the reserved review budget, so pacing never delays detecting a newly parked PR.
  // Only PRs waiting on a review are fingerprinted (pollReviews visits nothing else), without
  // evicting the other cached snapshots; with no waiter the sweep spends nothing.
  if (!github && opts.reviews === true) {
    const waiters = reviewWaiterRefs(data);
    if (waiters.length > 0) {
      await prefetchPrSnapshots(waiters, token, { retain: false });
      await withGithubStage("reviews", () => pollReviews(data, engine, token));
    }
  }
  if (github) {
    // Issue #1441: approve fork-PR workflow runs parked in `action_required` so CI actually runs.
    // Runs FIRST — before the snapshot prefetch and before `pollMerges` — so an `ACTION_REQUIRED`
    // fork check is approved before any merge decision, and this pass's snapshot already reflects
    // the post-approval (queued/pending) check state instead of routing the PR to fix-ci/escalation.
    const forkApproved = await withGithubStage("fork-ci", () =>
      pollForkCiApprovals(trackedPrRefs(data), {
        readHead: (repo, number) => fetchPrHead(repo, number, token, { timeoutMs: ADOPT_HEAD_TIMEOUT_MS }),
        listActionRequired: (repo, sha) => listActionRequiredRuns(repo, sha, token, { timeoutMs: ADOPT_HEAD_TIMEOUT_MS }),
        approve: (repo, id) => approveWorkflowRun(repo, id, token, { timeoutMs: ADOPT_HEAD_TIMEOUT_MS }),
        // Issue #1606: never let a later stage reuse the pre-approval ACTION_REQUIRED snapshot.
        invalidate: (repo, number) => prSnapshots.invalidate(repo, number),
      }),
    );
    // Issue #1344: build this pass's PR snapshot set ONCE (batched fingerprint + changed-only full
    // reads); every stage's `fetchPrState` then reads it instead of re-querying GitHub per stage.
    await prefetchPrSnapshots(trackedPrRefs(data), token);
    await withGithubStage("reviews", () => pollReviews(data, engine, token));
    await withGithubStage("merges", () => pollMerges(data, engine, token, engineRest, { forkCiApproved: forkCiApprovedKeys(forkApproved) }));
    await withGithubStage("merge-protocol-diagnostics", () =>
      refreshMergeProtocolDiagnostics(
        trackedPrRefs(data).map((r) => r.repo),
        (repo) => loadMergeProtocolChecked(repo, token),
      ),
    );
  }
  await pollWaitGate(data);
  if (github) {
    await withGithubStage("missing-pr", () => reconcileMissingPrRows(data, token, { engine }));
    // Issue #1222 class guard: a PR recorded `merged` that GitHub reports OPEN is retracted (throttled,
    // capped per pass). Runs BEFORE pollFeatureDelivery so a feature reset to `converging` re-derives
    // from the corrected PR row in the same pass. Best-effort — never starves the passes after it; each read
    // is the deadline-bounded `lookupMissingPr` (a timeout is unknown → row left unchanged).
    try {
      const healed = await healFalseMerges(data, (repo, n) => lookupMissingPr(repo, n, token));
      for (const key of healed) console.log(`[poller] ${key}: recorded merged but OPEN on GitHub -> merge retracted (#1222)`);
    } catch (err) {
      console.error(`[poller] false-merge heal: ${err instanceof Error ? err.message : String(err)}`);
    }
    await withGithubStage("promotion", () => pollPromotion(data, engine, token));
    // #1279 review: a body refresh that exhausted its retries is retried here, independently of
    // whether any dependency edge remains or the PR still waits on one.
    await retryStaleOverlapBodies(data, token).catch((err) => console.warn(`[overlap] stale body retry: ${err}`));
  }
  await withGithubStage("feature-delivery", () => pollFeatureDelivery(data, engine, { github }));
  // Issue #1319: release stale repo locks of ended runs; re-evaluate grants (legacy holders included).
  await pollRepoLocks(data, engine, engineRest);
  // Issue #1243: flag terminal `skipped` runs whose issue is still OPEN (unowned) — throttled, capped.
  if (github) {
    try {
      const flagged = await pollUnownedSkippedFeatures({
        listSkipped: () => featureRuns(data).find({ status: "skipped" }),
        issueState: (repo, n) => fetchIssueState(repo, n, token),
        liveOwner: async (repo, n) => {
          // A live epic plan for the issue itself, or a live run/plan on any open sub-issue (#1254),
          // read through the TRACKING views (a cancelled instance is `abandoned`) — and a converging
          // run is live only while its PR is (isLiveDeliveryOwner).
          const readers: DeliveryOwnerReaders = {
            plan: async (k) => {
              const p = await plansTracking(data).get(k);
              return p ? { ...p, delivery: await derivePlanDelivery(data, p) } : p;
            },
            run: (k) => featureRunsTracking(data).get(k),
            pr: (k) => prsTracking(data).get(k),
            planActive: PLAN_ACTIVE_STATUSES,
            runActive: FEATURE_ACTIVE_STATUSES,
            prActive: PR_ACTIVE_STATUSES,
          };
          return parentLiveOwner(`${repo}#${n}`, readers, () =>
            fetchSubIssueKeys(githubRest("service.fetch-sub-issue-keys", token), repo, n),
          );
        },
        setLabel: async (run, label) => {
          // Guard against a redispatch during the GitHub read: only the observed incarnation, still skipped.
          const cur = await featureRuns(data).get(run.feature_key);
          if (cur?.status !== "skipped" || (cur.process_key ?? null) !== (run.process_key ?? null)) return false;
          await featureRuns(data).update(run.feature_key, unownedLabelPatch(label, new Date().toISOString()));
          return true;
        },
      });
      for (const key of flagged) console.warn(`[poller] ${key}: run ended skipped but its issue is still OPEN and unowned (#1243)`);
    } catch (err) {
      console.error(`[poller] unowned skipped features: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (github) await pollGithubFollowUps(data, engine, token);
  // Issue #1223: the hourly orphan scan of watched repos' open PRs (one GitHub list call per repo).
  if (github) await pollUnmanagedPrs(data, engine);
  await pollLineage(data);
  await pollUserTasks(data, engine, engineRest, github ? { githubToken: token } : {});
  // The escalation steward is an OPTIONAL, best-effort pass: a steward-specific failure (a search or
  // instance-start error) must never reject `pollOnce` and starve the unrelated epic / taskless-plan /
  // delivery-graph reconciliation passes that follow it. Catch + log it independently so the canonical
  // poller always continues (issue #889 review).
  try {
    await pollEscalationSteward(engine);
  } catch (err) {
    console.error(`[poller] escalation-steward tick: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1252 backstop: revive incidents parked by a transient GitHub failure (rate-limit window,
  // 5xx) once the quota has reset — engine-only, best-effort, bounded per job.
  try {
    for (const key of await pollGithubTransientIncidents(engine, new Date(), Math.random, () =>
      workforceOwnedProcessKeys(data),
    )) console.log(`[poller] incident ${key}: transient GitHub failure — retry restored and resolved (#1252)`);
  } catch (err) {
    console.error(`[poller] github-transient incidents: ${err instanceof Error ? err.message : String(err)}`);
  }
  // The friction sweep is likewise optional and best-effort (issue #1100).
  try {
    await pollFrictionSweep(data, engine);
  } catch (err) {
    console.error(`[poller] friction-sweep tick: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1182: refresh the open intermittent-test issue cache in the background (best-effort,
  // never throws; in-flight reads are shared) so a slow or rate-limited GitHub never stalls the poll.
  void refreshIntermittentTests();
  // Issue triage (issue #1157): correlate an issue author's reply to a request for missing info.
  if (github) {
    try {
      await pollTriageReplies(data, engine, currentTriageGithub());
    } catch (err) {
      console.error(`[poller] triage replies: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await pollEpicPhase(data, engine, engineRest);
  await pollTasklessPlanTermination(data, engine);
  await pollDeliveryGraphPhase(data, engine);
  await pollDeliveryProposals(data);
  if (engineRest) {
    const base = engineRest.restAddress.replace(/\/+$/, "");
    const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
    const plan = engineStagePlan(github, engine, token);
    if (plan.waveGates) await pollWaveGatesImpl(data, engine, token, base, headers);
    await pollCapabilityGatesImpl(data, engine, base, headers);
    await pollJobActivation(data, engineRest);
    await pollAgentActivations(data, engineRest);
    await pollIncidents(data, engineRest, plan.incidentFinisher);
  }
}

/** Which GitHub-consuming parts of `pollOnce`'s engine-REST block run this pass (issue #1183).
 * The wave-gate barrier classifies each armed target via GitHub (`fetchPrState`), and the incident
 * pass's finisher retires/finalizes finished PRs via GitHub — so both are withheld while the quota
 * deadline defers GitHub passes; the incident MIRROR (engine-only) still runs on the base cadence. */
export function engineStagePlan(
  github: boolean,
  engine: EngineClient,
  token: string,
): { waveGates: boolean; incidentFinisher: IncidentPrFinisher | undefined } {
  return github ? { waveGates: true, incidentFinisher: { engine, token } } : { waveGates: false, incidentFinisher: undefined };
}
