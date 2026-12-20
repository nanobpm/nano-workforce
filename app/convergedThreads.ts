// Resolve review threads the convergence loop already dispositioned (issue #1629).
//
// The review-round agent replies in-thread to every finding it fixes or declines, but resolving the
// thread is a separate GraphQL step it does not reliably take. On a repo that requires resolved
// conversations the merge is then BLOCKED by threads the loop already converged, and the merge stage
// hands the PR back into convergence / escalates over work that is done. This module is the ONE
// canonical place that turns a recorded disposition into a resolved thread, used by both the
// converge gate and the merge stage.
//
// A thread has a RECORDED DISPOSITION when its LAST comment is an agent-attributed reply
// (`<!-- nano-agent -->` on its own line) that follows a non-agent root — i.e. the loop answered the
// finding and nobody has said anything since. Everything else is left for review:
//   • no agent reply at all (no disposition),
//   • a later reviewer/human comment after the agent's reply (the conversation re-opened),
//   • an agent-rooted thread (e.g. a `nano-ack:` ack thread — owned by the ack protocol),
//   • a truncated comment read (we cannot see the last comment — fail closed),
//   • a thread without a node id (cannot be resolved).

import { fetchReviewThreads, type ReviewThread, resolveReviewThread } from "./github.ts";
import { hasAgentAttributionLine } from "./operatorFeedback.ts";

/** True when `t` is an unresolved thread whose finding the loop already dispositioned (see above). Pure. */
export function hasRecordedDisposition(t: ReviewThread): boolean {
  if (t.isResolved || t.commentsTruncated || !t.id) return false;
  const root = t.bodies[0];
  const last = t.bodies[t.bodies.length - 1];
  if (root === undefined || last === undefined || t.bodies.length < 2) return false;
  if (hasAgentAttributionLine(root)) return false;
  return hasAgentAttributionLine(last);
}

/** The node ids of the threads to resolve. Pure. */
export function convergedThreadIds(threads: readonly ReviewThread[]): string[] {
  return threads.filter(hasRecordedDisposition).flatMap((t) => (t.id ? [t.id] : []));
}

export type ThreadResolver = (threadId: string) => Promise<boolean | null>;

/** Resolve every dispositioned thread in `threads` and return the threads with the successfully
 * resolved ones marked `isResolved: true` (a failed resolve leaves the thread open — fail closed). */
export async function resolveConvergedThreads(threads: ReviewThread[], resolve: ThreadResolver): Promise<{ threads: ReviewThread[]; resolved: number }> {
  const done = new Set<string>();
  for (const id of convergedThreadIds(threads)) {
    if ((await resolve(id).catch(() => false)) === true) done.add(id);
  }
  return {
    threads: threads.map((t) => (t.id && done.has(t.id) ? { ...t, isResolved: true } : t)),
    resolved: done.size,
  };
}

/** Live: read a PR's threads, resolve the dispositioned ones, and report how many unresolved threads
 * remain. `null` when the threads are unreadable. */
export async function resolveConvergedPrThreads(
  repo: string,
  number: number | string,
  token: string,
): Promise<{ resolved: number; remaining: number } | null> {
  const threads = await fetchReviewThreads(repo, number, token).catch(() => null);
  if (threads === null) return null;
  const out = await resolveConvergedThreads(threads, (id) => resolveReviewThread(id, token));
  return { resolved: out.resolved, remaining: out.threads.filter((t) => !t.isResolved).length };
}
