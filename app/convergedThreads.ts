// Resolve review threads the convergence loop already dispositioned (issue #1629).
//
// The review-round agent replies in-thread to every finding it fixes or declines, but resolving the
// thread is a separate GraphQL step it does not reliably take. On a repo that requires resolved
// conversations the merge is then BLOCKED by threads the loop already converged, and the merge stage
// hands the PR back into convergence / escalates over work that is done. This module is the ONE
// canonical place that turns a recorded disposition into a resolved thread, used by both the
// converge gate and the merge stage.
//
// A thread has a RECORDED DISPOSITION when its LAST comment is a reply that (a) carries the explicit
// closing marker `<!-- nano-disposition: closed -->` on its own line — written by the review-round
// agent ONLY on a thread it fixed or declined, never on one awaiting human input (agent attribution
// alone is NOT enough: every agent reply carries it), (b) is attributed to the agent, (c) is authored
// by a TRUSTED login (the marker is editable public text; an external author must not be able to
// close a maintainer's finding with it), and (d) follows a non-agent root. Everything else is left:
//   • no closing reply at all, or a later comment after it (the conversation re-opened),
//   • an agent-rooted thread (e.g. a `nano-ack:` ack thread — owned by the ack protocol),
//   • a truncated comment read (we cannot see the last comment — fail closed),
//   • a thread without a node id (cannot be resolved).
// Each resolution re-reads the thread and re-checks ownership immediately before the mutation, so a
// reply that landed mid-loop, or a superseded job, never closes a live objection.

import { fetchReviewThreads, type ReviewThread, resolveReviewThread } from "./github.ts";
import { hasAgentAttributionLine, isTrustedAuthor, markdownProseLines } from "./operatorFeedback.ts";

/** The explicit closing-disposition marker (a line of its own in the agent's final reply). */
export const NANO_DISPOSITION_CLOSED_MARKER = "<!-- nano-disposition: closed -->";

function hasClosedDispositionLine(body: string): boolean {
  // Prose lines only: a marker inside a fenced/indented code example is not a disposition.
  return markdownProseLines(body).some((l) => l.trim() === NANO_DISPOSITION_CLOSED_MARKER);
}

/** True when `t` is an unresolved thread whose finding the loop already dispositioned (see above). Pure. */
export function hasRecordedDisposition(t: ReviewThread): boolean {
  if (t.isResolved || t.commentsTruncated || !t.id) return false;
  const root = t.bodies[0];
  const last = t.bodies[t.bodies.length - 1];
  if (root === undefined || last === undefined || t.bodies.length < 2) return false;
  if (hasAgentAttributionLine(root)) return false;
  if (!isTrustedAuthor(t.lastAssociation, t.lastLogin)) return false;
  return hasAgentAttributionLine(last) && hasClosedDispositionLine(last);
}

/** The node ids of the threads to resolve. Pure. */
export function convergedThreadIds(threads: readonly ReviewThread[]): string[] {
  return threads.filter(hasRecordedDisposition).flatMap((t) => (t.id ? [t.id] : []));
}

export type ThreadResolver = (threadId: string) => Promise<boolean | null>;

export interface ResolveGuards {
  /** Re-checked before EVERY mutation; `false` (or a throw) stops resolving (superseded job). */
  guard?: () => Promise<boolean>;
  /** Fresh thread read before EVERY mutation; the thread is resolved only if it still qualifies with
   * the same comment count as the snapshot. A `null`/throwing read stops resolving (fail closed). */
  reread?: () => Promise<ReviewThread[] | null>;
}

/** Resolve every dispositioned thread in `threads` and return the threads with the successfully
 * resolved ones marked `isResolved: true` (a failed or skipped resolve leaves the thread open). */
export async function resolveConvergedThreads(
  threads: ReviewThread[],
  resolve: ThreadResolver,
  guards: ResolveGuards = {},
): Promise<{ threads: ReviewThread[]; resolved: number }> {
  const done = new Set<string>();
  // The freshest observed thread set: re-reads REPLACE the snapshot so a new or reopened thread seen
  // mid-loop is never dropped from the result.
  let current = threads;
  for (const id of convergedThreadIds(threads)) {
    if (guards.reread) {
      const fresh = await guards.reread().catch(() => null);
      if (fresh === null) break;
      const before = threads.find((t) => t.id === id);
      current = fresh;
      const now = fresh.find((t) => t.id === id);
      if (!now || !before || !hasRecordedDisposition(now) || now.bodies.length !== before.bodies.length) continue;
    }
    // Ownership is re-checked AFTER the (awaited) re-read, immediately before the mutation.
    if (guards.guard && !(await guards.guard().catch(() => false))) break;
    if ((await resolve(id).catch(() => false)) === true) done.add(id);
  }
  if (guards.reread && done.size > 0) {
    // Final verification read: the authoritative post-mutation state. Unavailable → fail closed:
    // report the last observed state WITHOUT the unverified resolutions.
    const final = await guards.reread().catch(() => null);
    if (final === null) return { threads: current, resolved: 0 };
    return { threads: final, resolved: done.size };
  }
  return {
    threads: current.map((t) => (t.id && done.has(t.id) ? { ...t, isResolved: true } : t)),
    resolved: done.size,
  };
}

/** Live: read a PR's threads, resolve the dispositioned ones (each re-validated against a fresh read
 * right before its mutation), and report how many unresolved threads remain. `null` when unreadable. */
export async function resolveConvergedPrThreads(
  repo: string,
  number: number | string,
  token: string,
): Promise<{ resolved: number; remaining: number } | null> {
  const read = () => fetchReviewThreads(repo, number, token);
  const threads = await read().catch(() => null);
  if (threads === null) return null;
  const out = await resolveConvergedThreads(threads, (id) => resolveReviewThread(repo, number, id, token), { reread: read });
  return { resolved: out.resolved, remaining: out.threads.filter((t) => !t.isResolved).length };
}
