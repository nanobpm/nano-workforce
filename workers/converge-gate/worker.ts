// pr.converge-gate — the deterministic review-comment gate for the convergence loop.
//
// The loop declares convergence on the review-round AGENT's self-reported `status = "converged"`.
// That trusts the agent to only converge once every Copilot comment is addressed — which failed on
// Magikcraft/nano-bpm#770 (20 rounds, a suppressed advisory never applied, then auto-merged with
// the comment unaddressed). This step runs on the converged path, BEFORE the scope classifier and
// pr.finalize hand off to the merge loop, and blocks handoff while GitHub still shows unaddressed
// comments:
//   • any SUBSTANTIVE review THREAD is still unresolved (GraphQL `isResolved = false`), or an
//     unresolved `nano-ack:` ACK thread is open — an ack thread is a partially-completed
//     acknowledgement the bounded #796 auto-ack retry can finish, so it still BLOCKS (a
//     genuinely-open GitHub thread) but the block stays ack-only (recoverable) rather than escalating
//     to a human; only a substantive open thread escalates, or
//   • any SUPPRESSED advisory in the latest Copilot review body lacks a matching RESOLVED ack
//     thread (a `nano-ack: <path> :: <verbatim advisory text>` marker whose line-stable prose
//     fingerprint matches Copilot's advisory). The bare legacy `nano-ack: <path>:<line>` form is
//     NOT honoured: keyed only on `path:line`, it is blind to the advisory prose and would let a
//     resolved ack for one advisory silently acknowledge a genuinely new advisory re-emitted at
//     that same line (a false-OPEN). Only the prose-keyed `<path> :: <text>` form acknowledges.
// A blocked gate returns `convergeBlocked = true` (recoverable, never a hard wedge); the route then
// depends on WHY it blocked. An ack-only block (`convergeAckOnly = true` — sole cause is unacked
// suppressed advisories and/or an unresolved `nano-ack:` ack thread) re-dispatches the `review-round`
// agent first, bounded by `ackRetryMax`, and only reaches the human `wait-answer` escalation once
// that budget is exhausted. A substantive unresolved thread routes to `wait-answer` immediately.
//
// STALE-REVIEW GUARD (issue #799): when the PR HEAD has advanced PAST the commit the latest Copilot
// review was submitted against, that review's body describes code the head has moved past, so the
// gate signals `reviewStale = true` (rather than blocking on the obsolete body) and the process
// re-enters the review wait for a fresh review of the current HEAD. The head read fails OPEN, so a
// transport hiccup can never fabricate a stale verdict.
//
// MISSING-REVIEW GUARD (issue #923): the same `reviewStale` signal fires when NO Copilot review
// exists at all — the gate's single most important precondition. The old code treated
// `{ body: "", commitId: null }` as "a verified clean review" and converged, merging
// nano-bpm#1443 with ZERO reviews. A missing review now fails CLOSED into the re-solicit path.
//
// VERDICT GATE (issue #923 §2): even a head-current review BLOCKS when its own summary reports
// open, actionable findings ("Changes recommended" / "N open issue(s)" / a v2 "Open (N)" section)
// — zero unresolved threads is not a clean verdict.
//
// Scope integrity is NO LONGER judged here. A deterministic regex over the PR description could not
// read the closed issue's acceptance criteria, so it false-positived on any body that merely
// *mentioned* deferral (an ADR non-goal, a PR whose subject is scope tooling) and forced needless
// human escalations. That judgment now lives in the `classify-scope` agent task (job type
// `senior:scope-classify`, prompt `resources/prompts/scope-classify.md`), which runs immediately
// after this gate on the converged path and reads each closed issue's stated scope. This worker's
// sole responsibility is the review-comment gate.
//
// It FAILS CLOSED: if the live GitHub state cannot be read, it blocks (escalates) rather than
// letting an unverifiable "converged" through — the opposite of the no-progress guard, because a
// merge-gating check must escalate-on-uncertainty so #770 cannot recur.

import type { AppJobHandler } from "@nanobpm/urban";
import { githubAssessmentCarryReader, postAssessmentCarried } from "../../app/assessmentCarry.ts";
import {
  type AutoAcceptGithub,
  applyAutoAccept,
  autoAcceptLockKey,
  defaultAutoAcceptGithub,
  readAutoAcceptPolicy,
  reconcileAcceptCommentPosted,
  recordAutoAcceptDecision,
  resolveAutoAcceptAfterRounds,
  settleLandedAcceptance,
  withKeyLock,
} from "../../app/autoAccept.ts";
import { type CloserLookState, type CloserLookStore, dbCloserLookStore, demoteAssessmentWaitIn, endAssessmentWait, nextCloserLookStep, recordedReadinessWaitKey, replayCloserLook, writeCloserLookIn } from "../../app/closerLook.ts";
import { assessorGateStep, readAssessment } from "../../app/closerLookAssessor.ts";
import { loadStewardGrants } from "../../app/closerLookSteward.ts";
import { resolveConvergedThreads } from "../../app/convergedThreads.ts";
import { type ConvergeGateResult, evaluateConvergeGate } from "../../app/convergeGate.ts";
import { scheduleConvergeShadow } from "../../app/convergeShadow.ts";
import { TERMINAL_STATUSES } from "../../app/delivery.ts";
import { keepsDraftUntilConverged, mergeGateState, missingPostReadyChecks, tiedPostReadyChecks } from "../../app/draftUntilConverged.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import {
  describeGhTransportProblem,
  fetchBranchHead,
  fetchIssueBody,
  fetchLatestCopilotReview,
  fetchPrHead,
  fetchPrMeta,
  fetchPrReviews,
  fetchPrState,
  fetchReviewThreadById,
  fetchReviewThreads,
  isAckThread,
  isSummaryThreadBacked,
  type PrState,
  parseAckedAdvisories,
  parseSuppressedAdvisories,
  type ReviewThread,
  reconcileReviewOpenFindings,
  requiredChecksVerdict,
  resolveReviewThread,
  reviewVerdictExcerpt,
} from "../../app/github.ts";
import {
  classifyGithubError,
  describeGithubFailure,
  type GithubFailure,
  isoSeconds,retryingGithubWorker, 
  transientRetryDelaySeconds } from "../../app/githubTransient.ts";
import {
  type AssessmentAcceptance,
  type AssessmentCarryReader,
  acceptanceFor,
  assessmentQuestion,
  isAssessmentOnly,
  postCarriedOnce,
  reviewBodyHash,
} from "../../app/humanAssessment.ts";
import { parseIssue } from "../../app/issueParse.ts";
import { type IssueComment, listIssueComments } from "../../app/issuePrLink.ts";
import { closerLookAssessorEnabled, DEFAULT_MERGE_PROTOCOL, headRunPresenceCount, loadMergeProtocolOutcome, type MergeProtocol } from "../../app/mergeProtocol.ts";
import {
  deriveOperatorFeedback,
  type FeedbackThread,
  isAgentAttributedThread,
  isOperatorThread,
  isTrustedAuthor,
  type OperatorFeedbackItem,
  parseClosingIssueNumbers,
  parseLinkedIssueNumbers,
  renderOperatorFeedbackBrief,
  runStartOnIssue,
  toFeedbackReview,
} from "../../app/operatorFeedback.ts";
import { parsePr } from "../../app/prParse.ts";
import { prsTracking } from "../../app/prSubmit.ts";
import { advanceGeneration, endAssessmentWaitRow } from "../../app/readinessWait.ts";
import { ORPHANED_STATUS } from "../../app/reconcile.ts";
import { isReviewMissingOrStale } from "../../app/reviewWait.ts";
import { serialSection } from "../../app/serialTx.ts";
import { routeThreads, routineThreads, threadEscalations } from "../../app/threadRouting.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";
import { type HeadReader, makeDefaultReadHead } from "../progress-check/worker.ts";

// Input/output typed off the model data envelopes (`PrConvergeGateIn` / `PrConvergeGateOut` in
// convergence-loop.bpmn), the single source of truth for this worker's wire contract (ADR 0040).
type In = WorkerInputs["pr.converge-gate"];
type Out = WorkerOutputs["pr.converge-gate"];

// Reads a PR's review threads. `null` = no usable transport (treated as an unverifiable read →
// fail closed). Throws propagate to the fail-closed catch below.
export type ThreadsReader = (repo: string, prNumber: number) => Promise<ReviewThread[] | null>;
// Reads the latest Copilot review — body AND the commit SHA it was submitted against. `null` = no
// usable transport (unverifiable → fail closed); `{ body: "", commitId: null }` = transport usable
// but no Copilot review yet (verified: no suppressed advisories). The `commitId` drives the
// stale-review detection below (issue #799).
export type ReviewReader = (repo: string, prNumber: number) => Promise<{ body: string; commitId: string | null } | null>;

