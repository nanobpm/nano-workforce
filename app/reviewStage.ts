// nano-workforce — The review-polling stage of the poller (review waits, timeouts, re-requests).
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { postAssessmentCarriedStrict } from "./assessmentCarry.ts";
import { classifyClosedObservation, closedPrIsGone, type EvidenceReopen, LIVE_OWNER, observeOpen, readCloseIntent, reopenNwfClosed } from "./closeIntent.ts";
import { afterAssessmentRelease, type CloserLookState, demoteAssessmentWaitIn, isSameAssessmentWait, NEW_HEAD_TRIGGER, ownedAssessmentWait, readCloserLook, retireAssessmentWait, sameHead } from "./closerLook.ts";
import { loadStewardGrants } from "./closerLookSteward.ts";
import { makeDefaultReadHead } from "./currentHead.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { type CopilotReviewState, classifyPrLiveness, fetchBranchHead, fetchLatestCopilotReview, fetchPrHead, fetchPrReviews, fetchPrState, hasCopilotWorkStarted, hasPendingCopilotReviewer, isCopilotReviewInFlight, isNotAPullRequestError, readCopilotReviewState, removeCopilotReviewer, reopenPullRequestWithRetry, requestCopilotReview } from "./github.ts";
import { githubCancelSignal, withGithubCancel } from "./githubTransient.ts";
import { isAssessmentAccepted, type StewardGrants } from "./humanAssessment.ts";
import { type IssueComment, listIssueComments } from "./issuePrLink.ts";
import { parsePr } from "./prParse.ts";
import { type PullRequest, prs, prsTracking } from "./prSubmit.ts";
import { abandonClosedPr, headReviewState, recordTerminationProvenance, releasePrRunLockBestEffort, terminatePrLoop } from "./prTermination.ts";
import { READINESS_READY_MESSAGE } from "./readiness.ts";
import { clearReadinessWait, readinessCorrelationKey, WAIT_KEY_HELD_SQL } from "./readinessWait.ts";
import { wakeOnMerge } from "./readinessWake.ts";
import { recordRebaseDecision } from "./rebaseReviewCarry.ts";
import { ENGINE_TERMINAL_STATES } from "./reconcile.ts";
import { maybeStartRetro } from "./retro.ts";
import { defaultReviewConflictOps, maybeStartConflictRound, type ReviewConflictOps } from "./reviewConflict.ts";
import { isReviewStale, isReviewWaitOpen, REVIEW_RECOVERED_OUTCOME, REVIEW_RECOVERY_UNAVAILABLE_OUTCOME, REVIEW_WAIT_ENDED_OUTCOME, reviewHeadToken } from "./reviewWait.ts";
import { serialSection, serialTx } from "./serialTx.ts";
import { now, REVIEW_NUDGE_MS } from "./serviceConfig.ts";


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

export const readCurrentHead = makeDefaultReadHead({ fetchPrHead, fetchBranchHead });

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
  /** Issue #1914: the Copilot review lifecycle state, named in the escalation question. */
  reviewState?(repo: string, number: number): Promise<CopilotReviewState | null>;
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
    reviewState: (repo, number) => readCopilotReviewState(repo, number, token, Date.now(), { timeoutMs: REVIEW_TIMEOUT_RECONCILE_DEADLINE_MS }),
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
  sampled: { lastReviewId: number; processKey: string | number | null | undefined; waitKey?: string },
  reviewId: number,
): Promise<boolean> {
  const owner = sampled.processKey == null ? null : String(sampled.processKey);
  // Issue #1407 / #1593 review: when the caller sampled the wait's key, the consume only lands while that
  // SAME wait is still armed — a review selected for K1 can never release a replacement wait K2.
  const keyGuard = sampled.waitKey === undefined ? "" : ` AND ${WAIT_KEY_HELD_SQL}`;
  // Serialized on the process-wide write queue (#1593 review): Urban runs a held transaction's awaited
  // callback on the SAME connection, so an unqueued release could land between a park's row write and
  // its key write and release the OLD key's wait. No GitHub I/O happens inside the section.
  const r = await serialSection(() =>
    data.open().exec(
      `UPDATE pull_requests SET last_review_id = ?, status = 'converging', updated_at = ? WHERE pr_key = ? AND status = 'waiting_review' AND COALESCE(last_review_id, 0) = ? AND ((? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ?)${keyGuard}`,
      [reviewId, now(), prKey, sampled.lastReviewId, owner, owner, ...(sampled.waitKey === undefined ? [] : [sampled.waitKey, sampled.waitKey])],
    ),
  );
  return r.changed > 0;
}

