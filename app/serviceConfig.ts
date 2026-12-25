// nano-workforce — Shared tuning knobs and constants for the poller passes (env-derived budgets, timeouts, merge policy).
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import { envContract, readEnvOr } from "./contracts.ts";
import type { MergeMethod } from "./github.ts";
import { checksPendingTimeout, mergeableRepollInterval, mergeableWaitTimeout } from "./mergeableWait.ts";
import { mergeLandedWaitTimeout } from "./mergeLandedWait.ts";
import { clampNudgeMinutes, isoDuration, reviewWaitTimeout } from "./reviewWait.ts";
import { clampCiFixBudget, clampRounds } from "./rounds.ts";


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
export const AGENT_JOB_TYPES_BY_STATUS: Readonly<Record<string, readonly string[]>> = {
  converging: CONVERGENCE_AGENT_JOB_TYPES,
  merging: MERGE_AGENT_JOB_TYPES,
};
export const MAX_ROUNDS = clampRounds(process.env.NANO_PR_MAX_ROUNDS, 20);

/** Sentinel `submitPr` round budget: "keep the budget already persisted on this PR's row" (issue
 *  #1088 review). Resolved INSIDE the per-PR submit lock against the row as it is then, so a
 *  handoff/re-enroll never writes a stale snapshot (or the default) over a concurrently-stamped one. */
export const PERSISTED_MAX_ROUNDS = "persisted";
export type MaxRoundsArg = number | typeof PERSISTED_MAX_ROUNDS;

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
 * to this many passes per round. Default 0 (off, #883); `NANO_PR_MAX_ADVERSARIAL_PASSES=1` opts in.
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

export const now = () => new Date().toISOString();

/** Register a PR row (if new) and start the convergence process. Idempotent on prKey. Optional
 * `dependsOn` (explicit refs) is unioned with any `Depends-on:` line parsed from the PR body and
 * recorded as the PR's merge-stage dependency set. Concurrent calls for the SAME PR are serialized
 * (see {@link withPrSubmitLock}) so a poll pass racing a worker redelivery can't mint two convergence
 * instances for one PR; the loser observes the winner's claim and returns `alreadyRunning`. */
/** Deadline for `submitPr`'s best-effort metadata reads: enrichment is optional, so a stalled GitHub
 *  read must abort rather than block the caller (e.g. the poller's auto-adopt, issue #1223). */
export const SUBMIT_META_TIMEOUT_MS = 30_000;
