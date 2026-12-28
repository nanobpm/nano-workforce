// pr.merge — attempt to land the PR (SPEC §11). Returns `mergeStatus`:
//   • merged  — landed now (direct merge)            → process marks it merged
//   • queued  — added to the repo's merge queue       → process waits for `merge-landed`
//   • retry   — transient base/head-moved race        → process re-attempts on the settled base
//               via the bounded retry gate (no human, no remediation agent)
//   • blocked — GitHub refused (conflict / failing gate / perms) → escalate to a human, who
//               resolves it and replies to retry (the process re-arms and re-polls).
//   • dead-end-base — the PR's base already landed (issue #899); this worker retargeted it onto the
//               default branch → process replays its own commits (`senior:rebase`, when the old base
//               was squash/rebase-merged) and re-arms the merge. A failed retarget is `blocked`.
//   • deps-pending — a recorded dependency has not merged yet (re-checked under the dependency
//               lock at land time, issue #1134) → process re-parks at `wait-deps`
// HOW it lands is governed by the target repo's published merge protocol (#43): a `mergify-queue`
// repo (e.g. nanobpm/nano-bpm, auto-merge OFF) is landed by posting `@mergifyio queue` and
// waiting for the queue, NOT a direct `gh pr merge` — which that repo refuses. The actual gh/API
// calls live in app/github.ts; this worker records the attempt in the `merges` audit table and
// shapes the escalation payload on a block.
//
// MERGE-LOOP BACKSTOP (issue #923 §3): the convergence gate's verdict is only as fresh as the head
// it reviewed — a head that MOVED between convergence and landing, or a review that never existed
// (the #1443 fail-open), must not slip through at land time. Before running ANY land protocol this
// worker re-checks that a HEAD-CURRENT Copilot review exists; a missing/stale review blocks the
// landing (escalating to a human) instead of enqueueing/merging unreviewed code. An UNREADABLE
// review/head ALSO blocks (fails CLOSED, issue #927) — the old fail-open let nano-bpm#1467 land
// 49 s before its first review.

import type { AppJobHandler } from "@nanobpm/urban";
import { matchTags, tag } from "@nanobpm/urban/effect";
import { abandonTokenFromUrl } from "../../app/abandon.ts";
import { taskCompletions } from "../../app/agentCompletion.ts";
import { githubAssessmentCarryReader, postAssessmentCarried, postAssessmentCarriedStrict } from "../../app/assessmentCarry.ts";
import {
  advanceDeadEnd,
  answerNamesHead,
  bindLandingEvidence,
  checkBaseTarget,
  classifyBaseGuard,
  DEAD_END_INTENT,
  DEAD_END_REPLAY,
  DEAD_END_RESOLVED,
  type DeadEndDeps,
  encodeDeadEndIntent,
  encodeDeadEndReplay,
  encodeDeadEndResolved,
  escalatedHoldForJob,
  escalationAckForJob,
  landedElsewhereQuestion,
  lastAckedResolution,
  legacyResolvedUnbound,
  pendingDeadEnd,
  resolvedRearmForJob,
  unprovenLandingQuestion,
} from "../../app/baseGuard.ts";
import { loadStewardGrants } from "../../app/closerLookSteward.ts";
import { type HeadReader, makeDefaultReadHead } from "../../app/currentHead.ts";
import { keepsDraftUntilConverged } from "../../app/draftUntilConverged.ts";
import { findPostedCommand, parseRetryAt, postEnqueueCommentWithRetry, retryAtToken } from "../../app/enqueueComment.ts";
import { redact } from "../../app/friction.ts";
import {
  classifyPrLiveness,
  compareCommits,
  confirmMergedOnGitHub,
  enqueueViaComment,
  fetchBranchHead,
  fetchDraftHold,
  fetchIsDraftOrThrow,
  fetchLatestCopilotReview,
  fetchPrBase,
  fetchPrCommitShas,
  fetchPrHead,
  fetchPrState,
  fetchReviewThreads,
  mergePr,
  type PrState,
  parseReviewOpenFindings,
  prBaseRewritten,
  type ReviewThread,
  reconcileReviewOpenFindings,
  reopenPullRequestWithRetry,
  reviewVerdictExcerpt,
  updatePrBase,
  withoutNonRequiredCancelled,
} from "../../app/github.ts";
import { retryingGithubWorker, withGithubCancel } from "../../app/githubTransient.ts";
import {
  type AssessmentAcceptance,
  type AssessmentCarryReader,
  acceptanceFor,
  assessmentFixCompletionId,
  assessmentFixCompletionToken,
  assessmentQuestion,
  auditRecordsAcceptance,
  classifyAssessmentAnswer,
  completionStillHumanAccepted,
  HUMAN_ASSESSMENT_OUTCOME,
  HUMAN_DECISION_TOKEN,
  isAssessmentAccepted,
  isAssessmentOnly,
  postCarriedOnce,
  reviewBodyHash,
  reviewBodyToken,
  STEWARD_ACCEPTOR,
  verifiedAssessmentAnswer,
} from "../../app/humanAssessment.ts";
import { type IssueComment, listIssueComments } from "../../app/issuePrLink.ts";
import { NATIVE_RESERVATION_KEPT_PREFIX, NATIVE_RESERVATION_PREFIX, recordMergedOnce, recordUnlessRepeat } from "../../app/mergeAudit.ts";
import { classifyMergeLanding, DEFAULT_MERGE_PROTOCOL, loadMergeProtocolChecked, type MergeProtocol, withGithubRequiredChecks } from "../../app/mergeProtocol.ts";
import { awaitMergifyEnqueue, classifyMergifyEnqueue, MERGIFY_ENQUEUE_CONFIRM_TIMEOUT_MS, type MergifyQueueState, mergifyQueueState } from "../../app/mergifyEnqueue.ts";

/** The posted command's comment id recorded in an `enqueue-posted` audit detail, if any. */
function parseCommentId(detail: string | null): number | null {
  const m = /\bcomment-id=(\d+)\b/.exec(detail ?? "");
  return m ? Number(m[1]) : null;
}

import { classifyClosedObservation, closedPrIsGone, MERGE_STAGE_LIVE_OWNER, readCloseIntent, reopenNwfClosed } from "../../app/closeIntent.ts";
import { firstPendingDependency, withDependencyLock } from "../../app/overlapOrdering.ts";
import { ensurePr } from "../../app/prSubmit.ts";
import { abandonClosedPr } from "../../app/prTermination.ts";
import {
  headCiGreen,
  rebaseReviewDecision,
  recordRebaseDecision,
  reviewVerdictClean,
} from "../../app/rebaseReviewCarry.ts";
import { isReviewMissingOrStale, parseReviewHead, REVIEW_WAIT_ENDED_OUTCOME, reviewHeadToken } from "../../app/reviewWait.ts";
import { MERGE_ADMIN, MERGE_METHOD } from "../../app/serviceConfig.ts";
import { PR_WAIT_MERGE_ANSWER_ELEMENT } from "../../app/userTasks.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`MergeAttemptIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.merge"];

interface Out extends Record<string, unknown> {
  mergeStatus: "merged" | "queued" | "blocked" | "retry" | "abandoned" | "review-pending" | "review-findings" | "deps-pending" | "dead-end-base";
  /** Issue #899: on `dead-end-base`, whether the PR's own commits must be replayed onto the default
   * branch (the old base was squash/rebase-merged), the old base, and the replay brief. */
  deadEndRebase?: boolean;
  deadEndBase?: string;
  deadEndRebaseBrief?: string | null;
  /** On `retry`: true when the pass only waited out GitHub's advertised retry deadline (no merge
   * attempt was made), so the model does NOT charge it to the merge-attempt budget. */
  mergeCooldown?: boolean;
  status?: string;
  question?: string;
  /** The head the backstop found unreviewed (issue #1034) — named in the review escalation. */
  reviewHead?: string;
  /** A human's `fix: …` answer to a "Needs a closer look" assessment (issue #1037), carried into the
   * reconvergence hand-off as the round agent's instructions. */
  assessmentAnswer?: string;
  /** Issue #901: on a land-time `blocked`, true when the live head carried failing checks — the
   * model routes it to fix-ci (within `ciFixMax`) instead of escalating. */
  blockedByChecks?: boolean;
  /** Issue #901: the failing-check count/names read at land time, for the fix-ci route. */
  attemptFailingChecks?: number;
  attemptFailingChecksList?: string;
  /** Issue #898: on `blocked`, which guard refused the merge (`base-guard`, `github-refusal`, `uncertain-outcome`, …), so the
   * escalation and engine variables name the cause directly. */
  mergeBlockMethod?: string;
}

// The backstop's review reader — the SAME shape the converge-gate binds (`{ body, commitId }`,
// `null` = unverifiable). Injectable so tests drive the missing/stale/head-current matrix without
// a transport.
/**
 * Transport timeout for an I/O step inside a budgeted phase (issue #1246): never longer than the lock
 * I/O budget NOR the phase's remaining budget, so the request cannot outlive the race that releases
 * the dependency lock. Floors at 1 ms (an exhausted budget times out immediately, never unbounded).
 */
export function phaseCappedTimeoutMs(lockIoMs: number, remainingMs: number): number {
  const r = Number.isFinite(remainingMs) ? remainingMs : 0;
  return Math.max(1, Math.min(lockIoMs, Math.floor(r)));
}

export type MergeReviewReader = (repo: string, prNumber: number) => Promise<{ body: string; commitId: string | null } | null>;

/** Absolute budget for the enqueue post phase: the 600 s `pr.merge` timeout (nano.app.json) minus the
 * 3 min confirmation wait and a safety margin. */
export const ENQUEUE_POST_PHASE_BUDGET_MS = 6 * 60_000;

/** Review #1793: ONE absolute deadline for a whole `pr.merge` invocation, anchored at job entry: the
 * 600 s `pr.merge` timeout (nano.app.json) minus {@link MERGE_PERSIST_RESERVE_MS} kept free to persist
 * the outcome. Every post-confirmation reconcile read (Mergify comments, merged-state verification)
 * is capped against it, so slow retries plus the confirmation wait can never push them past the lease. */
export const MERGE_PERSIST_RESERVE_MS = 30_000;
export const MERGE_INVOCATION_BUDGET_MS = 600_000 - MERGE_PERSIST_RESERVE_MS;

const defaultReadReview: MergeReviewReader = (repo, prNumber) =>
  fetchLatestCopilotReview(repo, prNumber, process.env.GITHUB_TOKEN ?? "");
// The SAME branch-ref-over-stale-`head.sha` reader the converge-gate / progress-check / poller
// bind (#786/#799), so the backstop's staleness comparison sees the exact head the gate did.
const defaultReadHead: HeadReader = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

/** Live review-thread reader for the backstop's summary reconciliation (issue #1018). */
export type MergeThreadsReader = (repo: string, prNumber: number) => Promise<ReviewThread[] | null>;
const defaultReadThreads: MergeThreadsReader = (repo, prNumber) =>
  fetchReviewThreads(repo, prNumber, process.env.GITHUB_TOKEN ?? "");

/** PR conversation-comment reader (issue #1037: a `nano-assessment: accept <sha>` marker). */
/** `signal` (issue #1430) cancels the read when a bounded caller inside the dependency lock abandons it. */
export type MergeCommentsReader = (repo: string, prNumber: number, signal?: AbortSignal) => Promise<IssueComment[] | null>;
const defaultReadComments: MergeCommentsReader = (repo, prNumber, signal) =>
  listIssueComments(repo, prNumber, process.env.GITHUB_TOKEN ?? "", undefined, signal);

const BLOCK_UNVERIFIABLE_REVIEW =
  "the PR's Copilot review state or current HEAD could not be read, so a head-current reviewer verdict cannot be verified (the backstop fails CLOSED on an unverifiable read)";

const BLOCK_NO_HEAD_CURRENT_REVIEW =
  "no head-current Copilot review exists for the PR's current HEAD (the head moved after the last review, or no review was ever submitted). A head-current reviewer verdict is required before landing";

/** Build the handler with injectable GitHub readers. The default export binds the real readers;
 * tests inject stubs for the backstop matrix. */
/** Real-time budget for each operator-hold GitHub read (draft state / draft-hold timeline). */
export const HOLD_READ_BUDGET_MS = 30_000;

/** Transport deadline for every GitHub/Mergify call made INSIDE the land-time dependency lock
 * (issue #1246). Overlap enrollment waits for that lock while holding the repo-wide overlap lock, so
 * an unbounded call here would stall every later enrollment in the repo. Writes (merge, enqueue
 * comment) are cancelled at this deadline and reconciled (uncertain → write-ahead entry kept); reads
 * that overrun fail closed (re-park / retry). */
export const LOCK_IO_BUDGET_MS = 60_000;

/** Retry bounds for the land-time review-backstop reads (issue #1505): a transient GitHub/gh failure is
 * retried with exponential backoff INSIDE the job before the backstop fails closed and escalates. */
export const BACKSTOP_READ_RETRY = { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 10_000, attemptBudgetMs: HOLD_READ_BUDGET_MS };

/** Why one backstop read attempt yielded nothing usable (issue #1505) — logged, never swallowed. */
function backstopReadFailure<T>(value: T | null, isUsable: (v: T | null) => boolean): string | null {
  return isUsable(value) ? null : value === null || value === undefined ? "read returned null" : "read returned an empty value";
}

/**
 * Read a backstop input with bounded retries (issue #1505). Each attempt is raced against a deadline;
 * a throw, timeout, null or unusable value is LOGGED (redacted) and retried with backoff. Resolves the
 * first usable value, or `null` once every attempt failed (the caller then fails CLOSED, issue #927).
 */
