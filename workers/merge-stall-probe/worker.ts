// pr.merge-stall-probe — the mergeable-wait timer fired: the in-process poller never published
// `merge-ready` within `mergeableWaitTimeout` (it died across a redeploy, errored on this PR, or
// skipped the verdict), so the instance would otherwise sit wedged at `waiting_merge` forever with
// no timeout and no escalation (issue #636). This is the bounded-wait backstop: re-derive
// ground-truth mergeability directly from GitHub — reusing the poller's own classifier
// (`classifyMergeability` over a fresh `fetchPrState`, protocol-aware via `loadMergeProtocol`) — and
// emit `mergeState` so the *existing* `gw-mergeable` routes the token to the correct arm:
//   • ready    → attempt-merge
//   • conflict → rebase arm
//   • blocked  → CI-fix arm
//   • waiting (GitHub still computing) → bounded re-poll (`wait-mergeable-repoll`), NOT a terminal
//     escalation (#774); it only escalates once the shared `mergeStallMax` budget is exhausted
//   • draft → not-landable escalation
//   • unclassified/default → auto-rebase (`gw-rebase`, the `gw-mergeable` default arm)
// The timer only guarantees the remediation machinery is ENTERED when the poller is dead; every
// downstream arm is the same one the live poller feeds. A bounded `mergeStallRounds` counter
// (incremented by this task's output mapping, capped by `mergeStallMax`) stops the probe from
// re-arming forever: once exhausted, `gw-merge-stall` routes to human escalation instead.
import type { AppJobHandler, DataLayer, EngineClient } from "@nanobpm/urban";
import { isBehindBaseUpdatePending } from "../../app/behindBaseRemedy.ts";
import { keepsDraftUntilConverged } from "../../app/draftUntilConverged.ts";
import { classifyMergeability, classifyPrLiveness, fetchPrState, type GithubRequiredCheck, type Mergeability, outstandingRequiredChecks, type PrState, withoutNonRequiredCancelled } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { DEFAULT_CHECKS_PENDING_TIMEOUT } from "../../app/mergeableWait.ts";
import { MANUAL_DEQUEUE_STATE, replayableSkewRoute, routedMergeState, routedRow } from "../../app/mergeGroupSkew.ts";
import { loadMergeProtocolChecked, type MergeProtocol, withGithubRequiredChecks } from "../../app/mergeProtocol.ts";
import { mergeLaneDecisionForPr, parseTogglePending, trackConflictHotspot } from "../../app/mergeStage.ts";
import { claimMergeWorkLock, commitMergeWork } from "../../app/repoLockStore.ts";
import { isoDurationToMs } from "../../app/reviewWait.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`MergeStallProbeIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.merge-stall-probe"];

interface Out extends Record<string, unknown> {
  // Mirrors the poller's `merge-ready {mergeState}` payload so the existing `gw-mergeable` FEEL
  // routes it. `waiting` (GitHub still computing / no verdict) is surfaced verbatim; `gw-mergeable`
  // routes it to a bounded re-poll (`wait-mergeable-repoll`, #774) — re-probing until the verdict
  // settles or the shared `mergeStallMax` budget is exhausted, at which point it escalates to a
  // human. This backstops a dead poller without wedging a PR GitHub is merely slow to settle.
  mergeState: string;
  failingChecks: number;
  failingChecksList: string;
  // The unresolved-review-thread count behind a `review-threads` verdict (issue #921), mirrored
  // into the escalation question so a human sees exactly what blocks the merge. `-1` = unprobed.
  reviewThreads: number;
  // The pending-check count (PR #922 review): zero failing checks does not mean checks are green —
  // a queued/running check leaves the BLOCKED cause undetermined, so the stall-escalation question
  // gates its "required review approval" wording on this being 0 too (never claims a verified
  // blocker off a half-settled rollup).
  pendingChecks: number;
  updatePending: boolean;
  // Issue #1215 — per-head stall accounting. `stallRoundsNext` becomes `mergeStallRounds` (reset on a
  // head change; NOT incremented while checks are merely pending inside `checksPendingTimeout`).
  stallRoundsNext: number;
  stallHead: string | null;
  checksPendingSince: string | null;
  /** Checks are pending on this head and still within the time budget — keep re-polling. */
  pendingHold: boolean;
  /** Checks stayed pending past the budget — escalate naming them. */
  pendingTimedOut: boolean;
  pendingChecksList: string;
  pendingMinutes: number;
}