export async function reconcileReviewTimeout(
  data: DataLayer,
  prKey: string,
  reads: ReviewTimeoutReads,
  opts: {
    processInstanceKey?: string | number | null;
    deadlineMs?: number;
    canExtend?: boolean;
    nowMs?: () => number;
    /** The job's own `readinessWaitKey` (#1593 review). When set, the reconcile acts ONLY on that wait:
     * a delayed duplicate of an older timeout job finding a newer wait armed is superseded, and the
     * consume/cleanup are guarded on this identity, never on whatever key is armed at read time. */
    waitKey?: string;
  } = {},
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
  const armedKey = await readinessCorrelationKey(data, prKey);
  if (opts.waitKey !== undefined && opts.waitKey !== armedKey) {
    // The key moved between the status read and the key read (#1593 review): the poller may have
    // consumed THIS wait's review (status → converging, key cleared) — recognise that consumption
    // instead of reporting superseded and escalating a review that was already acted on.
    const cur = await prs(data).get(prKey);
    if (cur && !superseded(cur.process_key) && cur.status === "converging" && (await readinessCorrelationKey(data, prKey)) === prKey)
      return { reviewFound: true, reviewPending: false, detail: "review consumed by the poller during reconcile" };
    return none("superseded: a newer readiness wait is armed");
  }
  const sampled = { lastReviewId: pr.last_review_id ?? 0, processKey: pr.process_key, waitKey: opts.waitKey ?? armedKey };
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
    // A re-park may have armed a replacement wait (e.g. an assessment wait) under the same owner during
    // the reads: this stale timeout must not act (e.g. re-request a review the new wait avoids).
    if ((await readinessCorrelationKey(data, prKey)) !== sampled.waitKey) return none("superseded: a newer readiness wait is armed");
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
        // The wait is released through the timer arm (issue #1407): its key is spent.
        await clearReadinessWait(data, prKey, sampled.waitKey);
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
    // Issue #1914: name the Copilot review state in the escalation question (stuck pending vs died).
    // Read BEFORE the final ownership recheck: no network await may follow it (a review consumed or a
    // wait re-armed during this read must not yield a stale verdict).
    const reviewState = reads.reviewState ? await bounded(reads.reviewState(repo, number)).catch(() => null) : undefined;
    const finalHeld = await recheck();
    if (finalHeld !== "held") return finalHeld;
    const stateNote = reviewState === undefined ? "" : `; ${describeCopilotReviewState(reviewState)}`;
    return none(`${pending === true ? "Copilot review in flight" : "no fresh review"}${stateNote}`, pending === true);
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
  opts: { concurrency?: number; log?: (line: string) => void; perPrDeadlineMs?: number; conflictOps?: ReviewConflictOps } = {},
): Promise<void> {
  if (reviewPassInFlight) return;
  const conflictOps = opts.conflictOps ?? defaultReviewConflictOps(token);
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
        const attempt = withGithubCancel(cancel.signal, () => pollReviewWait(data, engine, pr, token, conflictOps)).finally(() =>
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
async function pollReviewWait(data: DataLayer, engine: EngineClient, pr: PullRequest, token: string, conflictOps: ReviewConflictOps): Promise<"ok" | "no-transport"> {
  const { repo, number, pr_key: prKey } = pr;
  const lastId = pr.last_review_id ?? 0;
  try {
    // Issue #1407 / #1593 review: sample the armed wait's key WITH the wait snapshot (`pr`), before any
    // async GitHub read — every release below is guarded atomically against this key, so a re-park that
    // arms a replacement wait meanwhile can never be released (or cleared) by this attempt.
    const waitKey = await readinessCorrelationKey(data, prKey);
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
      const trigger = await assessmentTrigger(repo, number, token, assessment.head, {
        // Bound to the current review (issue #1994), as in the gate: a stale assessor accept must not keep
        // waking a gate that rejects it. No readable review ⇒ no assessor grant.
        readGrants: async () => {
          const review = await fetchLatestCopilotReview(repo, number, token).catch(() => null);
          return loadStewardGrants(data, prKey, review === null ? null : { reviewBody: review.body });
        },
      });
      // Fence the release to the wait we sampled: re-read after the async GitHub reads, and also
      // require the PR row to still be parked (a gate re-entry flips it to converging / re-parks it).
      if (attemptCancelled()) return "ok";
      if (trigger !== null && !(await assessmentWaitHeld(data, prKey, assessment, pr.waiting_since))) {
        console.log(`[poller] assessment ${trigger} for ${prKey} superseded by a gate re-entry -> not released`);
        return "ok";
      }
      if (trigger !== null) {
        // ONE conditional write: release only while the row is still parked by the sampled owner on the
        // sampled wait key. Losing it means a re-park replaced the wait -> publish nothing.
        const owner = pr.process_key == null ? null : String(pr.process_key);
        // Queued like every park transaction (#1593 review) so it can never interleave inside one.
        // The fenced release AND the conditional demotion commit in ONE transaction (#1593 review): the
        // demotion only rewrites the record still parked by the sampled job, so a concurrent re-park's
        // newer 'awaiting' record can never be overwritten by this (older) release.
        const demoted = afterAssessmentRelease(assessment, trigger);
        const released = await serialTx(data.open(), async (q) => {
          const r = await q.exec(
            `UPDATE pull_requests SET status = 'converging', updated_at = ? WHERE pr_key = ? AND status = 'waiting_review' AND ((? IS NULL AND process_key IS NULL) OR CAST(process_key AS TEXT) = ?) AND ${WAIT_KEY_HELD_SQL}`,
            [now(), prKey, owner, owner, waitKey, waitKey],
          );
          if (r.changed > 0 && demoted !== null) await demoteAssessmentWaitIn(q, prKey, assessment.jobKey, demoted);
          return r;
        });
        if (released.changed === 0) {
          console.log(`[poller] assessment ${trigger} for ${prKey} lost its wait to a re-park -> not released`);
          return "ok";
        }
        // Correlate on the armed per-wait key (issue #1407), sampled before the release write.
        await engine.publishMessage({ name: READINESS_READY_MESSAGE, correlationKey: waitKey, variables: { ready: true, detail: trigger } });
        await clearReadinessWait(data, prKey, waitKey);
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
      // Issue #2014: a confirmed conflict blocks the review, so resolve it first (one round per head).
      if ((await maybeStartConflictRound(data, engine, pr, waitKey, conflictOps, { cancelled: attemptCancelled })) !== "none") return "ok";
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
      if ((await maybeStartConflictRound(data, engine, pr, waitKey, conflictOps, { cancelled: attemptCancelled })) !== "none") return "ok";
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
    // The consume is guarded on the wait key sampled with `pr` (issue #1407): a review selected against
    // this wait's cutoff can never release a replacement wait armed after the sample.
    if (!(await consumeReview(data, prKey, { lastReviewId: lastId, processKey: pr.process_key, waitKey }, fresh.id))) {
      console.log(`[poller] review ${fresh.id} for ${prKey} consumed concurrently -> not republished`);
      return "ok";
    }
    await engine.publishMessage({
      name: READINESS_READY_MESSAGE,
      correlationKey: waitKey,
      // The canonical readiness-signal payload (`ReadinessReady` shape): the gate only needs to
      // know the probe went green. The fresh review's id/state is bookkept above on the PR row,
      // not carried on the message — the convergence-loop consumes only the round increment.
      variables: { ready: true, detail: `review ${fresh.id} (${fresh.state})` },
    });
    await clearReadinessWait(data, prKey, waitKey);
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
export const FINALIZED_BASE_STATUSES: readonly string[] = ["merged", "abandoned"];

/** The parked states {@link retireTerminalReviewWait} retires a loop from. */
export type ParkedOn = "review-wait" | "incident" | "queued-job";

const PARKED_TEXT: Readonly<Record<ParkedOn, { reason: string; while: string; closed: string }>> = {
  "review-wait": {
    reason: "review wait",
    while: "waiting for review",
    closed: "PR was closed on GitHub while awaiting review — retiring the convergence loop",
  },
  incident: {
    reason: "incident",
    while: "on an incident",
    closed: "PR was closed on GitHub while its loop was parked on an incident — retiring the convergence loop",
  },
  "queued-job": {
    reason: "queued agent job",
    while: "an agent job was queued",
    closed: "PR was closed on GitHub while an agent job was queued — retiring the loop",
  },
};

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
  /** Which parked state is being retired — the review wait (#927), an incident (#1023) or a queued agent job (#2089). */
  parkedOn: ParkedOn = "review-wait",
  reopen: EvidenceReopen = (r, n, closedSinceMs, closedEventId, stillOwns) =>
    reopenPullRequestWithRetry(r, n, { closedSinceMs, ...(closedEventId !== undefined ? { closedEventId } : {}), ...(stillOwns ? { stillOwns } : {}) }),
  /** Re-checked after every GitHub read, just before the cancel; `false` leaves the run alone (#2089). */
  stillParked: () => Promise<boolean> = async () => true,
): Promise<boolean | null> {
  const st = await fetchPrState(pr.repo, pr.number, token).catch(() => null);
  const liveness = classifyPrLiveness(st);
  // Issue #1782: a run parked in review or on an incident is outside the merge-wait scans, so its PR's
  // close+reopen intent is reconciled here too. An OPEN read settles a confirmed close (the nudge ran)
  // or a stale request; a CLOSED read of a PR nwf closed reopens it instead of retiring the run.
  if (liveness === "open") {
    // An unsettled observation (`in-flight`, incl. a recheck that no longer reads OPEN) is not a
    // confirmed OPEN (PR #1791 review): wait for reconciliation instead of processing reviews.
    const obs = await observeOpen(data, pr.pr_key, async () => classifyPrLiveness(await fetchPrState(pr.repo, pr.number, token, { fresh: true })) === "open");
    return obs.kind === "in-flight" ? null : false;
  }
  if (liveness !== "merged" && liveness !== "closed") return false;
  if (liveness === "closed") {
    const intent = await readCloseIntent(data, pr.pr_key);
    const kind = classifyClosedObservation(intent);
    // Only a LIVE owner gets its PR reopened (PR #1791 review), exactly as `advanceIfTerminalOutOfBand`
    // checks: a cancelled run can leave the base row at `waiting_review` while the tracking view already
    // reads it terminal, and reopening its PR would resurrect a PR nobody is driving. Read fresh.
    const owner = intent !== null && kind === "reopen" ? await prsTracking(data).get(pr.pr_key) : null;
    const ownerLive = owner != null && !TERMINAL_STATUSES.includes(owner.derived_status);
    if (intent !== null && kind === "reopen" && ownerLive && (await reopenNwfClosed(data, intent, reopen, pr.repo, Number(pr.number), LIVE_OWNER))) {
      console.log(`[poller] reopened nwf-closed PR while ${PARKED_TEXT[parkedOn].while} -> ${pr.pr_key}`);
      // Handled but unfinished (PR #1791 review): this pass read the PR CLOSED, so no review is consumed
      // or requested on it; the next pass sees it open.
      return null;
    }
    if (kind !== "none") {
      // nwf closed (or may have closed) this PR: never retire the run as a human close, and never process
      // reviews (`null` stops the review wait) while it is still CLOSED. Retry next pass.
      console.warn(`[poller] closed PR has a pending nwf close intent (${intent?.state}); not retiring -> ${pr.pr_key}`);
      return null;
    }
    // No intent: re-confirm CLOSED with a fresh read (PR #1791 review) — recovery may have reopened the PR
    // and settled its intent since the read above. Open/unreadable never authorises retirement.
    const gone = await closedPrIsGone(data, pr.pr_key, async () => classifyPrLiveness(await fetchPrState(pr.repo, pr.number, token, { fresh: true })) === "closed", pr.process_key == null ? null : String(pr.process_key)).catch(() => false);
    // Not gone is NOT open (PR #1791 review): an intent may have appeared or the re-read failed — wait.
    if (!gone) return null;
  }
  if (!(await stillParked())) return null;
  if (pr.process_key != null) {
    const key = String(pr.process_key);
    const reason = `${PARKED_TEXT[parkedOn].reason}${RETIRE_REASON_MARK}${liveness} out-of-band`;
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
        console.error(`[poller] ${pr.pr_key}: retire ${PARKED_TEXT[parkedOn].reason} instance ${key} failed, retrying next pass: ${err}`);
        return null;
      }
    }
  }
  if (liveness === "merged") {
    const ts = now();
    await prs(data).update(pr.pr_key, { status: "merged", merged_at: pr.merged_at ?? ts, updated_at: ts });
    // The retired loop never reaches a lock-release task: free the PR run's repo lock (and any parent
    // hold retained for it) here, exactly as `pr.mark-merged` does (issue #1316 review).
    await releasePrRunLockBestEffort(data, engine, pr.pr_key, "retireTerminalReviewWait");
    // Issue #1808: an out-of-band merge never reaches `pr.mark-merged`, so wake the runs blocked on
    // this PR (or the issues it closes) here too — the same canonical helper. Best-effort.
    await wakeOnMerge(data, engine, pr.pr_key);
    // Reuse the merged-completion side effect `pr.mark-merged`/`pr.finalize` run: an externally
    // merged PR may be its plan's last to settle, so its automatic retrospective must still start.
    // `maybeStartRetro` is best-effort and never throws.
    await maybeStartRetro(data, engine, pr.pr_key);
  } else {
    // OWNER-bound (PR #1791 review): the instance cancelled above is the sampled owner; a resubmission
    // that replaced it while the cancel was awaited is a live run whose row and tasks must stay untouched.
    const abandoned = await abandonClosedPr(
      data,
      pr.pr_key,
      PARKED_TEXT[parkedOn].closed,
      // An explicit `null` expectation for an ownerless sample (PR #1791 review): an owner enrolled since
      // the sample invalidates this stale retirement instead of being abandoned by it.
      { expectedOwner: pr.process_key == null ? null : String(pr.process_key) },
    );
    if (!abandoned) {
      console.log(`[poller] ${pr.pr_key}: superseded while retiring its closed loop — the replacement run is left live`);
      return true;
    }
  }
  console.log(`[poller] ${liveness} while ${PARKED_TEXT[parkedOn].while} -> retired loop ${pr.pr_key}`);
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
  /** Issue #1914: stuck-review recovery + conflict reads. Absent → the nudge skips both. */
  stuck?: StuckReviewOps & { head(repo: string, number: number): Promise<string | null> };
}

/** Bound on each GitHub call of a review nudge (issue #1470): a hung request must not stall the poller. */
export const REVIEW_NUDGE_CALL_TIMEOUT_MS = 60_000;

function defaultReviewNudgeOps(token: string): ReviewNudgeOps {
  return {
    hasPending: (repo, n) => hasPendingCopilotReviewer(repo, n, token, { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS }),
    inFlight: (repo, n) => isCopilotReviewInFlight(repo, n, token, { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS }),
    request: (repo, n) => requestCopilotReview(repo, n, token, { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS }),
    stuck: { ...defaultStuckReviewOps(token), head: (repo, n) => readCurrentHead(repo, n, token) },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Issue #1470: did a `"requested"` Copilot review request actually REGISTER (a pending reviewer, or
 *  Copilot already running)? An unreadable verify counts as NOT registered. The ONE check shared by the
 *  review nudge and the cap reconcile (r4993854552). */
export async function reviewRequestRegistered(
  ops: Pick<ReviewNudgeOps, "hasPending" | "inFlight">,
  repo: string,
  number: number,
  callTimeoutMs: number = REVIEW_NUDGE_CALL_TIMEOUT_MS,
): Promise<boolean> {
  const [p, f] = await Promise.all([
    withTimeout(ops.hasPending(repo, number), callTimeoutMs, "pending-reviewer read").catch(() => null),
    withTimeout(ops.inFlight(repo, number), callTimeoutMs, "in-flight read").catch(() => null),
  ]);
  return p === true || f === true;
}

export async function maybeRerequestReview(
  data: DataLayer,
  pr: PullRequest,
  token: string,
  ops: ReviewNudgeOps = defaultReviewNudgeOps(token),
  callTimeoutMs: number = REVIEW_NUDGE_CALL_TIMEOUT_MS,
  nowMs: number = Date.now(),
): Promise<void> {
  const since = pr.last_nudge_at ? Date.parse(pr.last_nudge_at) : 0;
  if (Number.isFinite(since) && nowMs - since < REVIEW_NUDGE_MS) return; // within cooldown
  try {
    if (ops.stuck) {
      // Issue #1914: a request that never started (e.g. asked while the PR had conflicts) or a review
      // that started and died is withdrawn and asked again; a second plain POST is a no-op on GitHub.
      const stuck = ops.stuck;
      const head = await withTimeout(stuck.head(pr.repo, pr.number), callTimeoutMs, "head read").catch(() => null);
      const r = await recoverStuckCopilotReview(data, pr.pr_key, pr.repo, pr.number, head, stuck, nowMs);
      const what = describeCopilotReviewState(r.state);
      if (r.action === "retried" || r.action === "unavailable") {
        await prs(data).update(pr.pr_key, { last_nudge_at: now() });
        console.log(`[poller] ${what} -> withdrew and re-requested Copilot review (${r.action}) on ${pr.pr_key}`);
        return;
      }
      if (r.action === "failed" || r.action === "unknown" || r.action === "unregistered") {
        // A failed withdrawal, an unreadable timeline/conflict check, or a replacement request that did
        // not register: never fall through to a plain POST (it would bypass the recovery safeguards), and
        // leave the cooldown unspent so the next pass re-checks.
        console.warn(`[poller] ${what} on ${pr.pr_key}; stuck-review recovery ${r.action} — retrying next pass`);
        return;
      }
      if (r.action === "capped") {
        await prs(data).update(pr.pr_key, { last_nudge_at: now() });
        console.warn(`[poller] ${what} on ${pr.pr_key}; recovery cap reached for this head — leaving it to the review-wait escalation`);
        return;
      }
      if (r.state?.kind === "running") {
        // GitHub empties `requested_reviewers` once Copilot starts: a fresh ask would duplicate it.
        await prs(data).update(pr.pr_key, { last_nudge_at: now() });
        return;
      }
      if (r.action === "conflicted" || (await stuck.conflicted(pr.repo, pr.number).catch(() => null)) === true) {
        // Copilot does not review a conflicted PR: asking now would not count. Resolve the conflict first.
        console.warn(`[poller] ${pr.pr_key} has merge conflicts — not requesting a Copilot review until they are resolved`);
        return;
      }
    }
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
      if (!(await reviewRequestRegistered(ops, pr.repo, pr.number, callTimeoutMs))) {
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

/** Issue #1914: at most this many withdraw-and-re-request recoveries per head; past it the stage
 *  escalates as before (the review-wait timeout / merge-stage escalation). */
export const COPILOT_REVIEW_RECOVERIES_PER_HEAD = 2;

/** GitHub operations {@link recoverStuckCopilotReview} needs — injectable so tests never touch the network. */
export interface StuckReviewOps {
  readState(repo: string, number: number, nowMs: number): Promise<CopilotReviewState | null>;
  /** Does the PR currently have merge conflicts? Copilot does not review a conflicted PR. */
  conflicted(repo: string, number: number): Promise<boolean | null>;
  /** `"removed"` on success; `null`/throw = the withdrawal failed and recovery must stop. */
  withdraw(repo: string, number: number): Promise<"removed" | null>;
  request(repo: string, number: number): Promise<"requested" | "unavailable" | null>;
  /** Did the replacement request REGISTER (pending reviewer or running review)? Unreadable = false. */
  registered(repo: string, number: number): Promise<boolean>;
}

export function defaultStuckReviewOps(token: string): StuckReviewOps {
  const opts = { timeoutMs: REVIEW_NUDGE_CALL_TIMEOUT_MS };
  return {
    readState: (repo, n, nowMs) => readCopilotReviewState(repo, n, token, nowMs, opts),
    conflicted: async (repo, n) => {
      const st = await fetchPrState(repo, n, token, { fresh: true });
      return st === null ? null : /^dirty$/i.test(st.mergeStateStatus);
    },
    withdraw: (repo, n) => removeCopilotReviewer(repo, n, token),
    request: (repo, n) => requestCopilotReview(repo, n, token, opts),
    registered: (repo, n) =>
      reviewRequestRegistered(
        {
          hasPending: (r, num) => hasPendingCopilotReviewer(r, num, token, opts),
          inFlight: (r, num) => isCopilotReviewInFlight(r, num, token, opts),
        },
        repo,
        n,
      ),
  };
}

export { REVIEW_RECOVERED_OUTCOME, REVIEW_RECOVERY_UNAVAILABLE_OUTCOME };

export type StuckReviewAction = "none" | "unknown" | "conflicted" | "capped" | "retried" | "unavailable" | "failed" | "unregistered";

/** Human-readable name of a stuck state, for logs, audit rows and escalation questions. */
export function describeCopilotReviewState(state: CopilotReviewState | null): string {
  if (state === null) return "unknown (timeline unreadable)";
  switch (state.kind) {
    case "idle":
      return "no Copilot review requested or running";
    case "pending":
      return "Copilot review requested, not started yet";
    case "stuck-pending":
      return `Copilot review requested at ${new Date(state.sinceMs).toISOString()} but never started`;
    case "running":
      return `Copilot review running since ${new Date(state.sinceMs).toISOString()}`;
    case "dead":
      return `Copilot review started at ${new Date(state.sinceMs).toISOString()} and never posted a review`;
  }
}

/** Issue #1914: the ONE stuck-review recovery shared by the convergence stage
 * ({@link maybeRerequestReview}) and the merge stage ({@link ensureHeadReviewRequested}).
 *
 * Reads the timeline ({@link classifyCopilotReview}); when the request is `stuck-pending` (asked, never
 * started past the start window — whoever asked, for whatever head, even while the PR was conflicted) or
 * `dead` (started past the dead-after limit, never reviewed), it withdraws Copilot and requests again.
 * A conflicted PR is never asked (Copilot does not review it, so the ask would not count): the conflict
 * must be resolved first. Recoveries are capped per head via {@link REVIEW_RECOVERED_OUTCOME} audit rows;
 * past the cap it reports `capped` and leaves escalation to the stage. */
export async function recoverStuckCopilotReview(
  data: DataLayer,
  prKey: string,
  repo: string,
  number: number,
  head: string | null,
  ops: StuckReviewOps,
  nowMs: number,
): Promise<{ action: StuckReviewAction; state: CopilotReviewState | null }> {
  const state = await ops.readState(repo, number, nowMs).catch(() => null);
  if (state === null) return { action: "unknown", state };
  if (state.kind !== "stuck-pending" && state.kind !== "dead") return { action: "none", state };
  const conflicted = await ops.conflicted(repo, number).catch(() => null);
  if (conflicted === null) return { action: "unknown", state };
  if (conflicted) return { action: "conflicted", state };
  const audit = data.table("merges", "id");
  const marker = head ? reviewHeadToken(head) : null;
  const prior = [
    ...(await audit.find({ pr_key: prKey, outcome: REVIEW_RECOVERED_OUTCOME })),
    ...(await audit.find({ pr_key: prKey, outcome: REVIEW_RECOVERY_UNAVAILABLE_OUTCOME })),
  ].filter(
    (r) => marker === null || (typeof r.detail === "string" && r.detail.includes(marker)),
  );
  if (prior.length >= COPILOT_REVIEW_RECOVERIES_PER_HEAD) return { action: "capped", state };
  // A failed withdrawal leaves the stuck request in place: a POST would be a no-op on GitHub, so stop
  // before asking again or spending the recovery budget.
  const withdrawn = await ops.withdraw(repo, number).catch(() => null);
  if (withdrawn !== "removed") return { action: "failed", state };
  const res = await ops.request(repo, number).catch(() => null);
  if (res === null) return { action: "failed", state };
  // Verify the replacement registered (issue #1470's check) before counting it as a recovery: an
  // unregistered ask is still recorded (so the per-head cap bounds repeats) but under the NON-wait
  // outcome, and reported as `unregistered` so callers never spend the cooldown on it.
  const registered = res === "requested" ? await ops.registered(repo, number).catch(() => false) : false;
  const action: StuckReviewAction = res === "unavailable" ? "unavailable" : registered ? "retried" : "unregistered";
  // Serialised through the process-wide queue: an autocommitted insert must never join (and be rolled
  // back with) another handler's suspended transaction — the GitHub I/O above stays outside it.
  await serialSection(() =>
    audit.insert({
      pr_key: prKey,
      outcome: action === "retried" ? REVIEW_RECOVERED_OUTCOME : REVIEW_RECOVERY_UNAVAILABLE_OUTCOME,
      method: "review-request",
      detail: `poller withdrew and re-requested a ${state.kind} Copilot review (${describeCopilotReviewState(state)}) -> ${res}${action === "unregistered" ? " (unregistered)" : ""}${marker ? ` ${marker}` : ""}`,
      at: new Date(nowMs).toISOString(),
    }),
  );
  return { action, state };
}

/** Is a dependency PR merged? Prefer our own tracked row (cheap, authoritative once we've
 * merged it); otherwise ask GitHub whether that PR has merged (it may be an untracked PR, or
 * one merged out-of-band). A transport failure surfaces as "not merged yet" (caller retries). */
export async function isDepMerged(data: DataLayer, depKey: string, token: string, signal?: AbortSignal): Promise<boolean> {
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
  stuckOps?: StuckReviewOps,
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
  // Issue #1914: the shared stuck-review recovery — a request (ours, adopted, or made for an older head
  // or while the PR was conflicted) that the timeline proves never started, or a review that started
  // and died, is withdrawn and re-requested, capped per head.
  const recovery = await recoverStuckCopilotReview(data, prKey, repo, number, head, stuckOps ?? defaultStuckReviewOps(token), nowMs);
  if (recovery.action === "retried" || recovery.action === "unavailable") {
    console.log(`[poll] ${describeCopilotReviewState(recovery.state)} -> withdrew and re-requested Copilot review on ${prKey}`);
    return recovery.action;
  }
  if (
    recovery.action === "conflicted" ||
    recovery.action === "capped" ||
    recovery.action === "failed" ||
    recovery.action === "unknown" ||
    recovery.action === "unregistered"
  ) {
    console.warn(`[poll] ${describeCopilotReviewState(recovery.state)} on ${prKey} (${recovery.action}) — not re-requesting`);
    return "skipped";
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
    // Issue #1914: the shared classifier is authoritative — a request still inside its start window
    // (e.g. a replacement the recovery just issued) or a running review is never withdrawn here.
    if (recovery.state === null || recovery.state.kind === "pending" || recovery.state.kind === "running") return "skipped";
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
  // The in-flight reading is the recovery's own timeline classification (issue #1914), on the caller's clock.
  const pending = await hasPendingCopilotReviewer(repo, number, token).catch(() => null);
  const inFlight = recovery.state === null ? null : recovery.state.kind === "running";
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