export async function readBackstopWithRetry<T>(
  label: string,
  read: (signal: AbortSignal) => Promise<T | null>,
  isUsable: (v: T | null) => boolean,
  log: (msg: string) => void,
  opts: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; attemptBudgetMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T | null> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? BACKSTOP_READ_RETRY.maxAttempts);
  const base = opts.baseDelayMs ?? BACKSTOP_READ_RETRY.baseDelayMs;
  const cap = opts.maxDelayMs ?? BACKSTOP_READ_RETRY.maxDelayMs;
  const budget = opts.attemptBudgetMs ?? BACKSTOP_READ_RETRY.attemptBudgetMs;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let reason: string | null;
    try {
      const r = await withinDeadline(read, budget);
      if (!r.done) reason = `timed out after ${budget} ms`;
      else {
        reason = backstopReadFailure(r.value, isUsable);
        if (reason === null) return r.value;
      }
    } catch (err) {
      reason = `threw: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`;
    }
    log(redact(`${label} attempt ${attempt}/${maxAttempts} failed — ${reason}`));
    if (attempt < maxAttempts) await sleep(Math.min(cap, base * 2 ** (attempt - 1)));
  }
  return null;
}

export function makeHandler(deps: {
  readReview: MergeReviewReader;
  readHeadSha: HeadReader;
  readThreads?: MergeThreadsReader;
  readComments?: MergeCommentsReader;
  /** Human draft-hold reader (issue #1140); tests stub it. */
  readDraftHold?: (repo: string, number: number, signal?: AbortSignal) => Promise<boolean | null>;
  /** Live draft flag for the late hold re-check before each landing side effect (issue #1140); tests stub it. */
  readIsDraft?: (repo: string, number: number, signal?: AbortSignal) => Promise<boolean | null>;
  /** Budget for each operator-hold GitHub read (default {@link HOLD_READ_BUDGET_MS}); a timeout holds. */
  holdReadBudgetMs?: number;
  /** Retry bounds for the late draft-state re-read (issue #1743); tests shrink them. */
  draftReadRetry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; totalBudgetMs?: number; sleep?: (ms: number) => Promise<void> };
  /** Canonical merged confirmation (state MERGED + mergedAt, issue #1221); tests stub it. */
  confirmMerged?: (repo: string, number: number, token: string) => Promise<boolean | null>;
  /** Issue #1052: carry an acceptance across merge-only heads. Omitted ⇒ exact-head only (unit fixtures). */
  carry?: {
    reader: (repo: string, prNumber: number) => AssessmentCarryReader | null;
    post: (repo: string, prNumber: number, marker: string) => Promise<void>;
    /** Rebase-carry comment poster that REJECTS on failure (the audit row is written only after it
     * resolves). Omitted ⇒ `post`. */
    postStrict?: (repo: string, prNumber: number, marker: string) => Promise<void>;
    /** PR conversation comment bodies, to reconcile a rebase-carry comment a crashed attempt already
     * posted (null/throw ⇒ unreadable, not recorded this poll). Omitted ⇒ none (unit fixtures). */
    listComments?: (repo: string, prNumber: number) => Promise<readonly string[] | null>;
  };
  /** Retry bounds for posting the enqueue comment (issue #1239); tests shrink them. */
  enqueueRetry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number };
  /** Retry bounds for the review-backstop reads (issue #1505); tests shrink them. */
  backstopRetry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; attemptBudgetMs?: number; sleep?: (ms: number) => Promise<void> };
  /** Deadline for each GitHub call inside the dependency lock (default {@link LOCK_IO_BUDGET_MS}). */
  lockIoBudgetMs?: number;
  /** Whole-invocation budget (default {@link MERGE_INVOCATION_BUDGET_MS}); reconcile reads past it are `unknown`. */
  invocationBudgetMs?: number;
  /** Merge-protocol loader (tests stub a hung read); defaults to {@link loadMergeProtocolChecked}.
   * Resolves `null` when the policy is UNREADABLE so the land fails closed instead of defaulting. */
  loadProtocol?: (repo: string, token: string, signal?: AbortSignal) => Promise<MergeProtocol | null>;
  /** Bounds for the Mergify enqueue-confirmation poll (issue #1165); tests shrink them. */
  /** Reopens a PR nwf closed for a fresh head run (issue #1257); tests inject it. */
  reopen?: (repo: string, prNumber: number, closedSinceMs: number, closedEventId?: number, stillOwns?: () => Promise<boolean>) => Promise<boolean>;
  /** Live PR-state reader for the post-refusal check re-read (issue #901); tests inject it. */
  readPrState?: (repo: string, prNumber: number) => Promise<PrState | null>;
  /** Dead-end-base retarget + ancestry transport (issue #899); tests inject it. */
  deadEnd?: DeadEndDeps;
  /** Dead-end-base guard reader (issue #899); tests inject a confirmed/open base. */
  checkBase?: typeof checkBaseTarget;
  /** A merged base PR's own commit SHAs (issue #1777); tests inject them. */
  landingCommits?: (repo: string, prNumber: number) => Promise<readonly string[] | null>;
  /** Whether the child PR's base was force-pushed while it was open (issue #1777); `null` = unreadable. */
  childBaseRewritten?: (repo: string, prNumber: number) => Promise<boolean | null>;
  enqueueConfirm?: {
    timeoutMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  };
}): AppJobHandler<In, Out> {
  const { readReview, readHeadSha } = deps;
  const readDraftHold = deps.readDraftHold ?? ((r: string, n: number, signal?: AbortSignal) => fetchDraftHold(r, n, process.env.GITHUB_TOKEN ?? "", undefined, signal));
  const readIsDraft =
    deps.readIsDraft ??
    // Cancellable (issue #1430): the bounded caller's signal reaches the transport, so an abandoned
    // read never keeps running after the dependency lock is released.
    ((r: string, n: number, signal?: AbortSignal) => fetchIsDraftOrThrow(r, n, process.env.GITHUB_TOKEN ?? "", undefined, signal));
  const holdBudgetMs = deps.holdReadBudgetMs ?? HOLD_READ_BUDGET_MS;
  const readThreads = deps.readThreads ?? defaultReadThreads;
  const readComments = deps.readComments ?? defaultReadComments;
  const confirmMerged = deps.confirmMerged ?? confirmMergedOnGitHub;
  const reopen = deps.reopen ?? ((r: string, n: number, closedSinceMs: number, closedEventId?: number, stillOwns?: () => Promise<boolean>) => reopenPullRequestWithRetry(r, n, { closedSinceMs, ...(closedEventId !== undefined ? { closedEventId } : {}), ...(stillOwns ? { stillOwns } : {}) }));
  const carry = deps.carry ?? { reader: () => null, post: async () => {} };
  const readPrState =
    deps.readPrState ?? ((r: string, n: number) => fetchPrState(r, n, process.env.GITHUB_TOKEN ?? ""));
  // CONFIRMATION reads (PR #1791 review) must bypass the gh snapshot cache: a re-read that reuses `pre`'s
  // cached CLOSED snapshot cannot see an operator reopen. Injected readers are preserved verbatim.
  const confirmPrState =
    deps.readPrState ?? ((r: string, n: number) => fetchPrState(r, n, process.env.GITHUB_TOKEN ?? "", { fresh: true }));
  // Issue #901 (PR #1396 review): EVERY outcome carries an explicit `blockedByChecks`, so a later
  // non-CI `blocked` can never inherit a stale `true` from an earlier attempt's process variable.
  const lockIoMs = deps.lockIoBudgetMs ?? LOCK_IO_BUDGET_MS;
  const loadProtocol = deps.loadProtocol ?? ((r: string, t: string, signal?: AbortSignal) => loadMergeProtocolChecked(r, t, undefined, signal ? { signal } : {}));
  const handler: AppJobHandler<In, Out> = async (job, app) => {
    const r = await attempt(job, app);
    return r && r.mergeStatus === "blocked" ? { blockedByChecks: false, ...r } : r;
  };
  const attempt: AppJobHandler<In, Out> = async (job, app) => {
  const invocationDeadline = (deps.enqueueConfirm?.now ?? Date.now)() + (deps.invocationBudgetMs ?? MERGE_INVOCATION_BUDGET_MS);
  const { prKey, repo, prNumber, round, abandonUrl } = job.variables;
  const token = process.env.GITHUB_TOKEN ?? "";
  const now = new Date().toISOString();

  // Heal a missing FK parent (engine/app.db desync) before any child `merges` insert below so a
  // land attempt never dies with an opaque `FOREIGN KEY constraint failed` incident. The merge-loop
  // instance carries repo+prNumber (and the converged round) but not prUrl; ensurePr derives the
  // canonical URL from them, keeps the healed round faithful, and preserves the agent's abandon
  // token so its cooperative-abort check keeps resolving.
  await ensurePr(app.data, {
    prKey,
    repo,
    number: prNumber,
    round,
    abandonToken: abandonTokenFromUrl(abandonUrl),
    // Bind the recovering job's instance as owner (issue #1366 review): insert-only, an existing owner is kept.
    processKey: job.processInstanceKey != null ? String(job.processInstanceKey) : null,
  });

  // Idempotent already-merged short-circuit. When the poller routes an out-of-band-merged PR back
  // through `attempt-merge` (service.ts publishes `merge-ready` on the `waiting_merge` out-of-band
  // branch), the PR is already landed on GitHub. Re-running the land protocol would post a spurious
  // `@mergifyio queue` comment (mergify-queue repos) or a redundant merge call, so detect the merged
  // state first and complete the loop directly. Runs AFTER ensurePr so the `merges` audit row has its
  // FK parent, and BEFORE the base-guard/protocol logic. Best-effort: a transport hiccup falls through
  // to the normal path rather than blocking a genuine merge.
  // Right before a merge: a FRESH read through the snapshot fragment, never a cached one (#1344).
  const pre = await fetchPrState(repo, prNumber, token, { fresh: true }).catch(() => null);
  const liveness = classifyPrLiveness(pre);
  // Verify-before-terminal (issue #1221, PR #1224 review): `fetchPrState`'s `merged` is a weaker OR
  // predicate, and a `merged` audit row alone makes the read model report terminal success. Only
  // short-circuit when GitHub canonically confirms the merge (state MERGED + mergedAt); otherwise
  // fall through to the normal protocol exactly like an unreadable state.
  if (liveness === "merged" && (await confirmMerged(repo, prNumber, token).catch(() => null)) === true) {
    await recordMergedOnce(app.data, {
      pr_key: prKey,
      method: "already-merged",
      detail: "PR was already merged on GitHub (landed out-of-band)",
      at: now,
    });
    return { mergeStatus: "merged" };
  }

  // Closed-not-merged short-circuit (#342). A PR CLOSED on GitHub without merging (e.g. superseded
  // by a newer PR) can never land: falling through to the land protocol would return
  // blocked/conflict and escalate a merge no human can complete, orphaning the process on a dead
  // PR (#350). Instead record a terminal `abandoned` audit row and drive the loop down its
  // terminate/abandon end event — NOT `merge-esc-conflict`. This opens NO escalation and parks NO
  // user task: a closed PR is terminal state, not a human decision. Symmetric with the merged
  // short-circuit above and runs on the same live-state read, so one `fetchPrState` classifies both.
  if (liveness === "closed") {
    // NWF-CLOSED PR (issue #1257): the fresh-head-run close+reopen nudge closed this PR itself and could
    // not confirm the reopen. That is not a human close: reopen it, and if it still won't reopen,
    // escalate actionably — never abandon finished work silently.
    // A failed lookup PROPAGATES (job retries): only a successful read with no marker may abandon.
    const rows = await app.data
      .table<{ pr_key: string; status: string | null; process_key: string | null; fresh_head_run_head: string | null }>("pull_requests", "pr_key")
      .find({ pr_key: prKey });
    const baseRow = rows[0];
    // ONE fresh snapshot (PR #1673 review): owner, marker and liveness are all read from the SAME
    // tracking-view row (falling back to the base row only when the view row is absent), so a
    // resubmission or a poller release landing between two reads can never pair a stale owner/marker
    // with fresh liveness. An ordinary cancellation leaves the BASE status unchanged and derives
    // `abandoned` only in the view, so liveness must come from the view's `derived_status`.
    const tracked =
      baseRow == null
        ? undefined
        : (
            await app.data
              .table<{ pr_key: string; derived_status: string | null; process_key: string | null; fresh_head_run_head: string | null }>(
                "pull_requests__tracking",
                "pr_key",
              )
              .find({ pr_key: prKey })
          )[0];
    const row = baseRow == null ? undefined : tracked == null ? baseRow : {
            ...baseRow,
            process_key: tracked.process_key !== undefined ? tracked.process_key : baseRow.process_key,
            fresh_head_run_head: tracked.fresh_head_run_head !== undefined ? tracked.fresh_head_run_head : baseRow.fresh_head_run_head,
          };
    // OWNERSHIP (PR #1673 review): a merge job whose run was replaced (`process_key` advanced by a
    // resubmit) is a stale straggler — it must neither reopen the PR nor abandon the replacement run.
    const ownerKey = row?.process_key == null ? "" : String(row.process_key).trim();
    const jobKey = job.processInstanceKey == null ? "" : String(job.processInstanceKey);
    if (ownerKey !== "" && jobKey !== "" && ownerKey !== jobKey) {
      app.log.info("merge: stale merge job on a closed PR exits without mutating the replacement run", { prKey });
      return { mergeStatus: "abandoned" };
    }
    // Only a LIVE owner with a CONFIRMED close intent may reopen: an unconfirmed request (the close never
    // provably landed) or a terminal/cancelled run never authorises reopening a closed PR.
    // `converged` is not excluded: the merge stage legitimately runs on a converged row.
    const liveStatus = tracked?.derived_status ?? row?.status ?? null;
    const ownerLive = row != null && liveStatus !== "abandoned" && liveStatus !== "merged";
    // Issue #1782: the close+reopen intent is keyed by PR (not by run), read fresh here.
    const intent = ownerLive ? await readCloseIntent(app.data, prKey) : null;
    const closeKind = classifyClosedObservation(intent);
    const nwfClosedHead = closeKind === "reopen" && intent !== null ? intent.head : null;
    if (closeKind === "unknown") {
      // An unconfirmed request survives only an UNKNOWN close outcome (a disproven close settles it): the
      // close may have been nwf's own, so neither reopen (no proof) nor abandon (it may be finished work).
      // Skip escalation only on a POSITIVE OPEN/MERGED re-check: an unreadable state escalates.
      const again = classifyPrLiveness(await confirmPrState(repo, prNumber).catch(() => null));
      if (again === "open" || again === "merged") return { mergeStatus: "retry", mergeCooldown: true };
      return {
        mergeStatus: "blocked",
        status: "blocked",
        question:
          "nwf started closing this PR (close+reopen to trigger a fresh CI run on its head) but could not confirm whether its close landed, and the PR is now closed. " +
          "If nwf closed it, reopen it on GitHub and reply to retry; if a person closed it intentionally, cancel this run.",
      };
    }
    if (nwfClosedHead === null) {
      // The poller may have reopened the PR (and replaced its marker) between `pre` and this read:
      // re-check liveness before abandoning, and retry if it is no longer closed.
      // Fenced against a close intent committed during the re-read (PR #1791 review): the ONE shared
      // transition-fenced gate decides, so nwf's own in-flight close never abandons the owner.
      const reconfirm = async () => classifyPrLiveness(await confirmPrState(repo, prNumber).catch(() => null)) === "closed";
      const gone = ownerLive ? await closedPrIsGone(app.data, prKey, reconfirm, jobKey === "" ? undefined : jobKey) : await reconfirm();
      if (!gone) return { mergeStatus: "retry", mergeCooldown: true };
    }
    if (nwfClosedHead !== null) {
      // Capture the owner this operation acts for BEFORE the awaited reopen.
      const actedOwner = row?.process_key ?? null;
      // Bound to the confirmed close's evidence (PR #1780); none → fail closed (escalate below). Settles only
      // the confirmed close this reopen answers (a newer nudge's intent is kept).
      if (intent !== null && (await reopenNwfClosed(app.data, intent, reopen, repo, prNumber, MERGE_STAGE_LIVE_OWNER))) {
        // Superseded while the reopen was awaited (PR #1673 review): exit instead of retrying into
        // pr.arm-merge, which would re-stage the replacement run's PR.
        const nowOwner = (await app.data.table("pull_requests", "pr_key").find({ pr_key: prKey }).catch(() => []))[0]?.process_key;
        if (actedOwner != null && nowOwner != null && String(nowOwner) !== String(actedOwner)) {
          app.log.info("merge: superseded during reopen; stale merge job exits", { prKey });
          return { mergeStatus: "abandoned" };
        }
        app.log.info("merge: reopened a PR nwf closed for a fresh head run", { prKey });
        return { mergeStatus: "retry", mergeCooldown: true };
      }
      // Another actor may have reopened and merged it during the retry window: re-check before
      // escalating so a merged PR takes the merged short-circuit on the retry instead.
      const after = classifyPrLiveness(await confirmPrState(repo, prNumber).catch(() => null));
      // Only a POSITIVE OPEN/MERGED re-check skips escalation; `unknown` must not cycle silently.
      if (after === "open" || after === "merged") return { mergeStatus: "retry", mergeCooldown: true };
      return {
        mergeStatus: "blocked",
        status: "blocked",
        question:
          "nwf closed this PR (close+reopen to trigger a fresh CI run on its head) but could not safely confirm or complete the reopen: " +
          "it may have failed, or the PR may since have been closed again by a person, which nwf never overrides. " +
          "If that later close was intentional, cancel this run; otherwise confirm reopening is wanted, reopen it on GitHub, then reply to retry.",
      };
    }
    // One canonical abandon writer (`abandonClosedPr`, app/service.ts) records the terminal `merges`
    // audit row and flips the `pull_requests` row — and every `plan_tasks` row keyed to this PR — to
    // `abandoned`. Flipping the task row (not just the PR row) drops a dead wave member out of the
    // wave-merge gate (#352). This branch drives the model's terminate/abandon end event, which runs
    // NO mark-merged worker, so the terminal write must happen here; `ensurePr` above guarantees the
    // PR row exists to update. Symmetric with the merged short-circuit on the same live-state read.
    await abandonClosedPr(
      app.data,
      prKey,
      "PR was closed on GitHub without merging (e.g. superseded) — abandoning the merge loop",
      // OWNER-bound (PR #1791 review): a resubmission that replaced this run since the ownership check
      // above is a live run; its row and tasks must not be abandoned by this straggler.
      ownerKey !== "" ? { expectedOwner: ownerKey } : {},
    );
    return { mergeStatus: "abandoned" };
  }

  // OPERATOR HOLD (issue #1140): the land-time choke point every path to `attempt-merge` crosses (the
  // poller's `merge-ready`, the stall probe, a retry reply). Two holds refuse the landing outright:
  //   • merge intent withdrawn — the row's `merge_requested` projection is 0 (an adopted
  //     `--autoMerge=false` resubmit narrowed the merge stage);
  //   • a HUMAN draft hold — the PR is a draft that a person converted back to draft (or whose
  //     timeline is unreadable: fail CLOSED). A draft is never landed, and the worker never un-drafts.
  // Both escalate (blocked) so the human who placed the hold decides; nothing is queued or merged.
  // A row read failure THROWS (fails the job, which the engine retries): an unreadable intent must never
  // be indistinguishable from "no hold" and let the landing proceed (fail closed).
  const readIntentWithdrawn = async (): Promise<boolean> => {
    const row = await app.data.table("pull_requests", "pr_key").get(prKey);
    return row != null && Reflect.get(row, "merge_requested") === 0;
  };
  const intentWithdrawn = await readIntentWithdrawn();
  const draftHeld = pre?.isDraft === true && (await boundedRead((signal) => readDraftHold(repo, prNumber, signal), holdBudgetMs)) !== false;
  // LATE re-check before EVERY landing side effect (enqueue post, each enqueue retry, the direct merge):
  // the operator can withdraw intent or re-draft the PR after the snapshot above, and an enqueue retry
  // can wait minutes. Returns the hold reason, or null when still clear. Any unreadable input is a hold
  // (fail closed) — the landing is deferred, never forced.
  // Split so callers can ORDER them around the final head read (PR #1314 review): the REMOTE draft
  // reads run BEFORE the last head re-read (a push during them is then caught by that head check), and
  // the cheap LOCAL intent read runs immediately before the side effect.
  // Each remote read is BOUNDED (PR #1314 review): the worker holds the dependency lock, so a stalled
  // GitHub read must not wedge it (and the withdrawal pass waiting on that lock). Timeout = unknown = hold.
  // Issue #1743: an UNREADABLE draft state is a transient fault, not a human hold. Retry the bounded
  // read with backoff (inside a total budget, so the dependency lock is never held unboundedly); only
  // after the retries are exhausted does it fail closed — worded as a READ FAILURE with the cause.
  // `deadlineAt` (PR #1744 review): when called inside a bounded enclosing phase (the enqueue retry's
  // precondition re-check), the draft retry loop never outlives that phase.
  const remoteHold = async (deadlineAt?: number, clock: () => number = Date.now): Promise<string | null> => {
    const draftRead = await readDraftStateWithRetry((signal) => readIsDraft(repo, prNumber, signal), holdBudgetMs, {
      ...deps.draftReadRetry,
      ...(deadlineAt === undefined ? {} : { deadlineAt, now: clock }),
    });
    if (draftRead.value === null) {
      return `${READ_FAILURE_PREFIX} draft state could not be re-read before landing after ${draftRead.attempts} attempt(s) (${draftRead.error}) — this is a GitHub read failure, not an operator hold`;
    }
    const draft = draftRead.value;
    const holdReadMs = deadlineAt === undefined ? holdBudgetMs : Math.min(holdBudgetMs, deadlineAt - clock());
    if (draft && (holdReadMs <= 0 || (await boundedRead((signal) => readDraftHold(repo, prNumber, signal), holdReadMs)) !== false)) return "the PR was put on a draft hold before landing";
    return null;
  };
  const intentHold = async (): Promise<string | null> => {
    const withdrawn = await readIntentWithdrawn().catch(() => null);
    if (withdrawn !== false) return withdrawn === null ? "merge intent could not be re-read before landing" : "merge intent was withdrawn (autoMerge=false) before landing";
    return null;
  };
  const lateHold = async (): Promise<string | null> => (await remoteHold()) ?? (await intentHold());
  if (intentWithdrawn || draftHeld) {
    const detail = intentWithdrawn
      ? "merge intent was withdrawn for this run (autoMerge=false) — the merge stage is on hold"
      : "the PR is a draft placed on hold by a person (converted to draft) — a draft hold is never overridden";
    await app.data.table("merges", "id").insert({ pr_key: prKey, outcome: "blocked", method: "operator-hold", detail, at: now });
    return {
      mergeStatus: "blocked",
      status: "blocked",
      question: intentWithdrawn
        ? `Merge refused: ${detail}. Re-run converge with autoMerge=true to release the hold and reply to retry, or cancel the run.`
        : `Merge refused: ${detail}. Mark the PR ready for review (gh pr ready ${prNumber} --repo ${repo}) to release the hold and reply to retry, or cancel the run.`,
    };
  }

  // MERGE-LOOP BACKSTOP (issue #923 §3): refuse to land without a HEAD-CURRENT Copilot review. The
  // convergence gate's verdict is only as fresh as the head it reviewed — a head that MOVED between
  // convergence and landing (a fix-ci / rebase push, an out-of-band commit), or a review that never
  // existed at all (the nano-bpm#1443 fail-open: merged with ZERO reviews), must not slip through
  // at land time. Runs AFTER the merged/closed short-circuits (an already-terminal PR needs no
  // verdict) and BEFORE any land protocol (the `@mergifyio queue` comment is itself the landing
  // for a queue repo). Fails CLOSED on an UNREADABLE review/head too (issue #927).
  const backstopLog = (msg: string) => app.log("warn", `merge: ${msg}`, { prKey });
  const [backstopReview, backstopHead] = await Promise.all([
    // Issue #1505: a transient read failure is retried with backoff and every failure is LOGGED with its
    // real cause (timeout / gh error / parse / empty head) before the backstop fails closed below.
    readBackstopWithRetry(`review-backstop ${prKey} review read`, (signal) => withGithubCancel(signal, () => readReview(repo, prNumber)), (v) => v != null, backstopLog, deps.backstopRetry),
    readBackstopWithRetry(
      `review-backstop ${prKey} head read`,
      (signal) => readHeadSha(repo, prNumber, undefined, { signal, throwOnError: true }),
      (v) => typeof v === "string" && v.trim() !== "",
      backstopLog,
      deps.backstopRetry,
    ),
  ]);
  // FAIL CLOSED (issue #927): a gate whose job is "never land unreviewed" must not land on an
  // UNVERIFIABLE read. nano-bpm#1467 merged 49 s before its first Copilot review because a `null`
  // review/head read (or an empty head) skipped this check entirely. An unreadable review or head now
  // blocks (escalating to a human, who replies to retry); a VERIFIED missing/stale review instead
  // takes the automated request-and-wait path below (issue #939).
  const headTrimmed = (backstopHead ?? "").trim();
  const unverifiable = backstopReview === null || headTrimmed === "";
  // AUTOMATABLE REMEDY (issue #939): a VERIFIED read showing no head-current review (the loop's own
  // rebase/fix push moved the head, or no review exists yet) is not a human decision — the only
  // remedy is "request a Copilot review and wait for it". Return `review-pending` so the model
  // requests the review itself and waits on a bounded timer, escalating only when it never arrives.
  // CLEAN-REBASE CARRY (issue #1497): a head moved only by a rebase/merge from base that applied every
  // hunk of the PR unchanged keeps the converged review verdict — no new review round. A rebase that
  // resolved conflicts by hand still takes the review-pending path, scoped to the conflict resolution.
  let carried = false;
  if (!unverifiable && isReviewMissingOrStale(backstopReview.commitId, headTrimmed)) {
    const decision = await rebaseReviewDecision({
      reviewedHead: backstopReview.commitId,
      head: headTrimmed,
      reviewClean: await reviewVerdictClean(backstopReview.body, () => readThreads(repo, prNumber)),
      reader: carry.reader(repo, prNumber),
    });
    // A carry skips the review, so it must PIN required-CI-green to the exact head it carries onto:
    // `merge-ready` carries no SHA, and a rebase pushed after that poll is not CI-verified (PR #1502
    // review). A fresh state read for this head that isn't CLEAN falls back to the review path.
    // Readiness is judged under the repo's merge protocol (declared requiredChecks, Mergify pre-enqueue);
    // an unreadable protocol fails closed to the review path.
    let carryCiGreen = false;
    if (decision.kind === "carried") {
      const [carryState, carryProtocol] = await Promise.all([
        fetchPrState(repo, prNumber, token, { fresh: true, withReviewThreads: true }).catch(() => null),
        boundedRead((signal) => loadProtocol(repo, token, signal), lockIoMs),
      ]);
      carryCiGreen = headCiGreen(carryState, headTrimmed, carryProtocol);
    }
    if (decision.kind === "scoped" || (decision.kind === "carried" && carryCiGreen)) {
      // Record the path once per head in the PR timeline (the merge audit + one PR comment) through THE
      // one shared recorder (also used by the poller): it reconciles a comment a crashed attempt already
      // posted, and serializes check/post/record per PR, so a retry never duplicates the timeline entry.
      // The carry LANDS only once its timeline record is durable (PR #1502 review): landing with a
      // failed post would merge without the record, and the already-merged short-circuit then never
      // retries it.
      const recorded = await recordRebaseDecision(prKey, decision, {
        audit: app.data.table("merges", "id"),
        listComments: () => (carry.listComments ?? (async () => []))(repo, prNumber),
        post: (body) => (carry.postStrict ?? carry.post)(repo, prNumber, body),
        now,
        log: (msg) => app.log("warn", `merge: ${msg}`, { prKey }),
      });
      carried = decision.kind === "carried" && recorded;
      // A verified clean carry whose RECORDING failed is a transient I/O fault, not a missing review:
      // take the bounded merge-retry route (no new review round), still never landing unrecorded.
      if (decision.kind === "carried" && !recorded) return { mergeStatus: "retry", mergeCooldown: false };
    }
  }
  if (!unverifiable && !carried && isReviewMissingOrStale(backstopReview.commitId, headTrimmed)) {
    await recordUnlessRepeat(app.data, {
      pr_key: prKey,
      outcome: "review-pending",
      method: "review-backstop",
      // The unreviewed head (issue #1034): /status derives `waiting_review(<sha7>)` from it.
      detail: `${BLOCK_NO_HEAD_CURRENT_REVIEW} ${reviewHeadToken(headTrimmed)}`,
      at: now,
    });
    return { mergeStatus: "review-pending", reviewHead: headTrimmed };
  }
  if (unverifiable) {
    const detail = BLOCK_UNVERIFIABLE_REVIEW;
    await app.data.table("merges", "id").insert({
      pr_key: prKey,
      outcome: "blocked",
      method: "review-backstop",
      detail,
      at: now,
    });
    return {
      mergeStatus: "blocked",
      status: "blocked",
      question:
        `Merge refused: ${detail}. ` +
        `Push no further commits, wait for the Copilot review of the current HEAD to land (or request one: ` +
        `gh api repos/${repo}/pulls/${prNumber}/requested_reviewers -X POST -f "reviewers[]=copilot-pull-request-reviewer[bot]"), ` +
        `let the convergence loop gate on it, then reply to retry.`,
    };
  }

  // A head-current review whose OWN summary still reports open findings (the same canonical
  // verdict parser the converge-gate uses) must block too: a summary-only "Changes recommended"
  // review that landed after convergence has no unresolved thread for mergeability polling to see.
  // Head-currentness is VERIFIED at this point (the fail-closed check above returned otherwise).
  // Reconciled against LIVE thread resolution exactly like the converge-gate (issue #1018), so a
  // frozen summary whose linked threads are all resolved doesn't bounce a converged PR back into
  // convergence forever. An unreadable thread set keeps the raw findings (fail CLOSED).
  let openFindings = parseReviewOpenFindings(backstopReview.body);
  let threads: ReviewThread[] | null = null;
  if (openFindings.length > 0) {
    threads = await readThreads(repo, prNumber).catch(() => null);
    if (threads !== null) openFindings = reconcileReviewOpenFindings(backstopReview.body, threads);
  }
  // HUMAN ASSESSMENT (issue #1037): a head-current 🔵 "Needs a closer look" verdict with no open
  // thread and no open-issue count asks for a HUMAN — no agent push can clear it (every new head gets
  // a fresh review free to say the same thing). Sending it to convergence made the fix agent chase an
  // unclearable verdict, and the merge loop spun arm → attempt → review-findings forever with no
  // escalation. Instead: a human acceptance recorded for THIS head (an answered escalation, or a
  // trusted `nano-assessment: accept <sha>` PR comment) lands it; a `fix: …` answer re-enters
  // convergence carrying the answer; otherwise park on exactly ONE escalation (the model's blocked
  // arm opens it and the token waits on the human — no further `pr.merge` attempt until answered).
  // Fail CLOSED: an unreadable audit history is NOT "no history" — `priorUnreadable` stops the
  // mergify-queue enqueue below from posting a duplicate command over an already-confirmed one.
  const priorRead = await app.data
    .table("merges", "id")
    .find({ pr_key: prKey })
    .catch(() => null);
  const priorUnreadable = priorRead === null;
  const prior = priorRead ?? [];
  // The re-arm after an answer stamps a `review-wait-ended` row; skip it to find the parked row.
  const ordered = [...prior]
    .filter((r) => String(r.outcome ?? "") !== REVIEW_WAIT_ENDED_OUTCOME)
    .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
  const completionId = Number(job.variables.completedCompletionId);
  const validCompletion = Number.isInteger(completionId) && completionId > 0;
  // Redelivery of a job whose verified `fix` answer was already recorded (the audit row landed but the
  // engine never acknowledged the result): the newest row is that `review-findings` row, stamped with
  // the winning completion id. Look past it to the park and replay the SAME verified decision.
  const head0 = ordered[0];
  const replayFix =
    validCompletion &&
    head0 !== undefined &&
    String(head0.outcome ?? "") === "review-findings" &&
    (String(head0.method ?? "") === "human-assessment" || String(head0.method ?? "") === "steward-assessment") &&
    parseReviewHead(typeof head0.detail === "string" ? head0.detail : null) === headTrimmed &&
    assessmentFixCompletionId(typeof head0.detail === "string" ? head0.detail : null) === completionId;
  // A recorded verified `fix` replays on redelivery REGARDLESS of the latest verdict: a newer clean
  // review of the same head must not let `mergePr` land the head a human requested changes to.
  if (replayFix || isAssessmentOnly(openFindings, threads)) {
    const comments = await readComments(repo, prNumber).catch(() => null);
    const newest = replayFix ? ordered[1] : ordered[0];
    const parkedOnThisHead =
      newest !== undefined &&
      String(newest.outcome ?? "") === HUMAN_ASSESSMENT_OUTCOME &&
      parseReviewHead(typeof newest.detail === "string" ? newest.detail : null) === headTrimmed;
    // The decision counts only when the EXACT winning completion of this assessment's `wait-merge-answer`
    // (its ledger id rides the resumed token as `completedCompletionId`) is a first-hand HUMAN answer
    // on THIS instance recorded after the park. The job's inherited `answer` variable is never trusted
    // on its own: a redelivered job, an agent/steward answer, or an auto-applied replay must not land.
    let answer: string | null = null;
    // Who made the verified decision: the escalation steward (issue #1358) is recorded as such, never
    // as a human approval.
    let answeredBySteward = false;
    if (parkedOnThisHead) {
      const row = validCompletion ? await taskCompletions(app.data).get(completionId).catch(() => null) : null;
      answer = verifiedAssessmentAnswer(row, {
        elementId: PR_WAIT_MERGE_ANSWER_ELEMENT,
        processInstanceKey: job.processInstanceKey != null ? String(job.processInstanceKey) : "",
        parkedAt: String(newest.at ?? ""),
      });
      answeredBySteward = answer !== null && row?.actor_kind === "agent";
      // A marker-resume completion is revalidated against the live comments (review r5068340666).
      if (answer !== null && !answeredBySteward && !completionStillHumanAccepted(row?.variables_json, comments, headTrimmed)) answer = null;
    }
    const decision = classifyAssessmentAnswer(answer);
    // A verified acceptance already recorded for THIS head survives landing retries: once an
    // `assessment-accepted` row exists for the head, a later `retry` row must not re-open the
    // assessment (it is no longer the newest row). A new head needs a new decision.
    // A STEWARD acceptance is never cached: its authority is a live, revertible grant, so each landing
    // retry re-derives it below against `loadStewardGrants` (review r4958641250).
    // Issues #1994, #2045: an assessor / auto-accept acceptance also binds to the exact review body it was
    // decided on, so a newer, different closer-look review on the same commit is not cleared by it.
    const acceptedBefore = auditRecordsAcceptance(prior, headTrimmed, backstopReview.body, comments !== null && isAssessmentAccepted(comments, headTrimmed));
    if (decision === "fix" && replayFix) {
      return { mergeStatus: "review-findings", assessmentAnswer: String(answer).trim() };
    }
    if (decision === "fix") {
      await app.data.table("merges", "id").insert({
        pr_key: prKey,
        outcome: "review-findings",
        method: answeredBySteward ? "steward-assessment" : "human-assessment",
        detail: `${answeredBySteward ? "steward" : "human"} assessment answered fix — re-entering convergence ${reviewHeadToken(headTrimmed)} ${assessmentFixCompletionToken(completionId)}`,
        at: now,
      });
      return { mergeStatus: "review-findings", assessmentAnswer: String(answer).trim() };
    }
    const acceptance: AssessmentAcceptance =
      acceptedBefore || decision === "accept" || comments === null
        ? { kind: "none" }
        : await acceptanceFor(comments, headTrimmed, carry.reader(repo, prNumber), await loadStewardGrants(app.data, prKey, { reviewBody: backstopReview.body }));
    await postCarriedOnce(acceptance, comments, (marker) => carry.post(repo, prNumber, marker));
    const byStewardAcceptance =
      decision === "accept"
        ? answeredBySteward
        : (acceptance.kind === "exact" || acceptance.kind === "carried") && acceptance.acceptor === STEWARD_ACCEPTOR;
    // An acceptance read from an assessor / auto-accept comment keeps its provenance and review binding (issues #1994, #2045):
    // cached as a human row it would clear a newer review on a landing retry.
    const boundMethod = decision !== "accept" && (acceptance.kind === "exact" || acceptance.kind === "carried") ? acceptance.method : undefined;
    const [method, who] = byStewardAcceptance
      ? ["steward-assessment", "the escalation steward (agent)"]
      : boundMethod !== undefined
        ? [boundMethod, boundMethod === "auto-accept" ? "the opt-in auto-accept" : "the closer-look assessor (agent)"]
        : ["human-assessment", "a human"];
    const binding = `${reviewHeadToken(headTrimmed)}${boundMethod !== undefined ? ` ${reviewBodyToken(reviewBodyHash(backstopReview.body))}` : method === "human-assessment" ? ` ${HUMAN_DECISION_TOKEN}` : ""}`;
    if (acceptedBefore) {
      openFindings = [];
    } else if (decision === "accept" || acceptance.kind === "exact" || acceptance.kind === "carried") {
      await app.data.table("merges", "id").insert({
        pr_key: prKey,
        outcome: "assessment-accepted",
        method,
        detail:
          acceptance.kind === "carried"
            ? `acceptance of ${acceptance.from.slice(0, 7)} by ${who} carried to this merge-only head (PR diff unchanged) ${binding}`
            : `${who} accepted the "Needs a closer look" verdict ${binding}`,
        at: now,
      });
      openFindings = [];
    } else {
      const verdict = reviewVerdictExcerpt(backstopReview.body);
      await app.data.table("merges", "id").insert({
        pr_key: prKey,
        outcome: HUMAN_ASSESSMENT_OUTCOME,
        method: "review-backstop",
        detail: `the head-current Copilot review says "Needs a closer look" — waiting on a human assessment ${reviewHeadToken(headTrimmed)}`,
        at: now,
      });
      return {
        mergeStatus: "blocked",
        status: "blocked",
        question: assessmentQuestion({
          repo,
          prNumber,
          head: headTrimmed,
          verdict,
          conflicts: acceptance.kind === "conflicts" ? acceptance : null,
        }),
      };
    }
  }
  if (openFindings.length > 0) {
    const detail = `the head-current Copilot review reports open findings (${openFindings.join(", ")})`;
    await app.data.table("merges", "id").insert({
      pr_key: prKey,
      outcome: "review-findings",
      method: "review-backstop",
      detail,
      at: now,
    });
    // Findings on a head-current review belong to the convergence path (fix → push → review), not
    // to a human (issue #939): the model hands the PR back to the convergence loop.
    return { mergeStatus: "review-findings" };
  }
  // The head the backstop verified — pinned through the land call so a push between this check
  // and the merge can never land a later, unreviewed head.
  const verifiedHead: string | undefined = headTrimmed;

  // Dead-end-base guard (#60): never land a PR into a base branch that has itself already merged
  // to the default branch — the merge would land into a dead branch and never reach `main`.
  // GitHub only auto-retargets a PR when its base is *deleted* on merge; a merged-but-undeleted
  // base (typical in a stacked epic) stays the target and reads CLEAN, so nothing else catches it.
  // Best-effort: a transport hiccup leaves `deadEnd:false`, so this never blocks a valid merge.
  const guard = await (deps.checkBase ?? checkBaseTarget)(repo, prNumber, token).catch(() => null);
  // Issue #899: fix a dead end mechanically instead of escalating. The intent (the old base) is
  // persisted in the audit BEFORE the retarget, so a redelivery after the retarget — or a replay
  // agent that returned no status — resumes the replay instead of seeing a PR that already targets
  // the default branch and landing the old base's commits. Each step is re-derived from GitHub.
  const audit = app.data.table("merges", "id");
  const blockedDeadEnd = async (detail: string, question: string): Promise<Out> => {
    await audit.insert({ pr_key: prKey, outcome: "blocked", method: "base-guard", detail, at: now });
    return { mergeStatus: "blocked", status: "blocked", mergeBlockMethod: "base-guard", question };
  };
  const auditRows = await audit.find({ pr_key: prKey }).catch(() => null);
  // Fail closed: an unreadable audit could hide a pending replay, so never land past it.
  if (auditRows === null) return { mergeStatus: "retry" };
  const jobKey = job.jobKey == null ? "" : String(job.jobKey);
  // The operator's reply to an unbound-intent escalation, after repairing the head (H1 -> H2), is an
  // acknowledgment of the repaired head: re-bind the resolution to it once, so later head changes
  // still reopen the recovery while the reply itself is not re-escalated.
  // The ONE "an operator answered this escalation" test: the exact winning completion of this
  // instance's `wait-merge-answer` (its ledger id rides the token as `completedCompletionId`), made by a
  // human (or the steward) at/after the escalation. A new job key alone proves nothing (review r4998027594).
  const answerCompletionId = Number(job.variables.completedCompletionId);
  const answerRow =
    Number.isInteger(answerCompletionId) && answerCompletionId > 0
      ? await taskCompletions(app.data).get(answerCompletionId).catch(() => null)
      : null;
  // The answered user task must be THIS recovery's escalation (review r4998222397): the merge loop parks
  // `wait-merge-answer` on the token's `question`, so a reply to a different escalation raised in between
  // (e.g. a closer-look question from a redelivery after a failed completion) never releases the hold.
  // `merge-esc-attempt` (merge-loop.bpmn) prefixes the worker's question before parking, so the reply
  // carries the prefixed text: strip that one known prefix before comparing (review r4998461622).
  const rawAnswered = typeof job.variables.question === "string" ? job.variables.question : "";
  const answeredQuestion = rawAnswered.startsWith(MERGE_ESCALATION_PREFIX) ? rawAnswered.slice(MERGE_ESCALATION_PREFIX.length) : rawAnswered;
  // Bind the verified completion to the EXACT user task the token resumed from: the engine stamps
  // `completedUserTaskKey` on the resumed token, and the ledger row records the task it completed. A
  // completion of any other task (a different escalation's, or an earlier park's) never matches, so the
  // `question` compared above is provably the one parked on the answered task.
  const answeredTaskKey = typeof job.variables.completedUserTaskKey === "string" ? job.variables.completedUserTaskKey.trim() : "";
  const answeredSince = (escalatedAt: string, oldBase: string): boolean =>
    answeredTaskKey !== "" &&
    String(answerRow?.user_task_key ?? "") === answeredTaskKey &&
    answeredQuestion === unboundIntentQuestion(oldBase, prNumber) &&
    // The reply must name the head the operator verified (review r4998809875): a push between the reply
    // and this job leaves a head the operator never saw, which must not be acknowledged.
    answerNamesHead(
      verifiedAssessmentAnswer(answerRow, {
        elementId: PR_WAIT_MERGE_ANSWER_ELEMENT,
        processInstanceKey: job.processInstanceKey != null ? String(job.processInstanceKey) : "",
        parkedAt: escalatedAt,
      }),
      verifiedHead ?? null,
    );
  const ackBase = escalationAckForJob(auditRows, jobKey, verifiedHead ?? null, answeredSince);
  if (ackBase !== null) {
    const ackRow = {
      pr_key: prKey,
      outcome: DEAD_END_RESOLVED,
      method: "base-guard",
      detail: encodeDeadEndResolved(ackBase, guard?.defaultBranch ?? "", verifiedHead ?? null, { rearm: false, jobKey, acked: true, ackCompletionId: answerCompletionId }),
      at: now,
    };
    // Keep the row's real id: readers order by numeric id, so an id-less in-memory row would sort by
    // array index and could fall before existing (higher-id) rows, reopening the acked recovery.
    const inserted = await audit.insert(ackRow);
    const maxId = auditRows.reduce<number>((m, r) => (typeof r.id === "number" && r.id > m ? r.id : m), 0);
    const id = typeof inserted === "number" ? inserted : typeof inserted === "bigint" ? Number(inserted) : maxId + 1;
    auditRows.push({ ...ackRow, id });
  }
  let pending = pendingDeadEnd(auditRows, jobKey, verifiedHead ?? null);
  // Completions are reversible (review r4998809958): an ack cached by an earlier attempt is only as good
  // as the completion behind it. Re-read it; a reverted, missing or unreadable one revokes the ack and
  // the recovery is escalated again like an unbound intent (fail closed).
  const priorAck = pending || ackBase !== null ? null : lastAckedResolution(auditRows);
  if (priorAck !== null) {
    const ackRow = priorAck.completionId === null ? null : await taskCompletions(app.data).get(priorAck.completionId).catch(() => null);
    if (!ackRow || Number(ackRow.reverted) !== 0 || Number(ackRow.auto_applied ?? 0) !== 0) {
      pending = { oldBase: priorAck.oldBase, cutoff: null, dispatches: 0, dispatchedByCurrentJob: false, bound: false };
    }
  }
  if (guard && classifyBaseGuard(guard) === "decision-required") {
    if (guard.landed === "landed-elsewhere") {
      return await blockedDeadEnd(
        `base '${guard.base}' merged into a branch other than '${guard.defaultBranch}'; not retargeted`,
        landedElsewhereQuestion(repo, prNumber, guard.base, guard.defaultBranch),
      );
    }
    // An unbound (legacy) intent on the same base is re-derived and re-bound here, never trusted.
    if (pending?.oldBase !== guard.base || !pending.bound) {
      // Pin the IMMUTABLE replay cutoff now, while the head still sits on the old base: the merge base
      // of the old base and the head (the child's fork point). The old base's live tip is NOT a safe
      // boundary — it can advance after the child branched or after it landed. Fail closed (retry,
      // never land) when the cutoff cannot be established.
      const cmp = verifiedHead
        ? await (deps.deadEnd?.compare ?? ((r: string, b: string, h: string) => compareCommits(r, b, h, token)))(repo, guard.base, verifiedHead).catch(() => null)
        : null;
      const cutoff = cmp?.mergeBase && /^[0-9a-f]{40}$/.test(cmp.mergeBase) ? cmp.mergeBase : null;
      if (cutoff === null) return { mergeStatus: "retry" };
      // Issue #1777: bind the landing evidence to the base REVISION the child forked from — a merged
      // PR from the base whose own commits contain the cutoff. Branch-name evidence alone misreads a
      // reused branch name or a parent rewritten before its squash-merge; fail closed on either.
      const bound = await bindLandingEvidence(
        { prs: guard.prs ?? [], cutoff, defaultBranch: guard.defaultBranch },
        (n) => (deps.landingCommits ?? ((r: string, x: number) => fetchPrCommitShas(r, x, token)))(repo, n),
        () => (deps.childBaseRewritten ?? ((r: string, x: number) => prBaseRewritten(r, x, token)))(repo, prNumber),
      );
      if (bound === "landed-elsewhere") {
        return await blockedDeadEnd(
          `base '${guard.base}' revision ${cutoff} merged into a branch other than '${guard.defaultBranch}'; not retargeted`,
          landedElsewhereQuestion(repo, prNumber, guard.base, guard.defaultBranch),
        );
      }
      if (bound === "unproven") {
        return await blockedDeadEnd(
          `base '${guard.base}' landing not provable for revision ${cutoff}; not retargeted`,
          unprovenLandingQuestion(repo, prNumber, guard.base, guard.defaultBranch, cutoff),
        );
      }
      await audit.insert({ pr_key: prKey, outcome: DEAD_END_INTENT, method: "base-guard", detail: encodeDeadEndIntent(guard.base, cutoff), at: now });
      pending = { oldBase: guard.base, cutoff, dispatches: 0, dispatchedByCurrentJob: false, bound: true };
    }
  }
  // A redelivery of the job that resolved-and-re-armed (its completion failed after the resolution
  // insert) sees the default base and no pending recovery: replay the recorded re-arm, never land.
  const replayedRearm = pending ? null : resolvedRearmForJob(auditRows, jobKey, verifiedHead ?? null);
  if (replayedRearm !== null) {
    return { mergeStatus: "dead-end-base", deadEndRebase: false, deadEndBase: replayedRearm, deadEndRebaseBrief: null };
  }
  const unboundHold = pending ? null : escalatedHoldForJob(auditRows, answeredSince);
  // A legacy resolution of an unbound intent (older code closed it, possibly skipping a needed replay)
  // is held like an open unbound intent: escalate once, recording an `escalated` resolution.
  const legacyResolved = pending || unboundHold !== null ? null : legacyResolvedUnbound(auditRows);
  if (legacyResolved !== null) pending = { oldBase: legacyResolved, cutoff: null, dispatches: 0, dispatchedByCurrentJob: false, bound: false };
  if (pending && !pending.bound) {
    // Issue #1777: an intent recorded before landing evidence was bound to the revision (e.g. the PR
    // was already retargeted by older code) cannot be revalidated: never resume it, escalate. The
    // intent is closed for THIS head so the operator's reply (after checking the head) can proceed.
    // The resolution is bound to THIS job (`escalated`): a redelivery after a failed completion replays
    // the escalation below instead of landing; only a later job (after the operator's reply) proceeds.
    await audit.insert({
      pr_key: prKey,
      outcome: DEAD_END_RESOLVED,
      method: "base-guard",
      detail: encodeDeadEndResolved(pending.oldBase, guard?.defaultBranch ?? "", verifiedHead ?? null, { rearm: false, jobKey, escalated: true }),
      at: now,
    });
    return await blockedDeadEnd(unboundIntentDetail(pending.oldBase), unboundIntentQuestion(pending.oldBase, prNumber));
  }
  if (unboundHold !== null) {
    return await blockedDeadEnd(unboundIntentDetail(unboundHold), unboundIntentQuestion(unboundHold, prNumber));
  }
  if (pending) {
    const open = pending;
    if (!guard?.base || !guard.defaultBranch) {
      // Fail closed: a pending replay must never land on an unresolved base read.
      return { mergeStatus: "retry" };
    }
    const base = guard.base;
    const defaultBranch = guard.defaultBranch;
    // The retarget and the replay dispatch are GitHub side effects: run them under the dependency lock,
    // after a LATE operator-hold re-check, so a hold placed during the review/base/audit reads above
    // (intent withdrawn, PR re-drafted) refuses them without touching GitHub.
    const step = await withDependencyLock(prKey, async (): Promise<Out | null> => {
      const hold = await lateHold();
      if (hold !== null) {
        await audit.insert({ pr_key: prKey, outcome: "blocked", method: "operator-hold", detail: hold, at: now });
        return {
          mergeStatus: "blocked",
          status: "blocked",
          mergeBlockMethod: "operator-hold",
          question: `Merge refused: ${hold}. The dead-end base '${open.oldBase}' was not retargeted or replayed. Release the hold and reply to retry, or cancel the run.`,
        };
      }
      // Every GitHub call here runs under the dependency lock, so each is bounded by `lockIoMs`
      // (issue #1246): a timed-out compare reads as unknown (which fails closed in advanceDeadEnd).
      const deadEndDeps: DeadEndDeps = deps.deadEnd ?? {
        retarget: (r, n, b) => updatePrBase(r, n, b, token, lockIoMs),
        compare: (r, b, h) => boundedRead((signal) => compareCommits(r, b, h, token, { signal }), lockIoMs),
        readBase: (r, n) => boundedRead(() => fetchPrBase(r, n, token), lockIoMs),
      };
      // Re-read the LIVE base inside the lock: an operator may have re-stacked the PR onto another
      // parent while this job waited for the lock / the hold check. Fail closed on an unreadable base.
      const liveBase = deadEndDeps.readBase ? await deadEndDeps.readBase(repo, prNumber).catch(() => null) : base;
      if (!liveBase) return { mergeStatus: "retry" };
      const next = await advanceDeadEnd(
        { repo, prNumber, oldBase: open.oldBase, cutoff: open.cutoff, defaultBranch, prBase: liveBase, head: verifiedHead ?? null, dispatches: open.dispatches },
        deadEndDeps,
      );
      // advanceDeadEnd awaited GitHub (retarget, ancestry): a hold placed meanwhile must still stop
      // the force-pushing replay handoff / re-arm.
      const holdAfter = await lateHold();
      if (holdAfter !== null) {
        await audit.insert({ pr_key: prKey, outcome: "blocked", method: "operator-hold", detail: holdAfter, at: now });
        return {
          mergeStatus: "blocked",
          status: "blocked",
          mergeBlockMethod: "operator-hold",
          question: `Merge refused: ${holdAfter}. Dead-end recovery of base '${open.oldBase}' was stopped before any replay. Release the hold and reply to retry, or cancel the run.`,
        };
      }
      if (next.kind === "failed") {
        return await blockedDeadEnd(`dead-end base '${open.oldBase}' could not be fixed automatically`, next.question);
      }
      if (next.kind === "replay") {
        // Charge each handoff ONCE: a redelivery of this job (its completion failed) replays the
        // recorded decision instead of inserting a second dispatch row.
        if (!open.dispatchedByCurrentJob) {
          await audit.insert({ pr_key: prKey, outcome: DEAD_END_REPLAY, method: "base-guard", detail: encodeDeadEndReplay(open.oldBase, jobKey), at: now });
        }
        return { mergeStatus: "dead-end-base", deadEndRebase: true, deadEndBase: open.oldBase, deadEndRebaseBrief: next.brief };
      }
      // Resolving a pending recovery ALWAYS re-arms, even when this pass did no retarget (`done`):
      // a run interrupted after GitHub accepted the retarget but before this insert leaves only the
      // intent, and its redelivery sees the PR already on the default branch. Landing then would skip
      // the new base's readiness checks, so re-arm conservatively; the re-armed pass finds no pending
      // recovery and lands normally.
      await audit.insert({
        pr_key: prKey,
        outcome: DEAD_END_RESOLVED,
        method: "base-guard",
        detail: encodeDeadEndResolved(open.oldBase, defaultBranch, verifiedHead ?? null, { rearm: true, jobKey }),
        at: now,
      });
      return { mergeStatus: "dead-end-base", deadEndRebase: false, deadEndBase: open.oldBase, deadEndRebaseBrief: null };
    });
    if (step !== null) return step;
  }

  // LAND-TIME DEPENDENCY RE-CHECK (issue #1134): an edge recorded after `deps-cleared` (an overlap
  // detected when a sibling enrolled, an agent-discovered prerequisite) must still hold this PR back.
  // The check and the land run under the PR's dependency lock — the same lock every edge writer
  // (`addOverlapDependency`, `unionDependencies`) takes — so no edge can be added between the check
  // and the merge decision. A pending dependency parks the PR back at `wait-deps` (bounded by its
  // escalating timer), never lands it.
  return await withDependencyLock(prKey, async (): Promise<Out> => {
    // Every GitHub call in this lock section is deadline-bounded (issue #1246). A dependency check
    // that cannot finish in time fails CLOSED: re-park at wait-deps, never land past an unknown edge.
    const depCheck = await withinDeadline((signal) => firstPendingDependency(app.data, prKey, token, { signal }), lockIoMs);
    if (!depCheck.done) {
      await app.data.table("pull_requests", "pr_key").update(prKey, { status: "waiting_deps", updated_at: now });
      app.log("warn", `merge: ${prKey} dependency check exceeded ${lockIoMs} ms — re-parking at wait-deps`, { prKey });
      return { mergeStatus: "deps-pending" };
    }
    const pendingDep = depCheck.value;
    if (pendingDep !== null) {
      await app.data.table("pull_requests", "pr_key").update(prKey, { status: "waiting_deps", updated_at: now });
      app.log("info", `merge: ${prKey} still waits on ${pendingDep} — re-parking at wait-deps`, { prKey, pendingDep });
      return { mergeStatus: "deps-pending" };
    }
    // Load the repo protocol for every worker invocation. A retry after fix-ci/rebase is a fresh
    // landing attempt, so land-method decisions must not be latched across earlier heads.
    const protocol = await boundedRead((signal) => loadProtocol(repo, token, signal), lockIoMs);
    if (protocol === null) {
      // A hung/failed protocol read must not hold the lock, nor default a Mergify repo to a native
      // merge (issue #1246): retry via the bounded merge-retry gate.
      const detail = `could not read the repo merge protocol within ${lockIoMs} ms; retrying`;
      await app.data.table("merges", "id").insert({ pr_key: prKey, outcome: "retry", method: "protocol", detail, at: now });
      return { mergeStatus: "retry", mergeCooldown: false };
    }
    // Issue #2051: `merge-ready` carries no SHA, so in an opted-in repo the post-ready CI verdict is judged again
    // on the head this job lands. A reviewed head pushed since that verdict may have draft-era runs only.
    if (keepsDraftUntilConverged(protocol)) {
      const [state, gate] = await Promise.all([
        boundedRead((signal) => withGithubCancel(signal, () => (deps.readPrState ? deps.readPrState(repo, prNumber) : fetchPrState(repo, prNumber, token, { fresh: true, withReviewThreads: true }))), lockIoMs),
        boundedRead((signal) => withGithubCancel(signal, () => withGithubRequiredChecks(protocol, repo, token)), lockIoMs),
      ]);
      if (!headCiGreen(state, verifiedHead ?? "", gate)) {
        const detail = `CI started after the PR was marked ready is not verified green on this head; re-checking before landing ${reviewHeadToken(verifiedHead ?? "")}`;
        await app.data.table("merges", "id").insert({ pr_key: prKey, outcome: "retry", method: "post-ready-ci", detail, at: now });
        return { mergeStatus: "retry", mergeCooldown: false };
      }
    }
    const method = protocol.land.method;

    let outcome: "merged" | "queued" | "blocked" | "retry";
    let cooldown = false;
    let detail: string;
    let auditMethod: string;
    // Issue #901: only a refusal GitHub returned to an issued merge call can be a CI refusal. Operator
    // holds, the manual-UI protocol, Mergify enqueue failures and audit/head races are NOT — those
    // keep escalating even when an unrelated (optional) check is red.
    let checksRefusal = false;
    // Issue #898: the cause of a `blocked` outcome, assigned at the branch that actually blocks — an
    // operator hold, the manual-UI protocol, a Mergify enqueue failure, or a refusal GitHub returned to
    // an issued merge call — so engine variables and the steward never mislabel a policy decision.
    let blockMethod = "mergify-enqueue";

    if (method === "mergify-queue") {
      // Land via the repo's on-demand queue: post the enqueue comment; the poller's queued→landed
      // watch (service.ts block 3) then advances the process when the queue merges it.
      const comment = protocol?.land.comment ?? "@mergifyio queue";
      // A comment can't pin a SHA, so re-read the head right before enqueueing: if it moved past the
      // verified head, re-enter via the bounded retry (which re-runs the backstop on the new head).
      // Fail CLOSED (#927): an unreadable re-read retries rather than enqueueing an unverified head.
      const headNow = await boundedRead((signal) => readHeadSha(repo, prNumber, undefined, { signal, throwOnError: true }), lockIoMs);
      if (priorUnreadable) {
        outcome = "retry";
        detail = `could not read the merge audit history for this PR; retrying without posting an enqueue`;
      } else if (headNow === null || headNow.trim() !== verifiedHead) {
        outcome = "retry";
        detail =
          headNow === null
            ? `head could not be re-read after the review backstop; re-verifying before enqueue`
            : `head moved from ${verifiedHead} to ${headNow} after the review backstop; re-verifying before enqueue`;
      } else {
        // Idempotent per head SHA (issue #1165): an enqueue already posted AND confirmed for THIS head
        // is not re-posted (a duplicate command would re-trigger Mergify for nothing).
        const priorEnqueue = [...prior]
          .filter(
            (r) =>
              // `enqueue-posted` is written BEFORE confirmation (so an attempt whose reply arrived only
              // after the confirm bound is still reconciled) and is the ONLY row carrying the posted
              // command's comment id + exact post time — the reply anchor. A later `queued` row would
              // drop the id and fall back to text anchoring a later duplicate command could hijack.
              String(r.outcome ?? "") === "enqueue-posted" &&
              String(r.method ?? "") === "queue-comment" &&
              // Only a row that actually POSTED the command anchors the reply window: an
              // `already enqueued` replay row carries a later `at` that would exclude the original
              // acknowledgement and trigger a duplicate post on the next invocation.
              !String(r.detail ?? "").startsWith("already enqueued") &&
              parseReviewHead(typeof r.detail === "string" ? r.detail : null) === verifiedHead,
          )
          .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))[0];
        const clock = deps.enqueueConfirm?.now ?? Date.now;
        // ONE absolute deadline for the whole post phase (lookups, attempts, backoffs, probes), leaving
        // room for the confirmation wait inside the 600 s job timeout — never a fresh budget per probe.
        const postPhaseDeadline = clock() + ENQUEUE_POST_PHASE_BUDGET_MS;
        // The newest deferral for this head that carries GitHub's retry deadline (persisted across invocations).
        const pendingRetryAt = [...prior]
          .filter(
            (r) =>
              // Issue #1241: an UNCERTAIN deferral keeps its `enqueue-posted` anchor row, which then
              // carries GitHub's retry deadline too — it must gate a repost exactly like an abandoned one.
              (String(r.outcome ?? "") === "enqueue-abandoned" || String(r.outcome ?? "") === "enqueue-posted") &&
              String(r.method ?? "") === "queue-comment" &&
              parseReviewHead(typeof r.detail === "string" ? r.detail : null) === verifiedHead,
          )
          .sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0))
          .map((r) => parseRetryAt(typeof r.detail === "string" ? r.detail : null))[0] ?? null;
        const confirmBoundMs = deps.enqueueConfirm?.timeoutMs ?? MERGIFY_ENQUEUE_CONFIRM_TIMEOUT_MS;
        const priorAt = Date.parse(String(priorEnqueue?.at ?? ""));
        // The preliminary reply lookup is paginated and can be slow: bound it by what is left of the
        // prior command's confirm window (or one full bound once that has elapsed), so a redelivery
        // can never stretch past the confirmation bound or the job lease. A timed-out lookup is
        // treated as unreadable → retry without re-posting (fail closed).
        const windowLeft = Number.isFinite(priorAt) ? priorAt + confirmBoundMs - clock() : 0;
        // Read the comments before EVERY prospective enqueue (review #1220): a maintainer may already
        // have queued the PR with no local audit row, and Mergify's status comment then says so.
        const priorComments = await boundedRead(
          (signal) => readComments(repo, prNumber, signal),
          // Never longer than the lock I/O budget (issue #1430): this read runs INSIDE the dependency
          // lock, so its bound must not exceed the deadline every other in-lock read honours.
          Math.min(lockIoMs, priorEnqueue !== undefined && windowLeft > 0 ? windowLeft : confirmBoundMs),
        );
        const priorAnchorId = parseCommentId(
          typeof priorEnqueue?.detail === "string" ? priorEnqueue.detail : null,
        );
        const priorVerdict =
          priorEnqueue !== undefined && priorComments !== null
            ? classifyMergifyEnqueue(priorComments, String(priorEnqueue.at ?? ""), comment, priorAnchorId).kind
            : null;
        const alreadyQueued = priorVerdict === "confirmed";
        // Crash redelivery: a same-head command was posted (or write-ahead recorded) recently and
        // Mergify has not answered YET. Re-posting would duplicate the command while its ack is in
        // flight — resume awaiting the PRIOR command's reply instead. Only past the confirm bound is a
        // still-unanswered command treated as lost and re-posted.
        // Review #1793: a prior attempt GitHub DEFERRED with a future retry deadline is not awaiting an
        // ack — waiting out its confirm window would time out into a false `blocked`. Skip the wait so
        // the queue-state reconcile (a positive Mergify report still parks on `queued`) and then the
        // retry-deadline gate decide.
        const priorDeferred = pendingRetryAt !== null && pendingRetryAt > clock();
        const priorAckPending =
          !priorDeferred && priorVerdict === "pending" && Number.isFinite(priorAt) && clock() - priorAt < confirmBoundMs;
        // The comment lookup can be slow (paginated): re-read the head AFTER it, so a push that
        // landed during the lookup can never get a queue command for an unreviewed head (fail closed).
        const headAfterLookup = await boundedRead((signal) => readHeadSha(repo, prNumber, undefined, { signal, throwOnError: true }), lockIoMs);
        // Mergify's CURRENT queue status (its status comment is edited in place, issue #1216), checked
        // before RE-posting a same-head command whose acknowledgement we missed (e.g. a human retry
        // after an `unconfirmed` escalation): a PR already in the queue must not get a second command.
        // With no prior same-head row there is no enqueue time to scope to: only a CURRENT `queued`
        // status counts then (a `merged` report on an open PR is a stale leftover).
        // Only reports already visible at lookup time count (a snapshot can't hold a later reply).
        const lookupAt = clock();
        const unscoped =
          priorEnqueue === undefined && priorComments !== null
            ? mergifyQueueState(
                priorComments.filter((c) => Math.max(Date.parse(c.createdAt), Date.parse(c.updatedAt ?? "") || 0) <= lookupAt),
              )
            : null;
        // Review #1793: a `merged` report is evidence only when a FRESH, cancellable GitHub read
        // confirms the PR merged — the ONE verification every queue-state reconcile goes through, so
        // a stale merged report (1 s timestamp skew) or a cached OPEN snapshot can never decide it.
        const verifyMergedReport = async (state: MergifyQueueState): Promise<MergifyQueueState> => {
          if (state.kind !== "merged") return state;
          const budget = invocationDeadline - clock();
          if (budget <= 0) return { kind: "unknown" };
          const live = classifyPrLiveness(
            await boundedRead(
              (signal) =>
                withGithubCancel(signal, () =>
                  deps.readPrState ? deps.readPrState(repo, prNumber) : fetchPrState(repo, prNumber, token, { fresh: true }),
                ),
              phaseCappedTimeoutMs(lockIoMs, budget),
            ).catch(() => null),
          );
          return live === "merged" ? state : { kind: "unknown" };
        };
        const queueStateNow: MergifyQueueState =
          priorEnqueue !== undefined && priorComments !== null && !alreadyQueued && !priorAckPending
            ? await verifyMergedReport(mergifyQueueState(priorComments, String(priorEnqueue?.at ?? "")))
            : unscoped !== null && unscoped.kind === "queued"
            ? unscoped
            : { kind: "unknown" };
        // Issue #1241: Mergify's current queue state for an escalation, scoped to `since` (bounded read;
        // an unreadable lookup is `unknown`, never "not queued").
        // `since` undefined = no enqueue of ours to scope to: read the newest report unscoped; a
        // `merged` report counts only when the fresh GitHub read confirms the merge (review #1793).
        const currentQueueState = async (since: string | undefined): Promise<MergifyQueueState> => {
          // Capped against the shared invocation deadline (review #1793): after the retries and the
          // confirmation wait this read (plus the merged verification) must still leave time to persist.
          const budget = invocationDeadline - clock();
          if (budget <= 0) return { kind: "unknown" };
          const cs = await boundedRead((signal) => readComments(repo, prNumber, signal), phaseCappedTimeoutMs(lockIoMs, budget)).catch(() => null);
          if (cs === null) return { kind: "unknown" };
          return verifyMergedReport(mergifyQueueState(cs, since));
        };
        if (priorComments === null) {
          // The comment lookup is unreadable: never post blind — a prior same-head command may be
          // awaiting its reply, or a maintainer may already have queued the PR (review #1220).
          outcome = "retry";
          detail =
            priorEnqueue !== undefined
              ? `could not read Mergify's reply to the prior enqueue for this head; retrying without re-posting`
              : `could not read the PR comments to check Mergify's queue status; retrying without posting`;
        } else if (headAfterLookup === null || headAfterLookup.trim() !== verifiedHead) {
          outcome = "retry";
          detail =
            headAfterLookup === null
              ? `head could not be re-read after the enqueue lookup; re-verifying before enqueue`
              : `head moved from ${verifiedHead} to ${headAfterLookup} during the enqueue lookup; re-verifying before enqueue`;
        } else if (alreadyQueued) {
          outcome = "queued";
          detail = `already enqueued for this head (Mergify confirmed) ${reviewHeadToken(verifiedHead ?? "")}`;
        } else if (priorAckPending) {
          const v = await awaitMergifyEnqueue({
            readComments: (signal) => readComments(repo, prNumber, signal),
            postedAt: String(priorEnqueue?.at ?? ""),
            command: comment,
            commandId: priorAnchorId,
            ...deps.enqueueConfirm,
            // Replay waits only for what is LEFT of the original command's confirm bound, never a
            // fresh full window: the deadline is anchored to the prior post, so a redelivery cannot
            // stretch the confirmation (or the job lease) past the advertised bound.
            timeoutMs: Math.max(0, priorAt + confirmBoundMs - clock()),
          });
          if (v.kind === "confirmed") {
            outcome = "queued";
            detail = `already enqueued for this head (Mergify confirmed: ${v.detail}) ${reviewHeadToken(verifiedHead ?? "")}`;
          } else if (v.kind === "rejected") {
            outcome = "blocked";
            detail = `Mergify rejected the enqueue command "${comment}": ${v.detail}`;
          } else {
            // Issue #1241 (replay path): mirror the fresh-post path — re-read Mergify's status before
            // escalating, so a PR Mergify queued during the wait is not falsely escalated.
            const state = await currentQueueState(String(priorEnqueue?.at ?? ""));
            if (state.kind === "queued" || state.kind === "merged") {
              outcome = "queued";
              detail = `already enqueued for this head (${state.detail}) ${reviewHeadToken(verifiedHead ?? "")}`;
            } else {
              outcome = "blocked";
              detail = `posted "${comment}" but ${v.detail}, so the PR is not confirmed to be in the merge queue; ${describeQueueState(state)}`;
            }
          }
        } else if (queueStateNow.kind === "queued" || queueStateNow.kind === "merged") {
          // Never post a second `@mergifyio queue` while the PR is already in the queue (issue
          // #1216): Mergify answers it "ignored because it is already running", which is noise at
          // best. Its current status comment is authoritative — park on the landing wait.
          outcome = "queued";
          detail = `already in the Mergify queue (${queueStateNow.detail}) ${reviewHeadToken(verifiedHead ?? "")}`;
        } else if (pendingRetryAt !== null && pendingRetryAt > clock()) {
          // GitHub advertised a retry deadline on an earlier invocation: never post before it.
          outcome = "retry";
          cooldown = true;
          detail = `GitHub asked to retry the enqueue comment after ${new Date(pendingRetryAt).toISOString()}; deferring`;
        } else {
          const postedAt = new Date().toISOString();
          const enqueueRow = (idPart: string) => ({
            pr_key: prKey,
            outcome: "enqueue-posted",
            method: "queue-comment",
            detail: `posted "${comment}"${idPart} ${reviewHeadToken(verifiedHead ?? "")}`,
            at: postedAt,
          });
          // Persist the attempt BEFORE posting (write-ahead): if the post succeeds but a later write
          // fails or the worker dies, a retry still finds this row and reconciles Mergify's reply
          // (text-anchored from `postedAt`) instead of posting a duplicate queue command.
          const enqueueRowId = await app.data.table("merges", "id").insert(enqueueRow(""));
          // Remote hold reads FIRST (PR #1314 review), so the head re-read below is the last remote read
          // before the post: a push landing during the draft reads is still caught by the head check.
          const remoteHoldBeforePost = await remoteHold();
          // The reservation write can be slow: re-read the head AFTER it and immediately before the
          // post, so a push that landed meanwhile never gets a queue command for an unreviewed head.
          // Moved or unreadable → invalidate the reservation (it must not anchor a later lookup) and retry.
          const headBeforePost = await boundedRead(
            (signal) => readHeadSha(repo, prNumber, undefined, { signal, throwOnError: true }),
            Math.min(confirmBoundMs, postPhaseDeadline - clock()),
          ).catch(() => null);
          const holdBeforePost =
            remoteHoldBeforePost ?? (headBeforePost === null || headBeforePost.trim() !== verifiedHead ? null : await intentHold());
          if (holdBeforePost !== null) {
            await app.data
              .table("merges", "id")
              .update(Number(enqueueRowId), { outcome: "enqueue-abandoned", detail: `not posted: ${holdBeforePost}` })
              .catch(() => undefined);
            outcome = "blocked";
            blockMethod = "operator-hold";
            detail = holdDetail(holdBeforePost);
          } else if (headBeforePost === null || headBeforePost.trim() !== verifiedHead) {
            await app.data
              .table("merges", "id")
              .update(Number(enqueueRowId), {
                outcome: "enqueue-abandoned",
                detail: `not posted: head ${headBeforePost === null ? "unreadable" : `moved to ${headBeforePost}`} after reserving "${comment}" ${reviewHeadToken(verifiedHead ?? "")}`,
              })
              .catch(() => undefined);
            outcome = "retry";
            detail =
              headBeforePost === null
                ? `head could not be re-read before posting the enqueue command; re-verifying before enqueue`
                : `head moved from ${verifiedHead} to ${headBeforePost} before posting the enqueue command; re-verifying before enqueue`;
          } else {
            // Issue #1239: retry transient post failures (bounded, backoff honouring retry-after), never
            // re-posting one that actually landed, and keep the failure reason for the audit/escalation.
            const postOutcome = await postEnqueueCommentWithRetry({
              post: () => enqueueViaComment(repo, prNumber, token, comment, phaseCappedTimeoutMs(lockIoMs, postPhaseDeadline - clock())),
              // Bounded like the preliminary lookup: an overrunning scan is an UNREADABLE lookup (null →
              // "unknown" → deferred, write-ahead anchor kept), never one that outlives the job timeout.
              findPosted: async () =>
                findPostedCommand(
                  await boundedRead(
                    (signal) => readComments(repo, prNumber, signal),
                    // Capped by the lock I/O budget too (PR #1515 review): a stalled scan must not hold
                    // the dependency lock for the whole confirmation window.
                    Math.min(lockIoMs, confirmBoundMs, postPhaseDeadline - clock()),
                  ),
                  comment,
                  postedAt,
                ),
              remainingMs: () => postPhaseDeadline - clock(),
              // A retry can come minutes later: re-check the head before each one so a push during the
              // backoff never gets a queue command for an unreviewed head.
              beforeRetry: async () => {
                const hold = await remoteHold(postPhaseDeadline, clock);
                if (hold !== null) return hold;
                const h = await boundedRead((signal) => readHeadSha(repo, prNumber, undefined, { signal, throwOnError: true }), phaseCappedTimeoutMs(lockIoMs, postPhaseDeadline - clock()));
                if (h === null) return "head could not be re-read before retrying the enqueue command";
                if (h.trim() !== verifiedHead) return `head moved from ${verifiedHead} to ${h.trim()} before retrying the enqueue command`;
                return await intentHold();
              },
              ...deps.enqueueRetry,
            });
            const posted = postOutcome.ok ? { id: postOutcome.id, at: postOutcome.postedAt } : null;
            const ok = posted !== null;
            if (!postOutcome.ok) {
              console.warn(
                `[pr.merge] enqueue comment post failed for ${prKey} (process ${String(job.processInstanceKey ?? "?")}, attempts=${postOutcome.attempts}): ${postOutcome.reason}`,
              );
            }
            if (posted !== null && posted.id !== null) {
              // Upgrade the write-ahead row's anchor with the posted comment's own id; a failure here is
              // non-fatal — the row still anchors the reply by text from `postedAt`.
              await app.data
                .table("merges", "id")
                .update(Number(enqueueRowId), { detail: enqueueRow(` comment-id=${posted.id}`).detail, at: posted.at })
                .catch(() => undefined);
            }
            if (!postOutcome.ok && "deferred" in postOutcome) {
              // Not a known failure: defer to a later pass. An UNCERTAIN post keeps its write-ahead row
              // (`enqueue-posted`) as the anchor so reconciliation finds it instead of a blind repost.
              if (postOutcome.uncertain) {
                // Issue #1241: keep the anchor row (`enqueue-posted`) but persist GitHub's advertised
                // retry deadline on it, so a later pass never reposts before the rate-limit reset.
                if (postOutcome.retryAt !== null) {
                  await app.data
                    .table("merges", "id")
                    .update(Number(enqueueRowId), { detail: `${enqueueRow("").detail}${retryAtToken(postOutcome.retryAt)}` })
                    .catch(() => undefined);
                }
              } else {
                await app.data
                  .table("merges", "id")
                  .update(Number(enqueueRowId), {
                    outcome: "enqueue-abandoned",
                    detail: `not retried yet: ${postOutcome.reason}${retryAtToken(postOutcome.retryAt)} ${reviewHeadToken(verifiedHead ?? "")}`,
                  })
                  .catch(() => undefined);
              }
              outcome = "retry";
              // This pass made a real post attempt (every helper deferral follows >= 1 attempt), so it is
              // charged to the merge-retry budget even when GitHub advertised a retry deadline: a
              // repeatedly rate-limited post must still escalate. Only the no-attempt pendingRetryAt
              // gate above is a free cooldown.
              cooldown = false;
              detail = `${postOutcome.reason}; re-verifying before enqueue`;
            } else if (!postOutcome.ok && postOutcome.aborted === true) {
              await app.data
                .table("merges", "id")
                .update(Number(enqueueRowId), {
                  outcome: "enqueue-abandoned",
                  detail: `not retried: ${postOutcome.reason} ${reviewHeadToken(verifiedHead ?? "")}`,
                })
                .catch(() => undefined);
              // remoteHold's draft retry is bounded by postPhaseDeadline (its timer is armed after, and
              // never longer than, the enclosing one), so a stalled draft read surfaces as its own
              // READ_FAILURE veto rather than as the enclosing phase's timeout.
              const abortReason = postOutcome.reason;
              if (abortReason.startsWith(READ_FAILURE_PREFIX)) {
                // An exhausted draft re-read (issue #1743) is a GitHub read failure the bounded retry
                // already gave up on: escalate it with its cause instead of looping as retryable.
                outcome = "blocked";
                detail = holdDetail(abortReason);
              } else {
                outcome = "retry";
                detail = `${postOutcome.reason}; re-verifying before enqueue`;
              }
            } else if (!ok) {
              const failReason = postOutcome.ok ? "unknown" : postOutcome.reason;
              // Correct the write-ahead row: the command was never posted, so it must neither audit as
              // `posted` nor anchor a later prior-enqueue lookup (which only reads `enqueue-posted`).
              await app.data
                .table("merges", "id")
                .update(Number(enqueueRowId), {
                  outcome: "enqueue-failed",
                  detail: `post failed: "${comment}" — ${failReason} ${reviewHeadToken(verifiedHead ?? "")}`,
                })
                .catch(() => undefined);
              // Issue #1241: the escalation must reflect the REAL queue state — a maintainer (or a
              // landed-but-unacknowledged earlier command) may have queued the PR meanwhile.
              // Review #1793: the failed POST is not an enqueue, so it must not be the cutoff — a report
              // that predates it (a maintainer queueing during the head lookup, an earlier dequeue) is
              // the real state. Scope to the last ACTUAL same-head enqueue, else read unscoped.
              const state = await currentQueueState(priorEnqueue !== undefined ? String(priorEnqueue.at ?? "") : undefined);
              if (state.kind === "queued" || state.kind === "merged") {
                outcome = "queued";
                detail = `already in the Mergify queue (${state.detail}) although posting "${comment}" failed: ${failReason} ${reviewHeadToken(verifiedHead ?? "")}`;
              } else {
                outcome = "blocked";
                detail = `failed to post enqueue comment "${comment}": ${failReason}; ${describeQueueState(state)}`;
              }
            } else {
              // Never ASSUME the enqueue took (issue #1165): confirm it from Mergify's reply, and escalate
              // with the specific reason now rather than after the 1 h landing timeout.
              const v = await awaitMergifyEnqueue({
                readComments: (signal) => readComments(repo, prNumber, signal),
                // Anchor on when THIS command landed, not the reservation: a status comment edited
                // during the backoff must not confirm/reject a command Mergify has not answered yet.
                postedAt: posted.at,
                command: comment,
                commandId: posted.id,
                ...deps.enqueueConfirm,
              });
              if (v.kind === "confirmed") {
                outcome = "queued";
                detail = `enqueued via "${comment}" (Mergify confirmed: ${v.detail}) ${reviewHeadToken(verifiedHead ?? "")}`;
              } else if (v.kind === "rejected") {
                outcome = "blocked";
                detail = `Mergify rejected the enqueue command "${comment}": ${v.detail}`;
              } else {
                // Issue #1241: no acknowledgement in the window — re-read Mergify's status before
                // escalating, so the question names the actual queue state.
                const state = await currentQueueState(posted.at);
                if (state.kind === "queued" || state.kind === "merged") {
                  outcome = "queued";
                  detail = `enqueued via "${comment}" (${state.detail}) ${reviewHeadToken(verifiedHead ?? "")}`;
                } else {
                  outcome = "blocked";
                  detail = `posted "${comment}" but ${v.detail}, so the PR is not confirmed to be in the merge queue; ${describeQueueState(state)}`;
                }
              }
            }
          }
        }
      }
      auditMethod = "queue-comment";
    } else if (classifyMergeLanding(protocol ?? DEFAULT_MERGE_PROTOCOL) === "decision-required") {
      // The repo requires a human to click Merge (`land.method=ui`); the app can't. This is the
      // only decision-required land method — escalate rather than pretend.
      outcome = "blocked";
      blockMethod = "manual-ui";
      detail = "repo merge protocol requires a manual UI merge (land.method=ui)";
      auditMethod = "ui";
    } else {
      const admin = method === "admin" || MERGE_ADMIN;
      const holdBeforeMerge = await lateHold();
      // Write-ahead reservation BEFORE the external call (PR #1314 review): `mergePr` can arm GitHub
      // auto-merge / enqueue natively, so a crash or failed audit insert after it must still leave an
      // OUTSTANDING ledger entry the held-PR withdrawal pass can see and cancel. Cleared below unless
      // the attempt ended queued (the entry stays outstanding).
      const reservationId =
        holdBeforeMerge !== null
          ? null
          : await app.data.table("merges", "id").insert({
              pr_key: prKey,
              outcome: "enqueue-posted",
              method: "queue",
              detail: `${NATIVE_RESERVATION_PREFIX} ${reviewHeadToken(verifiedHead ?? "")}`,
              at: now,
            });
      // Re-check the hold AFTER the awaited reservation write, immediately before the external call
      // (PR #1314 review): an operator withdrawal landing while the insert was pending must still win.
      // The reservation is ALWAYS released in `finally` (a refusal, a throw, any non-queued answer)
      // unless the attempt ended queued, uncertain or threw mid-call; a crashed holder is bounded by the lease
      // (NATIVE_RESERVATION_TTL_MS in app/mergeAudit.ts), which never reclaims it while GitHub reports an armed merge.
      let res: Awaited<ReturnType<typeof mergePr>> | { outcome: "blocked"; detail: string; uncertain: boolean; nonCiRefusal?: boolean } | undefined;
      // Whether the external call was issued: a THROW from `mergePr` (a reset/timeout after GitHub
      // accepted the request) is as uncertain as an `uncertain` answer, so it must keep the entry.
      let attempted = false;
      try {
        const holdAfterReserve = holdBeforeMerge ?? (await intentHold());
        if (holdAfterReserve !== null) {
          res = { outcome: "blocked" as const, detail: holdDetail(holdAfterReserve), uncertain: false };
        } else {
          attempted = true;
          // Cancellable deadline (issue #1246) — the transport is killed/aborted at `lockIoMs`; the race
          // is a backstop for a non-cancellable stall. Either way the answer is UNCERTAIN, so the
          // write-ahead reservation is kept outstanding and overlap barriers hold until reconciled.
          const bounded = await withinDeadline(
            () => mergePr(repo, prNumber, token, { method: MERGE_METHOD, admin, expectedHeadSha: verifiedHead, timeoutMs: lockIoMs }),
            lockIoMs + 5_000,
          );
          res = bounded.done
            ? bounded.value
            : { outcome: "blocked" as const, detail: `merge request did not complete within ${lockIoMs} ms (outcome uncertain)`, uncertain: true };
        }
      } finally {
        if (reservationId !== null) {
          const keep = !res ? attempted : res.outcome === "queued" || res.uncertain === true;
          // A KEPT reservation is rewritten to the non-expiring marker so the lease only reclaims a
          // crashed holder's untouched row — never a possibly-armed attempt (PR #1314 review).
          // A released one is closed explicitly: for `merged` we must NOT rely on recordMergedOnce's
          // fresh row to clear it (a no-op when a `merged` row already exists).
          const why = res ? `${res.outcome}: ${res.detail}` : "attempt threw";
          await app.data
            .table("merges", "id")
            .update(
              Number(reservationId),
              keep
                ? { detail: `${NATIVE_RESERVATION_KEPT_PREFIX} ${why}` }
                : { outcome: "enqueue-abandoned", detail: `${NATIVE_RESERVATION_PREFIX} released: ${why}` },
            );
        }
      }
      // No usable transport → treat as a block so a human is asked to configure/merge, rather than
      // silently completing the process without landing the PR.
      outcome = res?.outcome ?? "blocked";
      // An `uncertain` block (5xx / unrecognised gh failure) may already have armed the merge, and its
      // reservation is kept: never route it to a branch-modifying fix-ci (PR #1396 review).
      // A refusal with a KNOWN non-CI cause (merge conflict, draft) is never a checks refusal either:
      // fix-ci cannot clear a conflict, even while an optional check is red (PR #1396 review).
      // A timeout / 5xx (`uncertain`) is NOT a refusal: GitHub may already have armed the merge, so name
      // it `uncertain-outcome` rather than a false `github-refusal` cause (PR #1737 review).
      blockMethod = !res ? "no-transport" : !attempted ? "operator-hold" : res.uncertain === true ? "uncertain-outcome" : "github-refusal";
      checksRefusal = attempted && res?.outcome === "blocked" && res.uncertain !== true && res.nonCiRefusal !== true;
      detail = res?.detail ?? "no GitHub transport available (configure gh or GITHUB_TOKEN)";
      auditMethod = outcome === "queued" ? "queue" : MERGE_METHOD;
    }

    const auditRow = { pr_key: prKey, method: auditMethod, detail, at: now };
    if (outcome === "merged") await recordMergedOnce(app.data, auditRow);
    else await app.data.table("merges", "id").insert({ ...auditRow, outcome });

    // Exhaustive dispatch on the land outcome. Modelled as a tagged value so
    // `matchTags` forces a handler for every case — adding a new outcome to the
    // `"merged" | "queued" | "blocked" | "retry"` union becomes a compile error here rather
    // than silently falling through to the "blocked" branch.
    const docHint = protocol?.doc ? ` See the repo's merge protocol (${protocol.doc}).` : "";
    // Issue #2064: a cancelled check that is not required must not turn the refusal into a CI-fix round.
    // The two reads share one budget; without proof every cancelled check still counts as failing.
    const readLandTimeChecks = async (): Promise<PrState | null> => {
      const [st, completed] = await Promise.all([
        boundedRead((signal) => withGithubCancel(signal, () => readPrState(repo, prNumber)), holdBudgetMs),
        boundedRead((signal) => withGithubCancel(signal, () => withGithubRequiredChecks(protocol, repo, token)), holdBudgetMs),
      ]);
      return st === null ? null : withoutNonRequiredCancelled(st, completed);
    };
    return await matchTags(tag(outcome, { detail }), {
      queued: async () => {
        await app.data.table("pull_requests", "pr_key").update(prKey, {
          status: "queued",
          updated_at: now,
        });
        return { mergeStatus: "queued" };
      },
      merged: async () => ({ mergeStatus: "merged" }),
      // retry → a transient base/head-moved race (GitHub told us to re-attempt). Re-enter the merge
      // loop on the settled base via the model's bounded retry gate — NO human escalation, NO
      // remediation agent. The gate caps the attempts so a continuously-moving base still escalates.
      retry: async () => ({ mergeStatus: "retry", mergeCooldown: cooldown }),
      // blocked → hand the escalation machinery a concrete question.
      blocked: async (o) => {
        const landChecks = checksRefusal ? await readLandTimeChecks() : null;
        // PR #2056 review: a check re-run queued between the ready verdict and the refusal is CI still
        // running, not a human decision — re-enter the bounded retry gate instead of escalating.
        if (landTimeAwaitingRerun(landChecks, verifiedHead)) return { mergeStatus: "retry", mergeCooldown: cooldown };
        return {
        mergeStatus: "blocked",
        status: "blocked",
        // PR #1744 review: ONE derivation for every path — an exhausted draft read (native, enqueue
        // pre-post or enqueue retry) is a read failure, never an operator hold or a Mergify block.
        mergeBlockMethod: o.detail.startsWith(READ_FAILURE_PREFIX) ? "read-failure" : blockMethod,
        ...landTimeFailingChecks(landChecks, verifiedHead),
        question:
          `Automated merge was blocked: ${o.detail}. ` +
          `Resolve it on GitHub (rebase / fix a required check / grant merge rights), then reply to retry.${docHint}`,
        };
      },
    });
  });
  };
  return handler;
}