// Reads the trusted OPERATOR feedback (issue #985) outstanding on a PR, given its review threads.
// `null` = unverifiable (fail closed). Throws propagate to the fail-closed catch.
export type OperatorFeedbackReader = (
  repo: string,
  prNumber: number,
  threads: FeedbackThread[],
) => Promise<OperatorFeedbackItem[] | null>;

/** The real operator-feedback reader: the PR's title/body (closing issues + creation time), each
 * closing issue's comments (run start = its earliest claim comment, else the PR's creation), and the
 * PR's conversation comments — all paged by the ONE issue-comments pager — fed to the ONE
 * `deriveOperatorFeedback`. */
export const defaultReadOperatorFeedback: OperatorFeedbackReader = async (repo, prNumber, threads) => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const meta = await fetchPrMeta(repo, prNumber, token);
  if (meta === null) return null;
  const prComments = await listIssueComments(repo, prNumber, token);
  if (prComments === null) return null;
  const issues: { number: number; comments: IssueComment[]; since: string | null }[] = [];
  for (const n of parseClosingIssueNumbers(`${meta.title ?? ""}\n${meta.body}`, repo)) {
    const comments = await listIssueComments(repo, n, token);
    if (comments === null) return null;
    issues.push({ number: n, comments, since: runStartOnIssue(comments, meta.createdAt ?? null) });
  }
  // Submitted review bodies (issue #1039), paged in full by the ONE reviews reader. The PR is created
  // by the run, so its creation is the run start for reviews.
  const rawReviews = await fetchPrReviews(repo, prNumber, token);
  if (rawReviews === null) return null;
  const reviews = rawReviews.map(toFeedbackReview);
  return deriveOperatorFeedback({ repo, issues, prComments, threads, reviews, reviewsSince: meta.createdAt ?? null });
};

const defaultReadThreads: ThreadsReader = (repo, prNumber) =>
  fetchReviewThreads(repo, prNumber, process.env.GITHUB_TOKEN ?? "");
const defaultReadReview: ReviewReader = (repo, prNumber) =>
  fetchLatestCopilotReview(repo, prNumber, process.env.GITHUB_TOKEN ?? "");
// The PR's current HEAD SHA, read via the same branch-ref-over-stale-`head.sha` reader the
// capture-head / progress-check steps use (#786), so the gate's staleness comparison sees the exact
// head those steps do. Fails OPEN to `null` (unreadable head → not-stale, per {@link isReviewStale}).
const defaultReadHead: HeadReader = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

/** The block reason for a gate delivery whose run lost ownership of the PR (PR #1457 review). */
const SUPERSEDED_GATE_REASON = "this gate delivery was superseded (another run owns the PR, or its head moved) — the superseded run ends at persist-escalation.";

const BLOCK_UNVERIFIABLE =
  "Convergence blocked: could not verify the PR's review comments against GitHub. A human must confirm every Copilot review thread is resolved and every suppressed advisory acknowledged before this PR converges (reply to resume the loop).";

/** The fail-closed block reason for a read that THREW, carrying the underlying error text. */
export function unverifiableReason(err: unknown): string {
  const detail = (err instanceof Error ? err.message : String(err)).trim().slice(0, 500);
  return detail ? `${BLOCK_UNVERIFIABLE} Underlying GitHub read error: ${detail}` : BLOCK_UNVERIFIABLE;
}

/** Consecutive transient-failure retries (each waits for the reset / a bounded backoff of up to 1h)
 * before a transient GitHub read failure escalates (issue #1183). Overridable per run via the
 * `transientRetryMax` process variable. */
export const TRANSIENT_RETRY_MAX = 3;

/** The escalation reason for a read that THREW: the classified cause (rate limit + reset time, 5xx,
 * …) and, for a transient failure, how many retries were spent before giving up. */
export function transientAwareReason(err: unknown, failure: GithubFailure, attempts: number): string {
  const base = unverifiableReason(err);
  if (!failure.transient) return `${base} Cause: ${describeGithubFailure(failure)}`;
  return `${base} Cause: ${describeGithubFailure(failure)} Retried ${attempts} time(s) with backoff before escalating.`;
}

/** The fail-closed block reason for a read that returned NULL (no usable transport), carrying the
 * transport cause when one is known (e.g. a too-old gh with no GITHUB_TOKEN, issue #1123). */
export function unverifiableNullReason(transportProblem: string | null): string {
  return transportProblem ? `${BLOCK_UNVERIFIABLE} Cause: ${transportProblem}` : BLOCK_UNVERIFIABLE;
}

/** Issue #1881: whether a PR conflicts with its base. `null` = unreadable. */
export type ConflictReader = (repo: string, prNumber: number) => Promise<boolean | null>;

/** The round brief for a parked closer-look PR that conflicts with its base (issue #1881). */
export const CONFLICT_ROUND_BRIEF =
  "\n\n---\n\n## Merge conflict with the base branch\n\nThis PR conflicts with its base branch. Bring it up to date with the base using the conflict strategy above, resolve every conflict, and push. Do not change the PR's scope.";

/** Issue #1881: the outcome of a same-head gate pass after the closer-look escalation was answered.
 * `round` — start an agent round (operator feedback, or a conflict with the base); `escalate` — raise a
 * new human escalation. `null` = a read was unverifiable (fail closed). */
export type AnsweredEscalationStep = { kind: "round"; out: Out } | { kind: "escalate" };

export async function afterAnsweredEscalation(
  deps: { readOperatorFeedback?: OperatorFeedbackReader; readConflicting?: ConflictReader },
  repo: string,
  prNumber: number,
  threads: FeedbackThread[],
): Promise<AnsweredEscalationStep | null> {
  if (deps.readOperatorFeedback) {
    const feedback = await deps.readOperatorFeedback(repo, prNumber, threads);
    if (feedback === null) return null;
    if (feedback.length > 0) {
      return {
        kind: "round",
        out: {
          convergeBlocked: true,
          convergeBlockReason: `Convergence blocked: operator feedback posted after the closer-look escalation was answered (${feedback.map((f) => f.label).join("; ")}). Address it in a review round.`,
          convergeAckOnly: true,
          reviewStale: false,
          operatorFeedbackBrief: renderOperatorFeedbackBrief(feedback),
        },
      };
    }
  }
  if (deps.readConflicting) {
    const conflicting = await deps.readConflicting(repo, prNumber);
    if (conflicting === null) return null;
    if (conflicting) {
      return {
        kind: "round",
        out: {
          convergeBlocked: true,
          convergeBlockReason: "Convergence blocked: the PR conflicts with its base branch — resolving the conflict in a review round.",
          convergeAckOnly: true,
          reviewStale: false,
          operatorFeedbackBrief: CONFLICT_ROUND_BRIEF,
        },
      };
    }
  }
  return { kind: "escalate" };
}

/** Issue #1881: the note a re-raised closer-look escalation carries — which answer was given and that
 * the round that followed changed nothing on this head. */
export function answeredEscalationNote(answer: unknown, head: string): string {
  const text = typeof answer === "string" ? answer.trim().replace(/\s+/g, " ").slice(0, 500) : "";
  const given = text !== "" ? `the answer "${text}"` : "an answer";
  return ` This verdict was already escalated for head ${head.slice(0, 12)} and ${given} was given, but the round that followed pushed no commit — the head and the verdict are unchanged, so this is a new escalation.`;
}

/** Build the handler with injectable GitHub readers. The default export binds the real readers;
 * tests inject stubs. Fails CLOSED — any unreadable/errored state blocks convergence. */
