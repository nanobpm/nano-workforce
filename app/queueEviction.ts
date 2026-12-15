// PR #1137 review: pull a QUEUED PR back out of its repository's landing queue (e.g. a late
// dependency was recorded after it was enqueued) using the repo's OWN landing protocol, and report
// it removed only on CONFIRMED removal or AUTHORITATIVE absence from that queue. The poller publishes
// `merge-evicted` only on `removed`; anything else (`pending`) keeps the row `queued` so the next pass
// retries, bounded by the process's `landedWaitTimeout` escalation.
//
//   • `mergify-queue` repos: post the cancel command (`@mergifyio dequeue`) and confirm from Mergify's
//     own queue status (`mergifyQueueState` → `left`); a refused command
//     (`refused`, e.g. "Command not allowed") is never a removal. The native `dequeuePullRequest` mutation cannot
//     withdraw a Mergify queue entry.
//   • every other repo (native GitHub merge queue): `dequeuePullRequest`. An accepted dequeue is a
//     confirmed removal; a REFUSED one (`false`) counts only when ground-truth membership reports the
//     PR absent from the base branch's queue (`mergeQueueEntry === false`).
//
// Pure apart from the injected I/O, so the whole matrix is unit-testable.

import type { IssueComment } from "./issuePrLink.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";
import { activeMergifyReports, isMergifyBot, mergifyQueueState } from "./mergifyEnqueue.ts";

/** The Mergify command that cancels a queued PR. */
export const MERGIFY_DEQUEUE_COMMAND = "@mergifyio dequeue";

export interface QueueEvictionDeps {
  /** The repo's merge protocol; `null` = unreadable (fail closed: never guess the queue). */
  loadProtocol: () => Promise<MergeProtocol | null>;
  /** Native `dequeuePullRequest`: true accepted, false refused, null no transport. */
  dequeueNative: () => Promise<boolean | null>;
  /** Native queue membership: true enrolled, false authoritatively absent, null indeterminate. */
  nativeMembership: () => Promise<boolean | null>;
  /** PR comments (null = unreadable). */
  readComments: () => Promise<IssueComment[] | null>;
  /** Post a PR comment; true when accepted. */
  postComment: (body: string) => Promise<boolean>;
}

export type QueueEvictionResult = { kind: "removed"; detail: string } | { kind: "pending"; detail: string };

function lastTouched(c: IssueComment): number {
  const created = Date.parse(c.createdAt);
  const updated = Date.parse(c.updatedAt ?? "");
  return Number.isFinite(updated) && (!Number.isFinite(created) || updated > created) ? updated : created;
}

/** Remove a queued PR from its landing queue per the repo protocol; see the module header. */
export async function evictFromLandingQueue(deps: QueueEvictionDeps): Promise<QueueEvictionResult> {
  const protocol = await deps.loadProtocol();
  if (protocol === null) return { kind: "pending", detail: "merge protocol unreadable" };
  if (protocol.land.method === "mergify-queue") {
    const comments = await deps.readComments();
    if (comments === null) return { kind: "pending", detail: "PR comments unreadable" };
    const state = mergifyQueueState(comments);
    if (state.kind === "left") return { kind: "removed", detail: `Mergify reports the PR left the queue (${state.detail})` };
    // A REFUSED command (e.g. "Command not allowed") is not a removal: the PR may still be queued.
    // Stay pending without re-posting (no comment spam); the landing-wait timeout escalates it.
    if (state.kind === "refused") return { kind: "pending", detail: `Mergify refused the dequeue command (${state.detail})` };
    // Post the cancel command at most once per Mergify status: an outstanding (unanswered) dequeue
    // newer than Mergify's latest report is awaiting its reply — don't spam a duplicate.
    const latestReport = Math.max(Number.NEGATIVE_INFINITY, ...activeMergifyReports(comments).map(lastTouched));
    const outstanding = comments.some(
      (c) => !isMergifyBot(c.login) && c.body.trim() === MERGIFY_DEQUEUE_COMMAND && lastTouched(c) > latestReport,
    );
    if (outstanding) return { kind: "pending", detail: "awaiting Mergify's reply to the dequeue command" };
    const posted = await deps.postComment(MERGIFY_DEQUEUE_COMMAND);
    return { kind: "pending", detail: posted ? `posted "${MERGIFY_DEQUEUE_COMMAND}"` : "dequeue comment refused" };
  }
  const dequeued = await deps.dequeueNative();
  if (dequeued === true) return { kind: "removed", detail: "native merge queue accepted the dequeue" };
  if (dequeued === null) return { kind: "pending", detail: "no GitHub transport" };
  // Refused: only authoritative absence from the queue counts as removed.
  const member = await deps.nativeMembership();
  if (member === false) return { kind: "removed", detail: "dequeue refused; PR is absent from the merge queue" };
  return { kind: "pending", detail: "dequeue refused and the PR may still be queued" };
}