/** The production carry deps: `post` stays best effort (#1052 assessment carry); `postStrict` rejects. */
export const productionCarry: NonNullable<Parameters<typeof makeHandler>[0]["carry"]> = {
  reader: (repo, prNumber) => githubAssessmentCarryReader(repo, prNumber, process.env.GITHUB_TOKEN ?? ""),
  post: (repo, prNumber, marker) => postAssessmentCarried(repo, prNumber, marker, process.env.GITHUB_TOKEN ?? ""),
  postStrict: (repo, prNumber, marker) => postAssessmentCarriedStrict(repo, prNumber, marker, process.env.GITHUB_TOKEN ?? ""),
  listComments: async (repo, prNumber) =>
    (await listIssueComments(repo, prNumber, process.env.GITHUB_TOKEN ?? ""))?.map((c) => c.body) ?? null,
};

const handler = makeHandler({
  readReview: defaultReadReview,
  readHeadSha: defaultReadHead,
  carry: productionCarry,
});
export default retryingGithubWorker(handler);

/** Race `run` against a real-time deadline, propagating its errors: `{done:false}` when it overran
 * (the caller fails closed / treats the outcome as uncertain), never a hang (issue #1246). */
async function withinDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The signal is aborted the moment the deadline fires (issue #1246 review), so a cancellation-aware
  // `run` skips any mutation it had not yet made once the caller has stopped awaiting (lock released).
  const ctl = new AbortController();
  const expired = new Promise<{ done: false }>((r) => {
    timer = setTimeout(() => {
      ctl.abort();
      r({ done: false });
    }, Math.max(0, budgetMs));
  });
  return await Promise.race([run(ctl.signal).then((value) => ({ done: true as const, value })), expired]).finally(() => clearTimeout(timer));
}

