// PR #1137 review: pull a QUEUED PR back out of its repository's landing queue (e.g. a late
// dependency was recorded after it was enqueued) using the repo's OWN landing protocol, and report
// it removed only on CONFIRMED removal or AUTHORITATIVE absence from that queue. The poller publishes
// `merge-evicted` only on `removed`; anything else (`pending`) keeps the row `queued` so the next pass
// retries, bounded by the process's `landedWaitTimeout` escalation.
//
//   • `mergify-queue` repos: post the cancel command (`@mergifyio dequeue`) and confirm from Mergify's
//     own queue status (`mergifyQueueState` → `left`); a refused command (e.g. "Command not
//     allowed") is never a removal, and only a refusal of OUR dequeue suppresses a re-post. The native `dequeuePullRequest` mutation cannot
//     withdraw a Mergify queue entry.
//   • every other repo (native GitHub merge queue): `dequeuePullRequest`. An accepted dequeue is a
//     confirmed removal; a REFUSED one (`false`) counts only when ground-truth membership reports the
//     PR absent from the base branch's queue (`mergeQueueEntry === false`).
//
// Pure apart from the injected I/O, so the whole matrix is unit-testable.

import type { IssueComment } from "./issuePrLink.ts";
import type { MergeProtocol } from "./mergeProtocol.ts";
import { activeMergifyReports, classifyMergifyReply, echoedCommand, isCommandRefusal, isMergifyBot, mergifyQueueState } from "./mergifyEnqueue.ts";

/** The Mergify command that cancels a queued PR. */
export const MERGIFY_DEQUEUE_COMMAND = "@mergifyio dequeue";

export interface QueueEvictionDeps {
  /** The repo's merge protocol; `null` = unreadable (fail closed: never guess the queue). */
  loadProtocol: () => Promise<MergeProtocol | null>;
  /** Native `dequeuePullRequest`: true accepted, false refused, null no transport. */
  dequeueNative: () => Promise<boolean | null>;
  /** Cancel a pending GitHub auto-merge request: true none pending (cancel confirmed), false refused /
   * still armed, null no transport (PR #1314 review — a queue-less `queued` can be armed auto-merge). */
  cancelAutoMerge: () => Promise<boolean | null>;
  /** Native queue membership: true enrolled, false authoritatively absent, null indeterminate. */
  nativeMembership: () => Promise<boolean | null>;
  /** PR comments (null = unreadable). */
  readComments: () => Promise<IssueComment[] | null>;
  /** Post a PR comment; true when accepted. */
  postComment: (body: string) => Promise<boolean>;
  /** The outstanding enqueue attempt's time (ledger `since`): a Mergify `left` report older than it
   * describes an EARLIER entry, never the current one (PR #1137 review). */
  since?: string;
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
    const state = mergifyQueueState(comments, deps.since);
    if (state.kind === "left") return { kind: "removed", detail: `Mergify reports the PR left the queue (${state.detail})` };
    // Post the cancel command at most once per Mergify QUEUE status: an outstanding dequeue newer
    // than Mergify's latest queue report is awaiting its reply — don't spam a duplicate. Command
    // refusals are not queue reports (they may answer an unrelated command), so they don't count.
    const reports = activeMergifyReports(comments);
    const latestReport = Math.max(
      Number.NEGATIVE_INFINITY,
      ...reports.filter((c) => !isCommandRefusal(c.body)).map(lastTouched),
    );
    const dequeues = comments.filter(
      (c) => !isMergifyBot(c.login) && c.body.trim() === MERGIFY_DEQUEUE_COMMAND && lastTouched(c) > latestReport,
    );
    if (dequeues.length > 0) {
      // A refusal correlated with THIS dequeue (newer than it, echoing `dequeue` or nothing) is not a
      // removal: stay pending without re-posting; the landing-wait timeout escalates it. A refusal of
      // any other command (e.g. a contributor's `@mergifyio rebase`) is ignored (PR #1137 review).
      const firstDequeue = Math.min(...dequeues.map(lastTouched));
      const refusal = reports.find(
        (c) =>
          isCommandRefusal(c.body) &&
          classifyMergifyReply(c.body) === "rejected" &&
          lastTouched(c) >= firstDequeue &&
          (echoedCommand(c.body) === "" || /\bdequeue\b/i.test(echoedCommand(c.body))),
      );
      if (refusal) return { kind: "pending", detail: "Mergify refused the dequeue command" };
      return { kind: "pending", detail: "awaiting Mergify's reply to the dequeue command" };
    }
    const posted = await deps.postComment(MERGIFY_DEQUEUE_COMMAND);
    return { kind: "pending", detail: posted ? `posted "${MERGIFY_DEQUEUE_COMMAND}"` : "dequeue comment refused" };
  }
  // Attempt BOTH withdrawals every pass (PR #1314 review): `queued` may mean "auto-merge enabled,
  // checks pending" with no queue entry yet, OR an entry already in the native queue. A failed
  // auto-merge lookup/disable must not skip the independent dequeue, yet the PR counts as removed
  // only once auto-merge is confirmed disarmed AND the queue entry is confirmed gone.
  const disarmed = await deps.cancelAutoMerge();
  const dequeued = await deps.dequeueNative();
  if (disarmed === null || dequeued === null) return { kind: "pending", detail: "no GitHub transport" };
  if (disarmed === false) return { kind: "pending", detail: "pending auto-merge could not be cancelled" };
  if (dequeued === true) return { kind: "removed", detail: "native merge queue accepted the dequeue" };
  // Refused: only authoritative absence from the queue counts as removed.
  const member = await deps.nativeMembership();
  if (member === false) return { kind: "removed", detail: "dequeue refused; PR is absent from the merge queue" };
  return { kind: "pending", detail: "dequeue refused and the PR may still be queued" };
}