export function makeHandler(deps: {
  readThreads: ThreadsReader;
  readReview: ReviewReader;
  readHeadSha?: HeadReader;
  /** Issue #1629: resolve a thread the loop already dispositioned (agent reply, nothing since).
   * Omitted ⇒ no auto-resolve (unit fixtures); the bound default handler wires the real mutation. */
  resolveThread?: (threadId: string, repo: string, number: number) => Promise<boolean | null>;
  /** Issue #1629: read ONE thread by node id for the per-mutation revalidation (omitted ⇒ falls back
   * to filtering a full `readThreads`). Throws on a transient failure. */
  readThread?: (threadId: string) => Promise<ReviewThread | null>;
  /** Omitted ⇒ no operator-feedback read (unit fixtures); the bound default handler wires the real one. */
  readOperatorFeedback?: OperatorFeedbackReader;
  /** Issue #1881: true when the PR conflicts with its base (`DIRTY`), false when not, null when
   * unreadable. Omitted ⇒ never conflicting (unit fixtures); the bound handler wires the real read. */
  readConflicting?: ConflictReader;
  /** PR conversation comments (issue #1037: the `nano-assessment: accept <sha>` marker). */
  readComments?: (repo: string, prNumber: number) => Promise<IssueComment[] | null>;
  /** Issue #1052: carry an acceptance across merge-only heads. Omitted ⇒ exact-head only (unit fixtures). */
  carry?: {
    reader: (repo: string, prNumber: number) => AssessmentCarryReader | null;
    post: (repo: string, prNumber: number, marker: string) => Promise<void>;
  };
  /** Why the GitHub transport is unusable (null when fine). Omitted ⇒ no cause (unit fixtures);
   * the bound default handler wires the shared gh probe. */
  transportProblem?: () => Promise<string | null>;
  /** Opt-in auto-accept of a residual "Needs a closer look" verdict (issue #1133). Returns null when
   * auto-accept is OFF for this PR. Omitted ⇒ off (unit fixtures); the bound handler wires the real one. */
  autoAccept?: AutoAcceptRunner;
  /** The per-PR closer-look escalation record (issue #1176: one human escalation per head).
   * Omitted ⇒ no dedupe (unit fixtures); the bound handler wires the DB-backed store. */
  closerLook?: (app: Parameters<AppJobHandler<In, Out>>[1]) => CloserLookStore;
  /** Ownership fence for EVERY closer-look mutation (issue #1176 review): true while
   * `processInstanceKey` still owns the PR row (`pull_requests.process_key`). A superseded run's
   * delayed gate job must not demote, escalate, park or clear the replacement run's record. Checked
   * immediately before each write (after the GitHub reads). Omitted ⇒ owned (unit fixtures). */
  ownsRun?: (app: Parameters<AppJobHandler<In, Out>>[1], prKey: string, processInstanceKey: string | null) => Promise<boolean>;
  /** STRICT ownership fence for AUTHORISING an auto-accept (issue #1139): true only on a POSITIVE match —
   * the PR row exists, both identities are present and equal, and the run is not terminal. Unlike
   * {@link ownsRun} it never fails open on a missing identity. Omitted ⇒ falls back to `ownsRun`. */
  ownsRunLive?: (app: Parameters<AppJobHandler<In, Out>>[1], prKey: string, processInstanceKey: string | null) => Promise<boolean>;
  /** Take the PR row OFF the assessment wait (issue #1176 review): `converging`, fenced to the run
   * like {@link parkForAssessment}. Called whenever a gate pass ends an 'awaiting' record, so a pass
   * that routes to an agent round (operator feedback, a fix) never leaves the row `waiting_review`
   * for the poller to nudge Copilot / advance `last_review_id` while the agent runs. Omitted ⇒ no-op. */
  endAssessmentRow?: (
    app: Parameters<AppJobHandler<In, Out>>[1],
    prKey: string,
    processInstanceKey: string | null,
    /** The exiting assessment wait's recorded `readiness-ready` key (issue #1407); only THAT wait is
     * cleared, never a replacement run's. `undefined` ⇒ none was armed, nothing to clear. */
    waitKey: string | undefined,
    /** This delivery's own job key (#1593 review): the row transition and key cleanup apply only while
     * it is a strictly NEWER generation than the row's park stamp, atomically with the writes. */
    stamp?: { jobKey: string },
    /** The exit record to persist (#1593 review) and the parking job whose 'awaiting' record it
     * replaces. An implementation that demotes it ATOMICALLY with the fenced exit returns `"recorded"`;
     * `false` means the fence rejected this (stale) delivery — nothing may be written; `true`/void leaves
     * the write to the gate's {@link closerLook} store. */
    record?: { state: CloserLookState; parkedJobKey: string | undefined },
  ) => Promise<boolean | "recorded" | undefined>;
  /** Advance the shared generation to this job after a pass that EXITED an assessment wait completes
   * WITHOUT re-parking (#1593 review), so a concurrent duplicate delivery can't park afterwards. Called
   * once the outcome is known — never at the entry exit, which a same-head re-park follows. Omitted ⇒ no-op. */
  advanceGeneration?: (app: Parameters<AppJobHandler<In, Out>>[1], prKey: string, processInstanceKey: string | null, jobKey: string, clearCloserLook?: boolean, record?: CloserLookState) => Promise<boolean>;
  /** The closer-look ASSESSOR agent (issue #1398): when on for the repo, an unaccepted, not-yet-assessed
   * thread-less closer-look head routes to the `senior:closer-look-assess` agent instead of a human.
   * Omitted ⇒ off (unit fixtures); the bound handler reads the repo's merge-protocol switch. */
  assessor?: {
    enabled: (app: Parameters<AppJobHandler<In, Out>>[1], repo: string) => Promise<boolean>;
    assessed: (app: Parameters<AppJobHandler<In, Out>>[1], prKey: string, head: string) => boolean;
  };
}): AppJobHandler<In, Out> {
  const readHeadSha = deps.readHeadSha ?? defaultReadHead;
  const transportProblem = deps.transportProblem ?? (async () => null);
  const nullReadBlock = async () => ({
    convergeBlocked: true,
    convergeBlockReason: unverifiableNullReason(await transportProblem().catch(() => null)),
    convergeAckOnly: false,
    reviewStale: false,
  });
  // EVERY result (including replays and early returns) is normalised by `clearTransientUnlessSet`:
  // a non-transient result explicitly clears `convergeTransient`/`transientRetryRound`, so a stale
  // process-scope `true` left by an earlier transient retry can never route a successful re-check
  // back to the retry timer.
  // Set by `inner` when this pass exited an assessment wait (#1593 review): the PR key to advance.
  const exited = new WeakMap<object, string>();
  // Set by `inner` when a clean pass deferred its closer-look clear to the finalisation tx (#1593 review).
  const deferredClear = new WeakSet<object>();
  // Set by `inner` when an escalation record must wait for a successful generation finalisation (#1593 review).
  const pendingRecord = new WeakMap<object, CloserLookState>();
  const inner: AppJobHandler<In, Out> = async (job, app) => {
    const pik = job.processInstanceKey == null ? null : String(job.processInstanceKey);
    // The ONE fenced write path for the closer-look record: every mutation re-checks ownership first.
    const owns = async (key: string) => (deps.ownsRun ? await deps.ownsRun(app, key, pik).catch(() => false) : true);
    const ownsLive = async (key: string) => (deps.ownsRunLive ? await deps.ownsRunLive(app, key, pik).catch(() => false) : await owns(key));
    // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
    await captureFrictionFromJob(app.data, job);
    const { prKey, repo, prNumber } = job.variables;
    // `parsePr` is total on any input (fails closed to `null` on a missing/non-string prKey), so
    // pass it straight through — a malformed prKey degrades to the fail-closed target check below.
    const parsed = parsePr(prKey);
    const ghRepo = repo ?? parsed?.repo;
    const ghNumber = typeof prNumber === "number" ? prNumber : parsed?.number;
    if (!ghRepo || typeof ghNumber !== "number") {
      return { convergeBlocked: true, convergeBlockReason: BLOCK_UNVERIFIABLE, convergeAckOnly: false, reviewStale: false };
    }
    // EVERY exit of the assessment wait (accept, new head, new verdict, re-check timer) re-enters this
    // gate, so this is the ONE place the 'awaiting' phase ends (issue #1176): demote it to 'escalated'
    // (keeping the per-head record) before anything else, so no path out of this pass — reviewStale,
    // an operator-feedback fix round, an escalation — leaves a stale 'awaiting' row that would make
    // the poller release an ordinary review wait. Only a same-head re-park below writes it back.
    // A redelivery of the parking job itself is excluded: it must still replay its stored result.
    if (deps.closerLook) {
      const entryKey = typeof prKey === "string" && prKey !== "" ? prKey : `${ghRepo}#${ghNumber}`;
      const entryStore = deps.closerLook(app);
      // Read inside `serialSection` (as progress-check does): no other handler's `serialTx` is open
      // for its duration, so a concurrent same-job redelivery can never replay `assessmentPending` /
      // `readinessWaitKey` from a park that has not committed yet (and may still roll back).
      const entryState = await serialSection(async () => entryStore.read(entryKey));
      // REDELIVERY REPLAY FIRST (issue #1176 review): a redelivery of the job that persisted this
      // record replays its stored result BEFORE any GitHub read or early-return guard — otherwise a
      // push between delivery and redelivery returns `reviewStale` and leaves the record 'awaiting'.
      const replayed = replayCloserLook(entryState, job.jobKey, pik);
      if (replayed) {
        // A non-park replay must still finalise the generation (#1593 review), or a stalled duplicate
        // could park this job after its recorded block completed. A park replay is skipped by the wrapper.
        exited.set(job, entryKey);
        return replayed;
      }
      const exit = endAssessmentWait(entryState, job.jobKey);
      if (exit !== null && (await owns(entryKey))) {
        // Row cleanup FIRST (idempotent), then demote the record (issue #1176 review): if the cleanup
        // throws or the worker stops in between, the record is still 'awaiting', so the redelivery
        // re-derives `exit` and finishes the transition. The reverse order would strand the row on
        // `waiting_review` behind an already-'escalated' record no retry ever revisits.
        const ended = deps.endAssessmentRow
          ? await deps.endAssessmentRow(app, entryKey, pik, recordedReadinessWaitKey(entryState), job.jobKey ? { jobKey: String(job.jobKey) } : undefined, {
              state: exit,
              parkedJobKey: entryState?.jobKey,
            })
          : undefined;
        // `false`: a fenced-out (stale) delivery writes nothing; `"recorded"`: already committed atomically.
        if (ended !== false && ended !== "recorded" && (await owns(entryKey))) entryStore.write(entryKey, exit);
        if (ended !== false) exited.set(job, entryKey);
      }
      // A duplicate delivery entering AFTER its sibling already ended the wait finds no 'awaiting'
      // record, yet its non-park completion must still advance the generation (#1593 review), or a
      // stalled sibling could park this same job after the completion was accepted. Advancing on EVERY
      // non-park outcome is safe: it is owner-fenced and only ever moves the stamp forward.
      if (!exited.has(job)) exited.set(job, entryKey);
    }

    let result: ConvergeGateResult;
    let operatorFeedbackBrief = "";
    let gateHead = "";
    try {
      const rawThreads = await deps.readThreads(ghRepo, ghNumber);
      const threadsRead =
        rawThreads !== null && deps.resolveThread
          ? (
              await resolveConvergedThreads(rawThreads, (id) => (deps.resolveThread ? deps.resolveThread(id, ghRepo, ghNumber) : Promise.resolve(false)), {
                // Re-read each thread and re-check ownership right before EVERY mutation: a superseded
                // job must not touch the live run's threads, and a reply that landed mid-loop re-opens it.
                guard: () => ownsLive(typeof prKey === "string" && prKey !== "" ? prKey : `${ghRepo}#${ghNumber}`),
                rereadThread: (id) =>
                  deps.readThread ? deps.readThread(id) : deps.readThreads(ghRepo, ghNumber).then((all) => all?.find((t) => t.id === id) ?? null),
                rereadAll: () => deps.readThreads(ghRepo, ghNumber),
              })
            ).threads
          : rawThreads;
      // A null threads read is an unverifiable gate — fail closed. (An empty ARRAY is a verified
      // "no threads" and is fine.) An unverifiable block is NOT ack-only: it needs a human to
      // confirm GitHub state, so it must not enter the bounded agent auto-ack path (#796).
      if (threadsRead === null) {
        return await nullReadBlock();
      }
      // Captured BEFORE the review read (issue #1176 review): any verdict submitted after this instant
      // is one this pass did not evaluate, so both the stale-review and the assessment park use it as
      // `waiting_since` — a verdict landing mid-pass then satisfies the wait instead of predating it.
      const readCutoff = new Date().toISOString();
      const review = await deps.readReview(ghRepo, ghNumber);
      // A null review read is an unverifiable read (no usable transport) — fail closed, same as a
      // null threads read. (A `{ body: "", commitId: null }` result is a verified "no Copilot
      // review / no advisories".)
      if (review === null) {
        return await nullReadBlock();
      }
      // STALE-OR-MISSING-REVIEW GUARD (issues #799 / #923). Convergence requires a HEAD-CURRENT
      // reviewer verdict. Two states fail that precondition and must route to the review wait (the
      // poller (re-)solicits a review of the current HEAD) rather than be gated on:
      //   • STALE (#799): the PR HEAD has advanced PAST the commit the latest Copilot review was
      //     submitted against — its suppressed advisories describe code the head has moved past
      //     (e.g. an advisory the agent already FIXED IN CODE but did not ack), so blocking on the
      //     obsolete body re-escalates a human indefinitely (PR #789).
      //   • MISSING (#923): NO Copilot review exists at all (`commitId: null` with a readable
      //     head). The old gate treated that as "a verified clean review" — zero threads, zero
      //     advisories → not blocked — and merged nano-bpm#1443 with ZERO reviews. A missing
      //     review is the gate's single most important precondition, so it fails CLOSED into the
      //     same re-solicit path (`isReviewMissingOrStale`), never through to finalize.
      // The head read still fails OPEN (null → not stale): without the head we can prove nothing,
      // so a transport hiccup can never fabricate a stale/missing verdict that would loop the loop
      // re-soliciting forever — the review-wait timeout remains the backstop.
      //
      // ARRIVAL-WINDOW CUTOFF (issue #923 review, "previously missed"): the stale/missing verdict
      // is decided from the review read ABOVE — but the loop only PARKS for the next review several
      // tasks later (persist-round → check-progress), and check-progress stamps `waiting_since` at
      // THAT (later) park time. A head-current review that lands in the window BETWEEN this read
      // and the park would then be REJECTED by `pollReviews` (it filters
      // `submitted_at >= waiting_since`), so the loop re-solicits and can time out despite a valid
      // verdict already sitting unconsumed on the PR. Emit the time of THIS read as
      // `reviewWaitCutoff` so check-progress can park with `waiting_since` at the cutoff — any
      // review that arrived in the window then satisfies the wait instead of being discarded.
      const headSha = await readHeadSha(ghRepo, ghNumber).catch(() => null);
      gateHead = headSha ?? "";
      if (isReviewMissingOrStale(review.commitId, headSha)) {
        return {
          convergeBlocked: false,
          convergeBlockReason: "",
          convergeAckOnly: false,
          reviewStale: true,
          reviewWaitCutoff: readCutoff,
        };
      }
      // VERDICT GATE (issue #923 §2): a head-current review whose OWN summary reports open,
      // actionable findings (Copilot's "Changes recommended" / "N open issue(s)" / a v2 "Open (N)"
      // section) blocks the same way an unresolved thread does — even with zero unresolved threads
      // (a review can carry findings as summary-only, as #1443's 7-finding review did). This block
      // is NOT ack-only: the findings need the round agent's code/reply work, so it escalates to a
      // human rather than entering the bounded auto-ack path.
      // An agent-attributed thread (#1156) is no reviewer finding: exclude it from summary
      // reconciliation so it can't pin a stale summary open — it still counts in the final gate
      // below and gets its bounded ack-only resolution attempt.
      const reviewerThreads = threadsRead.filter((t) => !isAgentAttributedThread(t));
      let openFindings = reconcileReviewOpenFindings(review.body, reviewerThreads);
      // HUMAN ASSESSMENT (issue #1037): a 🔵 "Needs a closer look" verdict with no open thread (its own
      // overview open-issue count included, issue #1205) is a request for a HUMAN — never a fix round (an agent push cannot clear it:
      // every new head gets a fresh review free to say the same thing). A trusted
      // `nano-assessment: accept <sha>` PR comment for THIS head clears it; otherwise block with an
      // assessment question (escalates to a human, never the ack-only auto-retry path).
      // Issue #1179: an open agent-only thread must not void a current-head accept either — it is
      // excluded here and still blocks (ack-only, bounded resolution) in the final gate below.
      if (headSha && isAssessmentOnly(openFindings, reviewerThreads)) {
        const comments = deps.readComments ? await deps.readComments(ghRepo, ghNumber).catch(nullUnlessTransient) : null;
        const acceptance: AssessmentAcceptance =
          comments === null
            ? { kind: "none" }
            : await acceptanceFor(comments, headSha, deps.carry?.reader(ghRepo, ghNumber), await loadStewardGrants(app.data, `${ghRepo}#${ghNumber}`, { reviewBody: review.body }));
        const carry = deps.carry;
        if (carry) await postCarriedOnce(acceptance, comments, (marker) => carry.post(ghRepo, ghNumber, marker));
        const accepted = acceptance.kind === "exact" || acceptance.kind === "carried";
        // Without a current-head accept, an open agent-only thread keeps the pre-#1179 routing: it
        // takes its ack-only resolution round first; the human is asked once the thread set is clean.
        if (accepted || isAssessmentOnly(openFindings, threadsRead)) {
          // ONE ESCALATION PER HEAD, NO FIX ROUNDS (issue #1176): the verdict is escalated to a human
          // exactly once per head. A later gate pass on the SAME head (still unaccepted) neither re-raises
          // the escalation nor dispatches an agent round — it parks on the review wait until a new
          // head/verdict arrives or the human's `nano-assessment: accept <sha>` clears it.
          const store = !accepted && deps.closerLook ? deps.closerLook(app) : null;
          const closerKey = typeof prKey === "string" && prKey !== "" ? prKey : `${ghRepo}#${ghNumber}`;
          // Committed-state read (serialSection): never dedupe against another handler's uncommitted park.
          const closerState = store ? await serialSection(async () => store.read(closerKey)) : null;
          // REDELIVERY of the job that persisted the record was already replayed at entry (above).
          // OPT-IN AUTO-ACCEPT (issue #1133): once the run has had N rounds, a classifier decides whether
          // the residual verdict may be accepted (follow-up filed, `nano-assessment: accept` posted) or
          // must still escalate (security / divergence / failing check / scoped-in). Off by default.
          let autoNote = "";
          let autoAccepted = false;
          let protocolUnreadable = false;
          let lostOwnership = false;
          if (!accepted && deps.autoAccept) {
            try {
              const outcome = await deps.autoAccept(app, {
                prKey: typeof prKey === "string" && prKey !== "" ? prKey : `${ghRepo}#${ghNumber}`,
                repo: ghRepo,
                prNumber: ghNumber,
                head: headSha,
                round: typeof job.variables.round === "number" ? job.variables.round : null,
                reviewBody: review.body,
                // CAS fence (issue #1139): this job's instance still owns the PR row AND the live head
                // is still the one being accepted — re-read before each auto-accept effect.
                // The ownership read comes AFTER the awaited head read, so an ownership change during
                // that read is still seen; it requires a positive, live owner match (fail closed).
                stillCurrent: async () =>
                  (await readHeadSha(ghRepo, ghNumber).catch(() => null)) === headSha && (await ownsLive(closerKey)),
              });
              if (outcome?.protocolUnreadable === true) protocolUnreadable = true;
              if (outcome?.category === "superseded") lostOwnership = true;
              if (outcome?.decision === "accept") autoAccepted = true;
              else if (outcome) autoNote = ` Auto-accept classifier: escalated (${outcome.category ?? "unknown"}) — ${outcome.reason}.`;
            } catch (err) {
              // A transient failure reaches the gate's retry handler, never a human escalation (#1183).
              if (classifyGithubError(err).transient) throw err;
              autoNote = ` Auto-accept could not run (${(err instanceof Error ? err.message : String(err)).slice(0, 300)}) — escalating.`;
            }
          }
          // A delivery that LOST run ownership terminates strictly (PR #1457 review): never the same-head
          // dedupe park (which would return `assessmentPending` and bypass persist-escalation's
          // cancellation fence) nor the assessor. It blocks, touches no closer-look record, and routes
          // through persist-escalation, whose ownership fence ends the superseded instance.
          // A `superseded` outcome also covers a HEAD change with run ownership intact (PR #1457 review):
          // that is not a lost owner — route it through the existing `reviewStale` path so the loop
          // waits for the new head's review instead of opening a human escalation.
          if (lostOwnership && (await ownsLive(closerKey))) {
            return {
              convergeBlocked: false,
              convergeBlockReason: "",
              convergeAckOnly: false,
              reviewStale: true,
              reviewWaitCutoff: readCutoff,
            };
          }
          if (lostOwnership) {
            return {
              convergeBlocked: true,
              convergeBlockReason: `Convergence blocked: ${SUPERSEDED_GATE_REASON}`,
              convergeAckOnly: false,
              reviewStale: false,
            };
          }
          // Dedupe AFTER auto-accept (issue #1176 review): a same-head pass must still retry a failed or
          // below-threshold auto-accept; only the HUMAN escalation is raised once per head.
          // ASSESSMENT-AWARE WAIT (issue #1176): the token parks on `gw-assessment-wait` and returns
          // STRAIGHT to this gate on an accept comment, a new head or a new verdict — never through an
          // agent round.
          // NO TASKLESS PARK (issue #1881): a same-head pass after the escalation was raised means the
          // token came BACK from that escalation — a human answered it and the round that followed
          // pushed nothing. Parking here left the run with no open task and never read operator
          // guidance. Instead: trusted operator feedback starts a round with it in the prompt; a PR that
          // conflicts with its base goes to the conflict-resolution round; otherwise a NEW escalation is
          // raised saying which answer was given and that the round changed nothing. The gate is never
          // re-entered while an escalation is open, so an unanswered escalation is still raised once.
          let answeredNote = "";
          if (!autoAccepted && store && nextCloserLookStep(closerState, headSha) === "already-escalated") {
            const step = await afterAnsweredEscalation(deps, ghRepo, ghNumber, threadsRead);
            if (step === null) return await nullReadBlock();
            if (step.kind === "round") {
              // A superseded delivery must never dispatch a round against the replacement run's branch
              // (PR #1882 review): recheck live ownership and route a lost owner through persist-escalation.
              if (!(await ownsLive(closerKey))) {
                return {
                  convergeBlocked: true,
                  convergeBlockReason: `Convergence blocked: ${SUPERSEDED_GATE_REASON}`,
                  convergeAckOnly: false,
                  reviewStale: false,
                };
              }
              return step.out;
            }
            answeredNote = answeredEscalationNote(job.variables.lastEscalationAnswer, headSha);
          }
          if (autoAccepted || accepted) {
            // The acceptance comment is on the PR: reconcile a still-pending decision row (its comment's
            // response was lost / the worker died before stamping it) so the post-merge follow-up starts.
            if (!autoAccepted) {
              try {
                reconcileAcceptCommentPosted(app.data, typeof prKey === "string" && prKey !== "" ? prKey : `${ghRepo}#${ghNumber}`, headSha);
              } catch {
                // No decision table/row (auto-accept never ran): nothing to reconcile.
              }
            }
            openFindings = [];
          } else {
            // CLOSER-LOOK ASSESSOR (issue #1398): before asking a human, hand the verdict to the assessor
            // agent once per head. It sends back a narrow fix, accepts with a filed follow-up, or escalates
            // (security / cap / undecidable) — `pr.apply-closer-look-assessment` applies the decision.
            // Only a definition that has the `f_assessorNeeded` arm seeds `assessorCapable`; an older
            // in-flight instance would read `convergeBlocked: false` as converged and bypass both the
            // assessor and the human block, so it keeps the human path.
            // An unreadable merge policy (seen by auto-accept) bypasses the assessor: human escalation.
            if (deps.assessor && store && job.variables.assessorCapable === true && !protocolUnreadable) {
              const step = assessorGateStep({
                enabled: await deps.assessor.enabled(app, ghRepo).catch(() => false),
                assessedThisHead: deps.assessor.assessed(app, closerKey, headSha),
              });
              if (step === "assess") {
                return {
                  convergeBlocked: false,
                  convergeBlockReason: "",
                  convergeAckOnly: false,
                  reviewStale: false,
                  operatorFeedbackBrief: "",
                  assessorNeeded: true,
                  assessorHead: headSha,
                  // The FULL body: the host-side security veto must screen every paragraph, not a display excerpt.
                  assessorVerdict: review.body,
                };
              }
            }
            const out = {
              convergeBlocked: true,
              convergeBlockReason: `Convergence blocked: the latest head-current Copilot review reports needs a closer look (a human assessment). ${assessmentQuestion({
                repo: ghRepo,
                prNumber: ghNumber,
                head: headSha,
                verdict: reviewVerdictExcerpt(review.body),
                channel: "comment",
                conflicts: acceptance.kind === "conflicts" ? acceptance : null,
              })} Do NOT dispatch a fix round for this verdict.${answeredNote}${autoNote}`,
              convergeAckOnly: false,
              reviewStale: false,
            };
            if (store && (await owns(closerKey))) {
              const record = { phase: "escalated" as const, head: headSha, jobKey: job.jobKey, result: JSON.stringify(out) };
              // With a generation fence, commit the escalation record only once finalisation succeeds
              // (#1593 review): writing it first could overwrite a concurrent sibling's committed park,
              // which the rejected-finalisation replay below must still find.
              if (deps.advanceGeneration && job.jobKey && exited.get(job) === closerKey) pendingRecord.set(job, record);
              else store.write(closerKey, record);
            }
            return out;
          }
        } else {
          // Unaccepted closer-look verdict with an open agent-only thread (#1179): the verdict is
          // deferred, not a summary finding — clear it so the final gate takes the bounded ack-only
          // resolution route; the human is asked once the thread set is clean.
          openFindings = [];
        }
      }
      // Issue #1701: a summary whose every finding links to a known live thread adds nothing beyond
      // those threads — let the thread routing below decide (routine → bounded remediation); the
      // open threads still block. Summary-only / unknown findings keep the human block.
      if (openFindings.length > 0 && isSummaryThreadBacked(review.body, reviewerThreads)) openFindings = [];
      if (openFindings.length > 0) {
        const verdict = reviewVerdictExcerpt(review.body);
        return {
          convergeBlocked: true,
          convergeBlockReason:
            `Convergence blocked: the latest head-current Copilot review reports ${openFindings.join("; ")}. ` +
            // Quote the reviewer's overall verdict (#1032) so the human sees a summary-only concern
            // (e.g. "Needs a closer look" with zero threads) instead of a bare count.
            (verdict ? `Reviewer verdict: "${verdict}". ` : "") +
            `Address every finding the review raised (or reply-and-resolve why each is a false positive) before converging.`,
          convergeAckOnly: false,
          reviewStale: false,
        };
      }
      // Split the unresolved threads into SUBSTANTIVE reviewer findings vs partially-completed
      // `nano-ack:` ACK threads (root carries a canonical `nano-ack: <path> :: <text>` marker — see
      // `isAckThread`). Neither is ever dropped from the gate: a substantive unresolved thread blocks
      // and escalates to a human; an unresolved ack thread ALSO blocks (it is a genuinely-open GitHub
      // thread), but the block stays ack-only (recoverable by the bounded #796 auto-ack retry, which
      // re-posts/resolves it). Keeping the ack thread a BLOCKING condition — rather than filtering it
      // away — is what makes the root-marker classifier fail-CLOSED: a mislabelled substantive thread
      // still blocks (as ack-only) instead of finalizing with the finding open, and the bounded retry
      // cannot ack a non-advisory, so it escalates to a human on exhaustion.
      // OPERATOR FEEDBACK (issue #985): trusted-human feedback — post-start issue comments on the
      // closed issue(s), PR conversation comments, and unresolved review threads rooted by a trusted
      // human — is derived ONCE here and both gates convergence (recoverable, ack-only route) and is
      // injected into the round agent's prompt (`operatorFeedbackBrief`). An unreadable feedback
      // state fails CLOSED like every other read in this gate.
      let feedback: OperatorFeedbackItem[] = [];
      if (deps.readOperatorFeedback) {
        const read = await deps.readOperatorFeedback(ghRepo, ghNumber, threadsRead);
        if (read === null) {
          return await nullReadBlock();
        }
        feedback = read;
      }
      operatorFeedbackBrief = renderOperatorFeedbackBrief(feedback);
      const unresolved = threadsRead.filter((t) => !t.isResolved);
      const unresolvedAckThreadCount = unresolved.filter((t) => isAckThread(t)).length;
      // An operator thread is counted ONCE, as operator feedback (recoverable), never also substantive.
      // A thread the run itself rooted (attributed agent comment) is neither operator feedback nor a
      // reviewer finding, so it is not substantive (it would otherwise escalate to a human) — but it
      // still BLOCKS on the recoverable ack-only route: every later stage (merge readiness, summary
      // reconciliation, assessment) counts it as unresolved, so passing it here would bounce a green PR
      // back to convergence without clearing it. The bounded round agent resolves its own thread.
      // (Disjoint; ack roots excluded. An agent-rooted thread with ANY non-run reply stays substantive.)
      const unresolvedAgentThreadCount = unresolved.filter((t) => isAgentAttributedThread(t)).length;
      const substantive = unresolved.filter((t) => !isAckThread(t) && !isOperatorThread(t) && !isAgentAttributedThread(t));
      const unresolvedThreadCount = substantive.length;
      // Issue #1701: route routine actionable threads to the bounded round agent; only a true human
      // decision (disputed / sensitive / design / repeated failure) escalates, with links + history.
      const routedThreads = routeThreads(substantive, ghRepo, ghNumber);
      const advisories = parseSuppressedAdvisories(review.body);
      const gateInput = {
        unresolvedThreadCount,
        unresolvedAckThreadCount,
        unresolvedAgentThreadCount,
        suppressedAdvisories: advisories.map((a) => ({ key: a.key, label: a.label })),
        acknowledgedKeys: parseAckedAdvisories(threadsRead),
        operatorFeedback: feedback.map((f) => ({ label: f.label })),
        threadEscalations: threadEscalations(routedThreads),
        routineThreads: routineThreads(routedThreads),
      };
      result = evaluateConvergeGate(gateInput);
      // NON-GATING shadow pass (#811): record the gate's verdict (ground truth) and, when a committed
      // model exists, the scored verdict, for calibration. Deferred to a later macrotask (the SQLite insert is
      // synchronous, so `void` alone would not detach it) — a stalled write must not hold the gate open — and every shadow error is swallowed, so the verdict below is
      // never perturbed. The synchronous prefix is wrapped too: a throw there must not reach the
      // fail-closed catch and turn a verdict into a block.
      try {
        const shadowRound = job.variables.round;
        const shadowMeta =
          typeof shadowRound === "number" && Number.isFinite(shadowRound) ? { prKey, round: shadowRound } : { prKey };
        if (app?.data) scheduleConvergeShadow(app.data, shadowMeta, gateInput, result);
      } catch {
        // best-effort: the shadow never gates
      }
    } catch (err) {
      // TRANSIENT READ FAILURE (issue #1183): a rate limit / 5xx / network blip / timeout is not a
      // human decision. Within the retry budget, park on the process's FEEL-driven retry timer (wait
      // for the advertised reset, else bounded backoff) and re-enter this gate; only an exhausted
      // budget — or a PERMANENT failure (non-rate-limit auth, 404, malformed output) — escalates.
      const failure = classifyGithubError(err);
      const attempt = typeof job.variables.transientRetryRound === "number" ? job.variables.transientRetryRound : 0;
      const max = typeof job.variables.transientRetryMax === "number" ? job.variables.transientRetryMax : TRANSIENT_RETRY_MAX;
      // LEGACY-DEFINITION GUARD: only a process definition with the transient-retry gateway arm
      // seeds the `transientRetryCapable` marker. An older in-flight instance has no such arm, so a
      // retry result there would fall to its default (convergence) path — fail CLOSED instead.
      const capable = job.variables.transientRetryCapable === true;
      if (capable && failure.transient && attempt < max) {
        return {
          convergeBlocked: false,
          convergeBlockReason: "",
          convergeAckOnly: false,
          reviewStale: false,
          convergeTransient: true,
          transientRetryDelay: isoSeconds(transientRetryDelaySeconds(failure, attempt)),
          transientRetryRound: attempt + 1,
        };
      }
      // Surface the underlying transport error (issue #1123) so the human sees the REAL cause (e.g.
      // `unknown flag: --slurp` from a too-old gh) rather than only the generic review-thread prompt.
      return {
        convergeBlocked: true,
        convergeBlockReason: transientAwareReason(err, failure, attempt),
        convergeAckOnly: false,
        reviewStale: false,
        convergeTransient: false,
        transientRetryRound: 0,
      };
    }

    if (!result.convergeBlocked && deps.closerLook) {
      // A clean pass ends any closer-look sequence, so a later verdict gets the full sequence again.
      try {
        const clearKey = typeof prKey === "string" && prKey !== "" ? prKey : `${ghRepo}#${ghNumber}`;
        // When this pass exited an assessment wait, the clear commits atomically with the generation
        // finalisation (#1593 review) — an eager delete here could erase a sibling delivery's park.
        if (exited.get(job) === clearKey && deps.advanceGeneration && job.jobKey) deferredClear.add(job);
        else if (await owns(clearKey)) deps.closerLook(app).clear(clearKey);
      } catch {
        // Best-effort.
      }
    }
    return {
      convergeBlocked: result.convergeBlocked,
      convergeBlockReason: result.convergeBlockReason,
      // Signals the bounded agent auto-ack path (#796): a block whose sole cause is recoverable —
      // unacked suppressed advisories AND/OR a lone unresolved `nano-ack:` ack thread (a
      // partially-completed acknowledgement), with NO substantive unresolved thread — re-dispatches
      // the review-round agent before escalating to a human.
      convergeAckOnly: result.ackOnly,
      reviewStale: false,
      // Issue #2051: the head this pass approved ("" = unreadable). `pr.finalize` marks only that head ready.
      ...(result.convergeBlocked ? {} : { convergeGateHead: gateHead }),
      // Only emitted when there IS outstanding feedback; an empty brief is set explicitly so a
      // stale brief from an earlier gate run never lingers into the next round's prompt.
      ...(operatorFeedbackBrief !== "" || deps.readOperatorFeedback ? { operatorFeedbackBrief } : {}),
    };
  };
  return async (job, app) => {
    const out = (await inner(job, app)) ?? undefined;
    const exitKey = exited.get(job);
    if (exitKey !== undefined && deps.advanceGeneration && job.jobKey && !(out && Reflect.get(out, "assessmentPending") === true)) {
      const pik = job.processInstanceKey == null ? null : String(job.processInstanceKey);
      // The pending escalation record commits INSIDE the fenced finalisation transaction (#1593 review).
      const advanced = await deps.advanceGeneration(app, exitKey, pik, String(job.jobKey), deferredClear.has(job), pendingRecord.get(job));
      // Rejected finalisation (#1593 review): a duplicate delivery of THIS job may already have parked
      // its assessment wait (its record carries this job key). Returning our conflicting non-park
      // result would complete the job off the wait while the row stays armed, so replay the committed
      // park instead — every delivery of one job then completes with the same outcome.
      if (advanced === false && deps.closerLook) {
        const store = deps.closerLook(app);
        const state = await serialSection(async () => store.read(exitKey));
        const replayed = replayCloserLook(state, job.jobKey, pik);
        if (replayed) return clearTransientUnlessSet(replayed);
      }
    }
    return clearTransientUnlessSet(out);
  };
}