/** Injectable GitHub readers (tests stub them); the default export binds the real ones. */
export interface StallProbeDeps {
  readState: (repo: string, prNumber: number, token: string) => Promise<PrState | null>;
  readProtocol: (repo: string, token: string) => Promise<MergeProtocol | null>;
  /** Issue #951 review: is an accepted (async) update-branch still holding this head? While it is,
   * the old head's stale check failures must NOT classify as `blocked` (which would start fix-ci /
   * escalate) — the branch update is in flight and will move the head. Bounded by the remedy's own
   * window, so a never-applied update stops holding. */
  isUpdatePending: (repo: string, prNumber: number, headOid: string) => boolean;
  /** Wall clock (ms) — injectable so tests drive the pending-checks budget with a fake clock. */
  now: () => number;
  /** Take back a parked repo-lock hold (issue #1316 review); false while it still waits. Optional so
   *  GitHub-only tests need not stub it. */
  reacquireLock?: (data: DataLayer, engine: EngineClient | null, prKey: string, processKey?: string | null) => Promise<boolean>;
  /** Commit to merge work for a work verdict (issue #1364 review): re-checks stage, lane and lock under
   *  the repo mutex and records the claim (`waiting_merge` → `merging`). False → keep waiting. Optional
   *  so GitHub-only tests need not stub it. */
  commitWork?: (data: DataLayer, engine: EngineClient | null, prKey: string, mergeState: string, processKey?: string | null) => Promise<boolean>;
  /** Issue #1498 (PR #1506 review): record a conflict episode for the hot-spot tracker. The probe can
   * route a conflict straight to rebase without another poller `waiting_merge` scan, so it must feed the
   * SAME idempotent recorder the poller uses. Fire-and-forget; never affects routing. */
  recordConflict: (data: Parameters<typeof trackConflictHotspot>[0], repo: string, prNumber: number, headSha: string, token: string) => void;
}

/** Verdicts whose `gw-mergeable` arm runs merge work under the repo lock (merge, CI-fix, rebase). */
const WORK_VERDICTS: ReadonlySet<string> = new Set(["ready", "blocked", "conflict"]);

/** Per-head stall accounting carried across probes in process variables (issue #1215). */
export interface StallAccount {
  stallRoundsNext: number;
  stallHead: string | null;
  checksPendingSince: string | null;
  pendingHold: boolean;
  pendingTimedOut: boolean;
  pendingChecksList: string;
  pendingMinutes: number;
}

/**
 * Pure accounting of one probe (issue #1215). A head change resets the stall budget and the
 * pending-checks clock. A `waiting` verdict with checks still pending is bounded by TIME
 * (`timeout`, measured from the first probe that saw this head's checks pending) and is never
 * charged to `mergeStallRounds`; once the time budget is spent the round counter is forced past
 * `mergeStallMax` so `gw-merge-stall` escalates. Every other probe charges one stall round.
 */