/** Marks a late-hold reason that is an unreadable input, not a human hold (issue #1743). */
export const READ_FAILURE_PREFIX = "read failure:";

/** The audit/escalation detail for a late-hold reason: a read failure is NOT labelled an operator hold. */
export function holdDetail(reason: string): string {
  return reason.startsWith(READ_FAILURE_PREFIX) ? reason : `operator hold: ${reason}`;
}

/**
 * Issue #1743: re-read the live draft flag, retrying a failed/timed-out read with capped exponential
 * backoff inside `totalBudgetMs` (default 2× the per-read budget). Resolves the first definite value,
 * or `null` with the last error once the attempts or the budget are exhausted (fail closed).
 */
export async function readDraftStateWithRetry(
  read: (signal: AbortSignal) => Promise<boolean | null>,
  perReadBudgetMs: number,
  opts: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; totalBudgetMs?: number; deadlineAt?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<{ value: boolean | null; attempts: number; error: string }> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const base = opts.baseDelayMs ?? 1_000;
  const cap = opts.maxDelayMs ?? 4_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  // PR #1744 review: an ENCLOSING deadline (e.g. the enqueue post phase) bounds the whole loop too, so
  // no draft read is started — or left running — after the enclosing operation has given up.
  const ownDeadline = now() + (opts.totalBudgetMs ?? perReadBudgetMs * 2);
  const deadline = opts.deadlineAt === undefined ? ownDeadline : Math.min(ownDeadline, opts.deadlineAt);
  let error = "unknown error";
  let attempts = 0;
  while (attempts < maxAttempts) {
    const budget = Math.min(perReadBudgetMs, deadline - now());
    // Without an enclosing deadline the first read always runs (its own budget may be 0 in tests).
    if (budget <= 0 && (attempts > 0 || opts.deadlineAt !== undefined)) {
      if (attempts === 0) error = "the enclosing time budget was exhausted before the read";
      break;
    }
    attempts++;
    const r = await boundedReadDetailed(read, Math.max(0, budget));
    if (r.ok && r.value !== null) return { value: r.value, attempts, error: "" };
    error = r.ok ? "the read returned no value" : r.error;
    if (attempts < maxAttempts) {
      const delay = Math.min(cap, base * 2 ** (attempts - 1));
      if (now() + delay >= deadline) break;
      await sleep(delay);
    }
  }
  return { value: null, attempts, error };
}

