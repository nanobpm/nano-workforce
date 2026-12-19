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
import type { AppJobHandler, DataLayer } from "@nanobpm/urban";
import { isBehindBaseUpdatePending } from "../../app/behindBaseRemedy.ts";
import { classifyMergeability, classifyPrLiveness, fetchPrState, outstandingRequiredChecks, type PrState } from "../../app/github.ts";
import { DEFAULT_CHECKS_PENDING_TIMEOUT } from "../../app/mergeableWait.ts";
import { replayableSkewRoute, routedRow } from "../../app/mergeGroupSkew.ts";
import { loadMergeProtocolChecked, type MergeProtocol } from "../../app/mergeProtocol.ts";
import { isoDurationToMs } from "../../app/reviewWait.ts";
import { freshHeadRunExhaustedFor, freshHeadRunNudgeInFlight, type PullRequest, parkForNoHeadRunEscalation, replaysNoHeadRunVerdict } from "../../app/service.ts";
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
  /** PR #1307 review: read the PR row's fresh-head-run budget (null when the row is absent/unreadable). */
  readPrRow?: (data: DataLayer, prKey: string) => Promise<PullRequest | null>;
  /** Atomically park the row non-pollable (`waiting_merge` → `merging`) AND reset the fresh-head-run
   * budget before routing `no-head-run`; false when the row already left `waiting_merge`. */
  resetFreshHeadRun?: (data: DataLayer, prKey: string, prev: PullRequest, jobKey: string) => Promise<boolean>;
}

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
}): StallAccount {
  const headMoved = a.head !== null && a.head !== "" && a.head !== a.prevHead;
  const baseRounds = headMoved ? 0 : a.rounds;
  const stallHead = a.head !== null && a.head !== "" ? a.head : a.prevHead;
  const sinceRaw = headMoved ? null : a.prevPendingSince;
  const idle = { pendingHold: false, pendingTimedOut: false, pendingChecksList: "", pendingMinutes: 0 };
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

const realDeps: StallProbeDeps = {
  readState: (repo, prNumber, token) => fetchPrState(repo, prNumber, token, { withReviewThreads: true }),
  readProtocol: (repo, token) => loadMergeProtocolChecked(repo, token),
  isUpdatePending: (repo, prNumber, headOid) => isBehindBaseUpdatePending(repo, prNumber, headOid),
  now: () => Date.now(),
  readPrRow: async (data, prKey) => (await data.table<PullRequest>("pull_requests", "pr_key").get(prKey)) ?? null,
  resetFreshHeadRun: parkForNoHeadRunEscalation,
};

export function makeHandler(deps: StallProbeDeps): AppJobHandler<In, Out> {
  return async (job, app) => {
  const { repo, prNumber } = job.variables;
  const v = job.variables;
  const rounds = typeof v.mergeStallRounds === "number" ? v.mergeStallRounds : 0;
  const max = typeof v.mergeStallMax === "number" ? v.mergeStallMax : 0;
  const prevHead = v.stallHead ?? null;
  const prevPendingSince = v.checksPendingSince ?? null;
  const account = (head: string | null, mergeState: string, pendingNames: string[], unreadable = false): StallAccount =>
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
  const st = await deps.readState(repo, prNumber, token).catch(() => null);
  // PR #1307 review: a redelivery of the job whose park already recorded `no-head-run` (its completion
  // failed after the park) replays that verdict — the parked `merging` row would otherwise read as
  // `waiting`, losing the escalation while no poll pass scans the row any more. Checked BEFORE the
  // unreadable-GitHub fallback (a redelivery during an outage must still replay), and a failed read of
  // the verdict row PROPAGATES (the job fails and is retried) rather than completing without it.
  // A confirmed MERGED/CLOSED read takes precedence over the replay: the PR may have landed between
  // the failed completion and this redelivery, and the liveness short-circuit below must confirm it
  // rather than escalate an already-terminal PR. Replay stays the fallback when GitHub is unreadable.
  const jobKey = job.jobKey == null ? "" : String(job.jobKey);
  const confirmedTerminal = st !== null && ["merged", "closed"].includes(classifyPrLiveness(st));
  if (deps.readPrRow && jobKey !== "" && !confirmedTerminal) {
    const prKey = String(job.variables.prKey ?? "");
    const parkedRow = prKey ? await deps.readPrRow(app.data, prKey) : null;
    if (replaysNoHeadRunVerdict(parkedRow, jobKey)) {
      app.log.info("merge-stall-probe: replaying the parked no-head-run verdict on redelivery", { prKey, jobKey });
      return {
        mergeState: "no-head-run",
        updatePending: false,
        failingChecks: st?.failingChecks ?? 0,
        failingChecksList: st ? st.failingCheckNames.join("\n") : "",
        reviewThreads: st?.unresolvedThreads ?? -1,
        pendingChecks: st?.pendingCheckNames.length ?? 0,
        ...account(st?.headRefOid || null, "no-head-run", [], st === null),
      };
    }
  }
  if (st === null) {
    // Explicitly clear `updatePending` (PR #953 review): a failed/null read returns `waiting`
    // WITHOUT recomputing the hold, and an omitted field would leave any earlier `true` standing —
    // `gw-merge-stall` would then keep bypassing the stall cap on the stale flag even after the
    // remedy's bounded hold expired. Returning `false` keeps a GitHub outage from turning the
    // bounded hold into an indefinite re-poll.
    return { mergeState: "waiting", updatePending: false, failingChecks: 0, failingChecksList: "", reviewThreads: -1, pendingChecks: 0, ...account(null, "waiting", [], true) };
  }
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
  const protocol = await deps.readProtocol(repo, token).catch(() => null);
  let mergeState: ReturnType<typeof classifyMergeability> | "no-head-run" = classifyMergeability(st, protocol ?? undefined);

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
  if (mergeState === "ready" && st.headRefOid) {
    const rows = await Promise.resolve()
      .then(() => app.data.table("merges", "id").find({ pr_key: job.variables.prKey }))
      .catch(() => []);
    skewOverride = replayableSkewRoute(rows, st.headRefOid, "the base branch", String(job.jobKey));
    if (skewOverride !== null) mergeState = "blocked";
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

  // PR #1307 review: the poller's bounded fresh-head-run nudges can exhaust AFTER the mergeable-wait
  // timer withdrew the `merge-ready` subscription (the poller then defers instead of publishing into
  // the void). Escalate `no-head-run` from HERE, through the live token, using the SAME exhaustion
  // predicate; reset the budget so a human "retry" re-arms the bounded nudge loop.
  if ((mergeState === "waiting" || mergeState === "draft") && protocol && deps.readPrRow) {
    const prKey = String(job.variables.prKey ?? "");
    const row = prKey ? await deps.readPrRow(app.data, prKey).catch(() => null) : null;
    if (row && mergeState === "draft" && freshHeadRunNudgeInFlight(row, st.headRefOid ?? null, deps.now())) {
      // PR #1307 review: a same-head nudge is still mid-toggle (draft between `ready --undo` and ready
      // restoration). That draft is transient, not a verdict: hold (bounded by the stale-claim ceiling)
      // and let the next probe re-read GitHub after the nudge completes.
      app.log.info("merge-stall-probe: fresh-head-run nudge in flight — holding instead of a draft verdict", { prKey, head: st.headRefOid });
      mergeState = "waiting";
      updatePending = true;
    } else if (row && freshHeadRunExhaustedFor(protocol, mergeState, st, row, deps.now())) {
      // One CAS write parks the row non-pollable and resets the budget together, so no concurrent
      // poll can start another destructive nudge before `pr.persist-escalation` lands. Only route the
      // escalation when WE won the park; a row that already left `waiting_merge` was handled elsewhere.
      const parked = deps.resetFreshHeadRun ? await deps.resetFreshHeadRun(app.data, prKey, row, jobKey) : true;
      if (parked) {
        app.log.info("merge-stall-probe: fresh-head-run nudges exhausted — escalating no-head-run", { prKey, head: st.headRefOid });
        mergeState = "no-head-run";
      }
    }
  }

  app.log.info("merge-stall-probe: poller stalled — re-derived mergeability", {
    prKey: job.variables.prKey,
    mergeState,
    mergeStateStatus: st.mergeStateStatus,
  });

  if (skewOverride !== null && mergeState === "blocked" && !skewOverride.alreadyRouted) {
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
      updatePending ? [] : outstandingRequiredChecks(st, protocol ?? undefined),
      protocol === null,
    ),
  };
  };
}

const handler: AppJobHandler<In, Out> = makeHandler(realDeps);

export default handler;