export function accountStall(a: {
  rounds: number;
  max: number;
  prevHead: string | null;
  prevPendingSince: string | null;
  head: string | null;
  mergeState: string;
  pendingNames: string[];
  timeout: string;
  nowMs: number;
  /** The GitHub read failed: no head was observed, so the pending clock is preserved, not reset. */
  unreadable?: boolean;
  /**
   * A bounded external wait (e.g. waiting to take back a parked repo-lock hold) that must NOT spend
   * the stall budget: the round count is carried unchanged (reset only on a head change), so the
   * first real verdict after the wait still gets the full remediation budget.
   */
  budgetHold?: boolean;
}): StallAccount {
  const headMoved = a.head !== null && a.head !== "" && a.head !== a.prevHead;
  const baseRounds = headMoved ? 0 : a.rounds;
  const stallHead = a.head !== null && a.head !== "" ? a.head : a.prevHead;
  const sinceRaw = headMoved ? null : a.prevPendingSince;
  const idle = { pendingHold: false, pendingTimedOut: false, pendingChecksList: "", pendingMinutes: 0 };
  if (a.budgetHold === true) {
    return { stallRoundsNext: baseRounds, stallHead, checksPendingSince: sinceRaw, ...idle };
  }
  if (a.mergeState !== "waiting" || a.pendingNames.length === 0) {
    // An unreadable probe observed nothing — keep the pending clock so a transient read failure
    // can't grant a fresh pending budget (PR #1219 review).
    const keepSince = a.unreadable === true ? sinceRaw : null;
    return { stallRoundsNext: baseRounds + 1, stallHead, checksPendingSince: keepSince, ...idle };
  }
  const parsed = sinceRaw === null ? Number.NaN : Date.parse(sinceRaw);
  const sinceMs = Number.isFinite(parsed) ? parsed : a.nowMs;
  const elapsed = Math.max(0, a.nowMs - sinceMs);
  const budget = isoDurationToMs(a.timeout, DEFAULT_CHECKS_PENDING_TIMEOUT);
  const timedOut = elapsed >= budget;
  return {
    stallRoundsNext: timedOut ? Math.max(a.max, baseRounds) + 1 : baseRounds,
    stallHead,
    checksPendingSince: new Date(sinceMs).toISOString(),
    pendingHold: !timedOut,
    pendingTimedOut: timedOut,
    pendingChecksList: a.pendingNames.join(", "),
    pendingMinutes: Math.floor(elapsed / 60_000),
  };
}

/** The probe's policy read. An unreadable policy (`null`) stays `null` — it is NOT completed onto
 * the default protocol with GitHub's required checks, because the probe uses `null` to mean "the
 * policy read failed" and keeps the pending-check deadline instead of restarting it (PR #1396). */
export async function readStallProtocol(
  repo: string,
  token: string,
  load: (repo: string, token: string) => Promise<MergeProtocol | null> = loadMergeProtocolChecked,
  fetchRequired?: (repo: string, token: string) => Promise<GithubRequiredCheck[]>,
): Promise<MergeProtocol | null> {
  const protocol = await load(repo, token);
  if (protocol === null) return null;
  return withGithubRequiredChecks(protocol, repo, token, fetchRequired);
}

const realDeps: StallProbeDeps = {
  readState: (repo, prNumber, token) => fetchPrState(repo, prNumber, token, { withReviewThreads: true }),
  readProtocol: (repo, token) => readStallProtocol(repo, token),
  isUpdatePending: (repo, prNumber, headOid) => isBehindBaseUpdatePending(repo, prNumber, headOid),
  now: () => Date.now(),
  reacquireLock: (data, engine, prKey, processKey) => claimMergeWorkLock(data, engine, prKey, undefined, processKey),
  commitWork: (data, engine, prKey, mergeState, processKey) =>
    commitMergeWork(
      data,
      engine,
      prKey,
      mergeState === "ready" ? async () => (await mergeLaneDecisionForPr(data, prKey))?.isHeld === true : undefined,
      undefined,
      processKey,
    ),
  recordConflict: (data, repo, prNumber, headSha, token) => void trackConflictHotspot(data, repo, prNumber, headSha, token),
};