/** Normalise a gate result: unless it is itself a transient-retry result, explicitly clear the
 * transient-retry state (issue #1183) so it never leaks from an earlier retry. */
export function clearTransientUnlessSet(out: Out | undefined): Out | undefined {
  if (!out || out.convergeTransient === true) return out;
  return { ...out, convergeTransient: false, transientRetryRound: 0 };
}

/** The run's durable lineage root (`pull_requests.root_request_key`), or null when absent/unreadable. */
function readRootRequestKey(data: Parameters<AppJobHandler<In, Out>>[1]["data"], prKey: string): string | null {
  try {
    const row = data.source().db.all<{ root_request_key: string | null }>("SELECT root_request_key FROM pull_requests WHERE pr_key = ?", [prKey])[0];
    return row?.root_request_key ?? null;
  } catch {
    return null;
  }
}

/** Pure: the issues whose auto-accept policy and `nano-scope-in:` lines govern a PR — the lineage root
 *  issue (when it is an issue key) plus every issue the PR text links (closing, `Refs`, `Part of`). */
export function autoAcceptIssueKeys(args: { repo: string; rootRequestKey: string | null; prText: string | null }): Array<{ repo: string; number: number }> {
  const out = new Map<string, { repo: string; number: number }>();
  const root = args.rootRequestKey ? parseIssue(args.rootRequestKey) : null;
  if (root) out.set(`${root.repo.toLowerCase()}#${root.number}`, { repo: root.repo, number: root.number });
  for (const n of args.prText ? parseLinkedIssueNumbers(args.prText, args.repo) : []) {
    // Keep the FIRST spelling seen (the lineage root's, which policy writes used): a linked reference
    // that differs only in case must not replace it, or a case-sensitive policy lookup misses the row.
    const k = `${args.repo.toLowerCase()}#${n}`;
    if (!out.has(k)) out.set(k, { repo: args.repo, number: n });
  }
  return [...out.values()];
}