/** Like {@link boundedRead}, but reports WHY a read produced no value (error or timeout). */
async function boundedReadDetailed<T>(read: (signal: AbortSignal) => Promise<T>, budgetMs: number): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ctl = new AbortController();
  const expired = new Promise<{ ok: false; error: string }>((r) => {
    timer = setTimeout(() => {
      ctl.abort();
      r({ ok: false, error: `timed out after ${budgetMs} ms` });
    }, Math.max(0, budgetMs));
  });
  const run = read(ctl.signal).then(
    (value): { ok: true; value: T } => ({ ok: true, value }),
    (e: unknown): { ok: false; error: string } => ({ ok: false, error: e instanceof Error ? e.message : String(e) }),
  );
  return await Promise.race([run, expired]).finally(() => clearTimeout(timer));
}

/** Race a read against a real-time budget; a read that errors or overruns resolves to `null`. */
async function boundedRead<T>(read: (signal: AbortSignal) => Promise<T>, budgetMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Like withinDeadline: abort the read on expiry (issue #1246 closer look), so a fail-closed retry
  // never leaves a hung request or gh child running behind it.
  const ctl = new AbortController();
  const expired = new Promise<null>((r) => {
    timer = setTimeout(() => {
      ctl.abort();
      r(null);
    }, Math.max(0, budgetMs));
  });
  return await Promise.race([read(ctl.signal).catch(() => null), expired]).finally(() => clearTimeout(timer));
}

/** Issue #901: a land-time `blocked` on a head with failing checks (re-read AFTER the refusal, and
 * only trusted when it observed the attempted head) is a CI problem, not a human decision — surface it so the model's
 * `gw-merge` routes to fix-ci within its budget. Unreadable / token-mode (`failingChecks < 0`) or
 * green state keeps the escalation. */
export function landTimeFailingChecks(
  st: Pick<PrState, "failingChecks" | "failingCheckNames" | "headRefOid"> | null,
  attemptedHead: string | null | undefined,
): Pick<Out, "blockedByChecks" | "attemptFailingChecks" | "attemptFailingChecksList"> {
  // The re-read IS the current head's checks. They are stale only when the snapshot's head SHA is
  // known AND differs from the attempted head (PR #1396 review); an unknown attempted head is not a
  // difference. A snapshot with no head SHA cannot be tied to any head, so it is unreadable.
  if (!st?.headRefOid || st.failingChecks <= 0) return { blockedByChecks: false };
  if (attemptedHead && st.headRefOid !== attemptedHead) return { blockedByChecks: false };
  return {
    blockedByChecks: true,
    attemptFailingChecks: st.failingChecks,
    attemptFailingChecksList: st.failingCheckNames.join("\n"),
  };
}

/** PR #2056 review: a land-time re-read of the ATTEMPTED head with no failing check but a cancelled
 * check held pending for its re-run ({@link PrState.awaitingRerunCheckNames}). Unreadable, stale-head
 * or failing state is not this case. */
export function landTimeAwaitingRerun(
  st: Pick<PrState, "failingChecks" | "awaitingRerunCheckNames" | "headRefOid"> | null,
  attemptedHead: string | null | undefined,
): boolean {
  if (!st?.headRefOid || st.failingChecks !== 0) return false;
  if (attemptedHead && st.headRefOid !== attemptedHead) return false;
  return (st.awaitingRerunCheckNames?.length ?? 0) > 0;
}

/** The prefix merge-loop.bpmn's `merge-esc-attempt` puts on a worker-provided blocked question
 * (pinned to the BPMN by a test in worker.test.ts). */
export const MERGE_ESCALATION_PREFIX = "This PR cannot be merged and needs a human decision. ";

function unboundIntentDetail(oldBase: string): string {
  return `dead-end intent for base '${oldBase}' predates landing-evidence binding; not resumed`;
}

function unboundIntentQuestion(oldBase: string, prNumber: number): string {
  return (
    `Dead-end base: a recovery for this PR from '${oldBase}' was recorded by an older merge loop without proof of its replay boundary, ` +
    `so it will not be resumed automatically. Make sure PR #${prNumber} contains only its own commits on top of its current base, then reply with a line that is exactly ` +
    `'checked <sha>' naming the head SHA you checked: any other reply, or one that does not name the PR's current head, is not taken as an acknowledgment.`
  );
}

/** Issue #1241: the escalation clause naming Mergify's actual queue state (never assumed). */
export function describeQueueState(state: MergifyQueueState): string {
  return state.kind === "unknown"
    ? "Mergify's current queue state is unknown (no current status report, or the comments could not be read)"
    : `Mergify reports the PR ${state.kind === "left" ? "left the queue" : state.kind}: ${state.detail}`;
}