export function makeHandler(deps: StallProbeDeps): AppJobHandler<In, Out> {
  return async (job, app) => {
  const { repo, prNumber } = job.variables;
  const v = job.variables;
  const rounds = typeof v.mergeStallRounds === "number" ? v.mergeStallRounds : 0;
  const max = typeof v.mergeStallMax === "number" ? v.mergeStallMax : 0;
  const prevHead = v.stallHead ?? null;
  const prevPendingSince = v.checksPendingSince ?? null;
  const account = (
    head: string | null,
    mergeState: string,
    pendingNames: string[],
    unreadable = false,
    budgetHold = false,
  ): StallAccount =>
    accountStall({
      rounds,
      max,
      prevHead,
      prevPendingSince,
      head,
      mergeState,
      pendingNames,
      timeout: v.checksPendingTimeout ?? DEFAULT_CHECKS_PENDING_TIMEOUT,
      nowMs: deps.now(),
      unreadable,
      budgetHold,
    });
  const token = process.env.GITHUB_TOKEN ?? "";

  // Re-derive ground truth exactly as the poller does (service.ts block 2). Load the repo's merge
  // protocol so the protocol-aware backstop (#392) gates a red DECLARED-required check even when
  // GitHub reports UNSTABLE. Any transport hiccup is treated as "still waiting" — never a spurious
  // ready/conflict verdict — so a bad read is surfaced as `waiting`, which `gw-mergeable` routes to
  // a bounded re-poll (#774) rather than misrouting the token to a wrong remediation arm; a
  // genuinely stuck verdict still escalates once the `mergeStallMax` budget is exhausted. The read
  // opts into the review-threads probe (`withReviewThreads`) so a `BLOCKED` merge state is
  // classified by its real cause (issue #921) — unresolved review threads surface as the
  // `review-threads` verdict and route to their own arm instead of re-polling until the budget
  // exhausts into the misleading "mergeability never settled" escalation.
  const observed = await deps.readState(repo, prNumber, token).catch(() => null);
  if (observed === null) {
    // Explicitly clear `updatePending` (PR #953 review): a failed/null read returns `waiting`
    // WITHOUT recomputing the hold, and an omitted field would leave any earlier `true` standing —
    // `gw-merge-stall` would then keep bypassing the stall cap on the stale flag even after the
    // remedy's bounded hold expired. Returning `false` keeps a GitHub outage from turning the
    // bounded hold into an indefinite re-poll.
    return { mergeState: "waiting", updatePending: false, failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0, ...account(null, "waiting", [], true) };
  }
  let st: PrState = observed;
  // Issue #951: re-read PR liveness BEFORE any verdict. A PR that already MERGED (e.g. a human
  // queued it while the loop waited) or was CLOSED must never reach an escalation: surface `ready`,
  // which `gw-merge-stall` always routes (even past the stall budget) to `attempt-merge`, whose
  // already-merged / closed short-circuits finish the loop as merged / abandoned.
  const liveness = classifyPrLiveness(st);
  if (liveness === "merged" || liveness === "closed") {
    app.log.info("merge-stall-probe: PR already terminal — routing to attempt-merge short-circuit", {
      prKey: job.variables.prKey,
      liveness,
    });
    // `updatePending: false` here too: a terminal PR short-circuits the merge, so a stale hold
    // from an earlier round must not survive into `gw-merge-stall`'s bypass-cap condition.
    return { mergeState: "ready", updatePending: false, failingChecks: 0, failingChecksList: "", reviewThreads: 0, pendingChecks: 0, ...account(st.headRefOid || null, "ready", []) };
  }
  // Key on GitHub's DIRTY state, not the routing verdict: a DIRTY head with a red required check
  // classifies as `blocked`, yet it is still a conflict episode (PR #1506 review).
  // Recorded BEFORE the lock gate (PR #1506 review): a failed reacquire must not drop an episode GitHub
  // already reported — the head may move before the lock is back. Recording never routes merge work.
  if (st.mergeStateStatus === "DIRTY" && st.headRefOid) {
    try {
      deps.recordConflict(app.data, repo, prNumber, st.headRefOid, token);
    } catch {
      // Advisory tracking must never change the merge routing.
    }
  }

  // LOCK GATE (issue #1316 review), mirroring the poller's: a PR resumed after a dependency-wait
  // timeout may still have its shared repo-lock hold parked. Until it is taken back, every remediation
  // arm (merge, fix-ci, rebase) is off limits, so surface `waiting`. `updatePending: true` keeps
  // `gw-merge-stall` re-polling past the stall cap: waiting on another run's lock is a bounded, live
  // wait, not "mergeability never settled". The wait also carries the stall round count unchanged
  // (`budgetHold`), so a long lock wait can't exhaust `mergeStallMax` before the first real verdict.
  if (deps.reacquireLock && !(await deps.reacquireLock(app.data, app.engine ?? null, job.variables.prKey, job.processInstanceKey == null ? null : String(job.processInstanceKey)))) {
    app.log.info("merge-stall-probe: repo lock not yet taken back — deferring merge work", { prKey: job.variables.prKey });
    return { mergeState: "waiting", updatePending: true, failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0, ...account(st.headRefOid || null, "waiting", [], false, true) };
  }
  const protocol = await deps.readProtocol(repo, token).catch(() => null);
  // Issue #2064: as in the poller, neither the verdict nor the fix-ci payload sees a non-required cancellation.
  st = withoutNonRequiredCancelled(st, protocol);
  let mergeState: Mergeability | typeof MANUAL_DEQUEUE_STATE = classifyMergeability(st, protocol ?? undefined);

  // Issue #951 review: a `blocked` verdict on the OLD head while an accepted update-branch is still
  // pending is a stale-read, not a real block — the poller's behind-base remedy is holding that head
  // (no fix-ci on its stale failures) until GitHub applies the update and the head moves. Mirroring
  // that hold here, the probe downgrades the verdict to `waiting` so `gw-mergeable` routes to the
  // bounded re-poll (`wait-mergeable-repoll`) instead of dispatching fix-ci / escalating against a
  // head that is about to change. The hold shares the remedy's bounded window, so a never-applied
  // update stops holding and the next probe judges the (still-red) head afresh.
  // `updatePending` is surfaced so `gw-merge-stall` keeps re-polling inside the remedy's bounded hold
  // window even once `mergeStallMax` is spent (an ordinary `waiting` still respects the stall cap).
  // Issue #1391 review: the SAME audit-aware skew gate the poller applies — a CLEAN head with a pending
  // merge-group skew/cap decision must enter fix-ci, not `ready` → attempt-merge (re-enqueue).
  // Retry-safe (issue #1391 review): a marker this SAME job wrote before a failed completion replays.
  let skewOverride: ReturnType<typeof replayableSkewRoute> = null;
  // Issue #1465: a person's pending queue removal overrides ANY verdict (escalate, never remediate
  // behind them); check-failure routes still only override `ready`.
  if (st.headRefOid) {
    // An unreadable audit is NOT "no manual removal": let it fail the job (retried) rather than
    // return `ready` and re-queue a PR a person removed (issue #1465 review).
    const rows = await app.data.table("merges", "id").find({ pr_key: job.variables.prKey });
    const o = replayableSkewRoute(rows, st.headRefOid, "the base branch", String(job.jobKey));
    if (o !== null && o.route.decision === "manual") {
      skewOverride = o;
      mergeState = MANUAL_DEQUEUE_STATE;
    } else if (o !== null && (mergeState === "ready" || (o.route.decision === "own-failure" && (mergeState === "waiting" || mergeState === "blocked")))) {
      // A confirmed own failure routes to fix-ci from a `waiting` verdict too (a token-mode read can
      // classify a red head `waiting`), and from `blocked` so the decision is consumed rather than
      // replayed after a later green reattempt; the update-pending hold below still defers it (issue #1465 review).
      skewOverride = o;
      mergeState = routedMergeState(o.route.decision);
    }
  }

  // PR #1480 review: an app-owned draft toggle (fresh-head-run nudge) stranded in draft on THIS head
  // reads as `draft`, which would escalate and move the row off `waiting_merge` — the only status whose
  // poll restores the toggle. Defer it as `waiting` instead: the bounded re-poll still charges a stall
  // round, so a draft that never restores (or is really a human hold) escalates once the budget is spent.
  // A toggle deferral is charged as an ordinary stall round — never as a pending-CI wait (PR #1480
  // review), or a required check that is absent would hold the budget until the CI timeout.
  let toggleDeferred = false;
  if (mergeState === "draft" && st.headRefOid) {
    const rows = await Promise.resolve()
      .then(() => app.data.table<{ pr_key: string; fresh_head_run_head: string | null }>("pull_requests", "pr_key").find({ pr_key: job.variables.prKey }))
      .catch(() => []);
    const marker = parseTogglePending(rows[0]?.fresh_head_run_head ?? null);
    if (marker !== null && marker.head === st.headRefOid) {
      app.log.info("merge-stall-probe: draft is a pending app-owned toggle — deferring escalation for its restore", {
        prKey: job.variables.prKey,
        head: st.headRefOid,
      });
      mergeState = "waiting";
      toggleDeferred = true;
    }
  }

  // Issue #2051: in a repo that keeps drafts until review converges, the poller promotes (or routes) this
  // draft. Defer to it as an ordinary stall round, so a draft that never moves still escalates. An unreadable
  // policy may be an opted-in one: hold a `ready` verdict too, as the poller does, because the checks behind it
  // may be draft-era and `pr.merge` does not judge them again.
  if ((mergeState === "draft" && keepsDraftUntilConverged(protocol)) || (protocol === null && (mergeState === "draft" || mergeState === "ready"))) {
    mergeState = "waiting";
    toggleDeferred = true;
  }

  let updatePending = false;
  if (mergeState === "blocked" && st.headRefOid && deps.isUpdatePending(repo, prNumber, st.headRefOid)) {
    updatePending = true;
    app.log.info("merge-stall-probe: behind-base update pending — deferring remediation until the head moves", {
      prKey: job.variables.prKey,
      head: st.headRefOid,
    });
    mergeState = "waiting";
  }

  // WORK CLAIM (issue #1364 review): a work verdict records its claim atomically with a final stage /
  // lane / lock check, so the poller's lane parking can neither strip the hold from in-flight CI-fix /
  // rebase nor be bypassed by a merge. A refused claim is a bounded lock/lane wait like the gate above.
  if (WORK_VERDICTS.has(mergeState) && deps.commitWork && !(await deps.commitWork(app.data, app.engine ?? null, job.variables.prKey, mergeState, job.processInstanceKey == null ? null : String(job.processInstanceKey)))) {
    app.log.info("merge-stall-probe: merge work not claimable (lane or lock wait) — deferring", { prKey: job.variables.prKey, mergeState });
    return { mergeState: "waiting", updatePending: true, failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0, ...account(st.headRefOid || null, "waiting", [], false, true) };
  }

  app.log.info("merge-stall-probe: poller stalled — re-derived mergeability", {
    prKey: job.variables.prKey,
    mergeState,
    mergeStateStatus: st.mergeStateStatus,
  });

  if (skewOverride !== null && (mergeState === "blocked" || mergeState === MANUAL_DEQUEUE_STATE) && !skewOverride.alreadyRouted) {
    // The job's completion IS the handoff to fix-ci: consume the decision, keyed by this job so a
    // retry after a failed completion replays `blocked` instead of re-enqueueing (best-effort).
    await Promise.resolve()
      .then(() => app.data.table("merges", "id").insert({ pr_key: job.variables.prKey, ...routedRow(st.headRefOid, skewOverride.route, String(job.jobKey)), at: new Date().toISOString() }))
      .catch(() => undefined);
  }

  return {
    mergeState,
    updatePending,
    // Carried for the CI-fix arm (mergeState "blocked" = a failed required check), mirroring the
    // poller's `merge-ready` payload so fix-ci knows which gates to green.
    failingChecks: skewOverride?.failingChecks ?? st.failingChecks,
    failingChecksList: skewOverride?.failingChecksList ?? st.failingCheckNames.join("\n"),
    reviewThreads: st.unresolvedThreads,
    pendingChecks: st.pendingCheckNames.length,
    // An update-pending hold is the remedy's own bounded window, not a pending-CI wait.
    // An unreadable policy (protocol === null) can't confirm a required check is gone, so it must not
    // reset the pending clock on an unchanged head (PR #1219 review) — treat it like an unreadable probe.
    ...account(
      st.headRefOid || null,
      mergeState,
      updatePending || toggleDeferred ? [] : outstandingRequiredChecks(st, protocol ?? undefined),
      protocol === null,
    ),
  };
  };
}

const handler: AppJobHandler<In, Out> = makeHandler(realDeps);

export default retryingGithubWorker(handler);