/** Pure: the PR check state only when it was read for `head` (else null → unreadable, escalate). */
export function checkStateForHead<T extends { headRefOid: string | null }>(state: T | null, head: string): T | null {
  return state !== null && state.headRefOid !== null && state.headRefOid === head ? state : null;
}

/** Fold the canonical declared-required-check evaluation (`requiredChecksVerdict`: presence AND each
 *  check's accepted conclusions) into the failing-check count the classifier gates on. A rollup whose
 *  required checks are not all satisfied (e.g. a SKIPPED/NEUTRAL `build` under a success-only protocol,
 *  or an absent/pending required check) is treated as failing; an unreadable protocol is treated as
 *  unreadable checks (fail closed). Issue #2051: a draft that the repo keeps until review converges has no
 *  full CI yet, so skipped, absent or pending checks are left to the merge gate; a red one still fails. The same
 *  holds for a ready head of such a repo with no CI run yet, when the app starts that run after convergence. */
export function requiredChecksGate<T extends Parameters<typeof requiredChecksVerdict>[0] & { failingCheckNames: string[] } & Pick<PrState, "totalChecks"> & Partial<Pick<PrState, "isDraft" | "postReadyChecks">>>(state: T | null, protocol: MergeProtocol | null): T | null {
  if (state === null || protocol === null) return null;
  if (state.failingChecks !== 0) return state;
  if (keepsDraftUntilConverged(protocol) && state.isDraft === true) return state;
  const gated = mergeGateState(state, protocol);
  const missing = missingPostReadyChecks(state, protocol);
  // A run tied with the ready transition (issue #2063) also needs one more run from the app, in every mode.
  const tied = missing.length > 0 && tiedPostReadyChecks(state, protocol).length === missing.length;
  const awaitsAppRun = keepsDraftUntilConverged(protocol) && (tied || (protocol.freshHeadRun !== "none" && headRunPresenceCount(protocol, state) === 0));
  if (awaitsAppRun && requiredChecksVerdict(gated ?? state, protocol) !== "blocked") return state;
  if (gated === null) return null;
  if (missing.length === 0 && requiredChecksVerdict(gated, protocol) === "pass") return state;
  const names = protocol.requiredChecks.length > 0 ? protocol.requiredChecks.map((c) => c.name) : missing;
  return { ...state, failingChecks: Math.max(1, names.length), failingCheckNames: names };
}

