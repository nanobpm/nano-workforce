// Merge-queue removal classification (issue #1465).
//
// GitHub records every native merge-queue drop as a `RemovedFromMergeQueueEvent` on the PR timeline,
// carrying a free-form `reason` (e.g. `failed_checks`) and the `actor` who removed it. The convergence
// loop must handle a removal by its REASON, not just observe "no longer queued":
//   • `failed_checks` — read the failing merge-group jobs and either send the PR back to a fix round
//     (its own checks fail too, or the logs name its files) or re-queue it against the retry budget
//     (see `app/mergeGroupSkew.ts`).
//   • `conflict` / `base_changed` — re-arm: the mergeable gate rebases a conflict and re-queues.
//   • `unmet_condition` — the queue's own conditions stopped holding (issue #2058): wait for the
//     condition, or escalate naming it. Nobody removed the PR.
//   • `unreadable` — the queue gave no readable reason: check the PR's mergeable state first.
//   • `manual` — a PERSON pulled it out of the queue: stop and escalate, never re-queue behind them.
// This module is pure (no I/O): `app/github.ts` reads the event, and the service routes on the kind.

export type QueueRemovalKind = "failed_checks" | "conflict" | "base_changed" | "unmet_condition" | "unreadable" | "manual" | "other";

/** Reason of a removal caused by the queue's own conditions no longer holding (issue #2058). */
export const UNMET_CONDITION_REASON = "unmet_condition";
/** Reason of a removal the queue reported without saying why (issue #2058). */
export const UNREADABLE_REASON = "unreadable";

/** One `RemovedFromMergeQueueEvent`, as read from the PR timeline. */
export interface QueueRemovalEvent {
  /** GitHub's free-form removal reason (may be empty). */
  reason: string;
  /** The removing actor's login (empty when unknown). */
  actorLogin: string;
  /** The removing actor's GraphQL `__typename` (`User`, `Bot`, …; empty when unknown). */
  actorType: string;
  /** When the PR was removed (ISO). */
  createdAt: string;
}

/** Pure: normalise a removal reason (`"Failed checks"`, `FAILED_CHECKS` → `failed_checks`). */
export function normaliseRemovalReason(reason: string): string {
  return reason
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Pure: is `login`/`type` an automated actor (a bot / GitHub's own merge queue) rather than a person? */
export function isAutomatedActor(login: string, type: string): boolean {
  if (type !== "" && type !== "User") return true; // Bot, Mannequin, App installations, …
  if (login === "") return true; // GitHub's queue itself removes with no actor
  return /\[bot\]$|^github-actions$|^github-merge-queue$|^ghost$/i.test(login);
}

/** Pure: classify a removal. An explicit reason wins; a person removing a PR for no recognised
 *  reason (or one GitHub labels manual) is a deliberate human dequeue. */
export function classifyQueueRemoval(ev: QueueRemovalEvent): QueueRemovalKind {
  const r = normaliseRemovalReason(ev.reason);
  if (r === UNMET_CONDITION_REASON || r === UNREADABLE_REASON) return r;
  if (/fail|check|timed_out|timeout/.test(r)) return "failed_checks";
  if (/conflict/.test(r)) return "conflict";
  if (/base|branch_(changed|updated|deleted)|retarget/.test(r)) return "base_changed";
  if (/manual|by_user|dequeued_by|removed_by|user_request/.test(r)) return "manual";
  if (!isAutomatedActor(ev.actorLogin, ev.actorType)) return "manual";
  return "other";
}

/** Pure: the newest removal at/after `since` (an enqueue time), or null — an older event belongs to a
 *  previous enqueue and must not classify this one. */
export function latestRemovalSince(events: readonly QueueRemovalEvent[], since: string | null): QueueRemovalEvent | null {
  const floor = since === null ? Number.NEGATIVE_INFINITY : Date.parse(since);
  let best: QueueRemovalEvent | null = null;
  for (const e of events) {
    const t = Date.parse(e.createdAt);
    if (!Number.isFinite(t)) continue;
    if (Number.isFinite(floor) && t < floor) continue;
    if (best === null || t > Date.parse(best.createdAt)) best = e;
  }
  return best;
}

/** Pure: the truthful `mergeStatus` for a dequeued PR (`dequeued:<reason>`), so `nwf show` never
 *  reports `queued` for a PR that is no longer in the queue. */
export function dequeuedMergeStatus(kind: string): string {
  return `dequeued:${kind}`;
}
