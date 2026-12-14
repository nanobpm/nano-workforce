// Mergeable-wait liveness policy — kept as a pure module (no env, no I/O) so it is trivially
// testable, mirroring app/mergeLandedWait.ts. `app/service.ts` seeds the validated
// `mergeableWaitTimeout` process variable when it starts the merge-loop; the merge-loop's
// `wait-mergeable-timeout` timer catch (the timer arm of the `gw-merge-wait` event-based gateway,
// racing the poller's `merge-ready` message) evaluates its `<bpmn:timeDuration>=mergeableWaitTimeout`
// at timer creation (FEEL-expression timer durations, engine-native).
//
// This closes the mergeable-wait liveness gap (issue #636): `wait-mergeable` was the only long-lived
// wait in the merge loop with NO bounded-wait timer — a bare `intermediateCatchEvent` woken *solely*
// by the in-process poller's `merge-ready` message. If that poller stalls (dies across a redeploy,
// errors on a PR, or skips a verdict) the instance parks at `waiting_merge` forever, with no timeout
// and no escalation — the entire conflict/CI remediation machinery (`gw-mergeable` → rebase / CI-fix
// / escalate) sits downstream of `wait-mergeable`, so it is never entered. Bounding the wait with a
// timer arm makes that impossible: when the timeout elapses the token routes to `merge-stall-probe`,
// which re-derives ground-truth mergeability from GitHub and feeds the existing `gw-mergeable` arms
// (or, after the stall-round cap is exhausted, escalates to a human). It is a durable, in-process
// backstop — no external watchdog required — mirroring the convergence loop's `wait-review-timeout`
// and the merge loop's own `wait-landed-timeout`.

import { isoDuration } from "./reviewWait.ts";

/** Default mergeable-wait timeout (ISO-8601 duration): how long the merge loop waits for the poller
 * to publish `merge-ready` before the timer arm of the `gw-merge-wait` event-based gateway fires and
 * `merge-stall-probe` re-derives mergeability from ground truth. Deliberately short — a healthy
 * poller signals within one poll interval, so a 30-minute silence means the poller is dead and the
 * PR must be reconciled — while still generous enough not to fire against a merely-slow poll pass. */
export const DEFAULT_MERGEABLE_WAIT_TIMEOUT = "PT30M";

/** Validate the operator-supplied mergeable-wait timeout (env `NANO_PR_MERGEABLE_WAIT_TIMEOUT`,
 * ISO-8601 duration), falling back to {@link DEFAULT_MERGEABLE_WAIT_TIMEOUT} when absent, blank, or
 * malformed — a bad env value must never deploy an uninterpretable timer expression. Derives its
 * validation from the single canonical {@link isoDuration}. */
export function mergeableWaitTimeout(
  raw: string | undefined,
  def: string = DEFAULT_MERGEABLE_WAIT_TIMEOUT,
): string {
  return isoDuration(raw, def);
}

/** Default mergeability re-poll interval (ISO-8601 duration): how long the merge loop waits before
 * re-deriving mergeability from ground truth when `gw-mergeable` sees an async-`UNKNOWN` `"waiting"`
 * verdict (issue #774). GitHub returns `mergeable=UNKNOWN` transiently while it computes mergeability
 * in the background; a `"waiting"` verdict must therefore route to a *bounded re-poll* — not straight
 * to a human — so the loop self-heals once GitHub settles (to `"conflict"` → `senior:rebase`, etc.).
 * Deliberately SHORT (unlike the 30-minute {@link DEFAULT_MERGEABLE_WAIT_TIMEOUT} poller-death
 * backstop): GitHub usually settles UNKNOWN within seconds, so re-poll briskly rather than parking
 * the PR for tens of minutes per round. The re-poll is bounded by the shared `mergeStallMax` budget
 * (`NANO_PR_MAX_MERGE_STALL_ROUNDS`): once exhausted, `gw-merge-stall` escalates to a human. */
export const DEFAULT_MERGEABLE_REPOLL_INTERVAL = "PT2M";

/** Validate the operator-supplied mergeability re-poll interval (env
 * `NANO_PR_MERGEABLE_REPOLL_INTERVAL`, ISO-8601 duration), falling back to
 * {@link DEFAULT_MERGEABLE_REPOLL_INTERVAL} when absent, blank, or malformed — a bad env value must
 * never deploy an uninterpretable timer expression. Derives its validation from the single canonical
 * {@link isoDuration}. */
export function mergeableRepollInterval(
  raw: string | undefined,
  def: string = DEFAULT_MERGEABLE_REPOLL_INTERVAL,
): string {
  return isoDuration(raw, def);
}

/** How long required checks may stay PENDING on one head before the merge loop escalates (issue
 * #1215). The 2-minute × `mergeStallMax` stall budget is sized for GitHub's transient
 * `mergeable=UNKNOWN` (seconds, #774) — a real CI run takes tens of minutes, so pending-check
 * re-polls are bounded by this TIME budget instead, measured from the first probe that saw the
 * head's checks pending. Seeded as the `checksPendingTimeout` process variable. */
export const DEFAULT_CHECKS_PENDING_TIMEOUT = "PT90M";

export function checksPendingTimeout(
  raw: string | undefined,
  def: string = DEFAULT_CHECKS_PENDING_TIMEOUT,
): string {
  return isoDuration(raw, def);
}