/** Fail-closed read fallback that still lets a TRANSIENT GitHub failure propagate to the gate's
 * bounded retry handler (issue #1183): permanent failures degrade to null as before. */
export function nullUnlessTransient(err: unknown): null {
  if (classifyGithubError(err).transient) throw err;
  return null;
}

/** Whether the closer-look assessor may run for `repo` (PR #1457 review). Reads the merge policy
 * through the SAME strict, uncached {@link loadMergeProtocolOutcome} the auto-accept path uses, so
 * the two can never disagree: a fresh cached policy can no longer re-enable the assessor once the
 * descriptor turned malformed. Unreadable (read failure / non-object JSON) → DISABLED; a parseable
 * object that only fails the strict auto-accept rules → its loose closerLookAssessor setting (human escalation); a confirmed-absent
 * descriptor → the default protocol; a transient failure rethrows (the caller treats it as disabled). */
export async function closerLookAssessorEnabledFor(
  repo: string,
  token: string,
  fetchFile?: (repo: string, path: string, token: string) => Promise<string | null>,
): Promise<boolean> {
  const outcome = await loadMergeProtocolOutcome(repo, token, fetchFile);
  // Only a TRULY unreadable descriptor (read failure / non-object JSON) disables the assessor; a
  // readable object that merely fails the strict auto-accept rules is honoured loosely.
  if (outcome.kind === "unreadable") return outcome.loose ? closerLookAssessorEnabled(outcome.loose) : false;
  return closerLookAssessorEnabled(outcome.kind === "ok" ? outcome.protocol : DEFAULT_MERGE_PROTOCOL);
}

export type AutoAcceptRunner = (
  app: Parameters<AppJobHandler<In, Out>>[1],
  args: {
    prKey: string;
    repo: string;
    prNumber: number;
    head: string;
    round: number | null;
    reviewBody: string;
    /** Compare-and-set fence on the job and head (issue #1139), checked before each effect. */
    stillCurrent?: () => Promise<boolean>;
  },
) => Promise<{
  decision: "accept" | "escalate";
  category: string | null;
  reason: string;
  followUpUrl: string | null;
  /** The merge policy was unreadable/malformed (PR #1457 review): the gate then bypasses the
   *  closer-look assessor and escalates to a human, whatever any cached policy says. */
  protocolUnreadable?: boolean;
} | null>;

/** The production auto-accept runner: resolve the opt-in (per-run policy for the PR or an issue it
 * closes, else the repo's merge-protocol default), read the classifier's inputs from GitHub, then
 * classify + record + (on accept) file the follow-up and post the acceptance. */
export const defaultAutoAccept: AutoAcceptRunner = async (app, args) => {
  const token = process.env.GITHUB_TOKEN ?? "";
  const meta = await fetchPrMeta(args.repo, args.prNumber, token);
  // ONE issue set drives both the policy lookup and the scope-in check: the run's originating issue from
  // durable lineage (`pull_requests.root_request_key`, set for feature runs), plus every issue the PR
  // links — closing refs AND the supported non-closing `Refs #N` / `Part of #N` forms.
  const issueKeys = autoAcceptIssueKeys({
    repo: args.repo,
    rootRequestKey: readRootRequestKey(app.data, args.prKey),
    prText: meta ? `${meta.title ?? ""}\n${meta.body}` : null,
  });
  const runPolicy = readAutoAcceptPolicy(app.data, [args.prKey, ...issueKeys.map((k) => `${k.repo}#${k.number}`)]);
  // The merge policy is read STRICTLY (uncached, no default fallback): a read failure or a missing
  // descriptor yields null, never the empty-requiredChecks default that would pass the check gate.
  const outcome = await loadMergeProtocolOutcome(args.repo, token);
  const protocol = outcome.kind === "ok" ? outcome.protocol : null;
  return autoAcceptWithPolicy(app, args, { token, meta, issueKeys, runPolicy, protocol, ...unreadableFlags(outcome) });
};

/** Derive the fail-closed flags from a strict outcome (PR #1457 review). Auto-accept stays strict:
 *  any `unreadable` outcome whose loose read is missing OR still opts into auto-accept fails closed.
 *  But only a TRULY unreadable descriptor (no loose policy) may bypass the closer-look assessor —
 *  a readable object that merely fails the strict rules keeps the assessor path. */
export function unreadableFlags(outcome: Awaited<ReturnType<typeof loadMergeProtocolOutcome>>): {
  protocolUnreadable: boolean;
  looseReadable: boolean;
} {
  if (outcome.kind !== "unreadable") return { protocolUnreadable: false, looseReadable: false };
  const loose = outcome.loose ?? null;
  return { protocolUnreadable: loose === null || loose.autoAcceptAfterRounds !== undefined, looseReadable: loose !== null };
}

/** Policy-dependent half of {@link defaultAutoAccept}. With no per-run opt-in and no readable merge
 *  policy, auto-accept is simply not configured (null — the normal human-assessment path, no note).
 *  With a per-run opt-in, an unreadable merge policy FAILS CLOSED: it escalates, never auto-accepts. */
export async function autoAcceptWithPolicy(
  app: Parameters<AutoAcceptRunner>[0],
  args: Parameters<AutoAcceptRunner>[1],
  ctx: {
    token: string;
    meta: Awaited<ReturnType<typeof fetchPrMeta>>;
    issueKeys: Array<{ repo: string; number: number }>;
    runPolicy: number | null;
    protocol: MergeProtocol | null;
    /** True when the descriptor exists but could not be read or parsed (issue #1139): the repo-level
     *  opt-in is then UNKNOWN, so the decision fails closed (escalates) even with no per-run opt-in. */
    protocolUnreadable?: boolean;
    /** The descriptor parsed loosely (strict-invalid but readable): never bypass the assessor. */
    looseReadable?: boolean;
  },
  fetchState: typeof fetchPrState = fetchPrState,
  github: AutoAcceptGithub = defaultAutoAcceptGithub(ctx.token),
): ReturnType<AutoAcceptRunner> {
  const { token, meta, issueKeys, runPolicy, protocol } = ctx;
  if (protocol === null) {
    // No per-run threshold and no descriptor (or an unreadable one): nothing opted in, so there is no
    // auto-accept decision to make — returning null never accepts, so this stays closed.
    // An explicitly disabled run (a non-positive threshold) is likewise not opted in.
    const optedInAfter = resolveAutoAcceptAfterRounds(runPolicy, undefined);
    // A confirmed-ABSENT descriptor with no per-run opt-in: nothing is configured. An UNREADABLE one
    // (issue #1139) may hold a repo-level opt-in we cannot see — fail closed: escalate, recorded.
    // An explicit per-run `0` (off) still wins: the run opted out whatever the repo says.
    if (optedInAfter === null && (ctx.protocolUnreadable !== true || runPolicy === 0)) return null;
    const failClosed = {
      decision: "escalate" as const,
      category: "failing-check" as const,
      reason: "the repo's merge policy (required checks) could not be read or is malformed — never auto-accepted (fail closed)",
    };
    // Durably record this fail-closed decision through the common path, under the SAME per-(PR, head)
    // lock applyAutoAccept holds, so an overlapping delivery mid-acceptance can never be overwritten
    // (recordAutoAcceptDecision itself keeps a completed acceptance final).
    return withKeyLock(autoAcceptLockKey(args.prKey, args.head), async () => {
      // A pending acceptance whose comment landed keeps its own review binding (issue #2045). When the
      // comments are unreadable that is unknown, so the row is left as it is; the result escalates anyway.
      const settled = await settleLandedAcceptance(app.data, github, args).then(() => true, () => false);
      if (settled) recordAutoAcceptDecision(app.data, {
        prKey: args.prKey,
        head: args.head,
        round: args.round,
        afterRounds: optedInAfter ?? 0,
        baseBranch: meta?.baseRef ?? null,
        reviewHash: reviewBodyHash(args.reviewBody),
        ...failClosed,
      });
      return { ...failClosed, followUpUrl: null, protocolUnreadable: ctx.protocolUnreadable === true && ctx.looseReadable !== true };
    });
  }
  const afterRounds = resolveAutoAcceptAfterRounds(runPolicy, runPolicy === null ? protocol.autoAcceptAfterRounds : undefined);
  if (afterRounds === null) return null;
  const fetched = await fetchState(args.repo, args.prNumber, token).catch(nullUnlessTransient);
  // The check rollup must belong to the head being accepted: the PR projection's headRefOid can lag a
  // push, so a green rollup for an OLDER head must not authorise this one — treat it as unreadable.
  const state = requiredChecksGate(checkStateForHead(fetched, args.head), protocol);
  const issueTexts: string[] = [];
  // Fail closed: an unreadable PR meta / issue body / comment list means the scope-in terms are
  // unknown, so the classifier must escalate rather than auto-accept.
  let issueTextsUnreadable = meta === null;
  for (const { repo, number: n } of issueKeys) {
    const issue = await fetchIssueBody(repo, n, token).catch(nullUnlessTransient);
    if (issue === null) issueTextsUnreadable = true;
    else issueTexts.push(issue);
    const comments = await listIssueComments(repo, n, token).catch(nullUnlessTransient);
    if (comments === null) issueTextsUnreadable = true;
    for (const c of comments ?? []) if (isTrustedAuthor(c.association, c.login)) issueTexts.push(c.body);
  }
  return applyAutoAccept(app.data, github, {
    prKey: args.prKey,
    repo: args.repo,
    prNumber: args.prNumber,
    head: args.head,
    round: args.round,
    findings: args.reviewBody,
    afterRounds,
    failingChecks: state ? state.failingChecks : null,
    failingCheckNames: state?.failingCheckNames ?? [],
    issueTexts,
    issueTextsUnreadable,
    baseBranch: meta?.baseRef ?? null,
    stillCurrent: args.stillCurrent,
  });
};

/** Production strict ownership fence for authorising an auto-accept (issue #1139): a POSITIVE, live
 *  match only — a missing row, a missing identity on either side, or a terminal run all fail closed. */
export async function ownsRunLive(
  app: { data: Parameters<AppJobHandler<In, Out>>[1]["data"] },
  prKey: string,
  processInstanceKey: string | null,
): Promise<boolean> {
  if (processInstanceKey === null) return false;
  // `derived_status` is a projection, so read through the tracking table (the raw table has no such column).
  const row = await prsTracking(app.data).get(prKey);
  if (!row || row.process_key === null || row.process_key === undefined) return false;
  if (row.derived_status !== null && row.derived_status !== undefined && TERMINAL_STATUSES.includes(row.derived_status)) return false;
  // An orphaned run keeps its old owner key (reconcile does not clear it) but is not live.
  if (row.status === ORPHANED_STATUS || row.derived_status === ORPHANED_STATUS) return false;
  return String(row.process_key) === processInstanceKey;
}

const handler = makeHandler({
  autoAccept: defaultAutoAccept,
  assessor: {
    enabled: async (_app, repo) => closerLookAssessorEnabledFor(repo, process.env.GITHUB_TOKEN ?? ""),
    assessed: (app, prKey, head) => readAssessment(app.data, prKey, head) !== null,
  },
  closerLook: (app) => dbCloserLookStore(app.data),
  ownsRun: async (app, prKey, processInstanceKey) => {
    // Same ownership fence as progress-check's commit: fail open only when either key is absent.
    const owner = (await app.data.table<{ pr_key: string; process_key: string | null }>("pull_requests", "pr_key").get(prKey))?.process_key ?? null;
    return owner === null || processInstanceKey === null || String(owner) === processInstanceKey;
  },
  ownsRunLive: ownsRunLive,
  endAssessmentRow: async (app, prKey, processInstanceKey, waitKey, stamp, record) => {
    // Fence, row exit, key cleanup and record demotion are ONE transaction (#1593 review).
    const held = await endAssessmentWaitRow(app.data, prKey, processInstanceKey, waitKey, stamp, record ? (q) => demoteAssessmentWaitIn(q, prKey, record.parkedJobKey, record.state) : undefined);
    return held && record ? "recorded" : held;
  },
  advanceGeneration: (app, prKey, processInstanceKey, jobKey, clearCloserLook, record) =>
    advanceGeneration(app.data, prKey, processInstanceKey, jobKey, clearCloserLook, record ? (q) => writeCloserLookIn(q, prKey, record) : undefined),
  readThreads: defaultReadThreads,
  resolveThread: (id, repo, number) => resolveReviewThread(repo, number, id, process.env.GITHUB_TOKEN ?? ""),
  readThread: (id) => fetchReviewThreadById(id, process.env.GITHUB_TOKEN ?? ""),
  readReview: defaultReadReview,
  readHeadSha: defaultReadHead,
  readOperatorFeedback: defaultReadOperatorFeedback,
  readConflicting: async (repo, prNumber) => {
    const state = await fetchPrState(repo, prNumber, process.env.GITHUB_TOKEN ?? "");
    return state === null ? null : state.mergeStateStatus === "DIRTY";
  },
  readComments: (repo, prNumber) => listIssueComments(repo, prNumber, process.env.GITHUB_TOKEN ?? ""),
  carry: {
    reader: (repo, prNumber) => githubAssessmentCarryReader(repo, prNumber, process.env.GITHUB_TOKEN ?? ""),
    post: (repo, prNumber, marker) => postAssessmentCarried(repo, prNumber, marker, process.env.GITHUB_TOKEN ?? ""),
  },
  transportProblem: describeGhTransportProblem,
});
export default retryingGithubWorker(handler);
