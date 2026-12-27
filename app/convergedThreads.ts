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
// agent ONLY on a thread it fixed, never on a disputed one or one awaiting human input (agent attribution
// alone is NOT enough: every agent reply carries it), (b) is attributed to the agent, (c) is authored
// by a TRUSTED login (the marker is editable public text; an external author must not be able to
// close a maintainer's finding with it), and (d) follows a non-agent root. Everything else is left:
//   • no closing reply at all, or a later comment after it (the conversation re-opened),
//   • an agent-rooted thread (e.g. a `nano-ack:` ack thread — owned by the ack protocol),
//   • a truncated comment read (we cannot see the last comment — fail closed),
//   • a thread without a node id (cannot be resolved).
// Each resolution re-reads that ONE thread and re-checks ownership immediately before the mutation, so a
// reply that landed mid-loop, or a superseded job, never closes a live objection.

import { fetchReviewThreadById, fetchReviewThreads, type ReviewThread, resolveReviewThread } from "./github.ts";
import { classifyGithubError } from "./githubTransient.ts";
import { hasAgentAttributionLine, isTrustedAuthor, markdownProseLines, markdownProseLinesAt, startsMarkdownBlock } from "./operatorFeedback.ts";
import { isReviewGuideDeclineBody } from "./reviewGuide.ts";

/** The explicit closing-disposition marker (a line of its own in the agent's final reply). */
export const NANO_DISPOSITION_CLOSED_MARKER = "<!-- nano-disposition: closed -->";

/** True iff `body` carries the closing marker as a standalone PROSE line (canonical check: a marker
 * inside a fenced/indented/quoted example or mentioned inline is not a disposition). */
export function hasClosedDispositionLine(body: string): boolean {
  return markdownProseLines(body).some((l) => l.trim() === NANO_DISPOSITION_CLOSED_MARKER);
}

/** An AFFIRMATIVE statement disputing a finding (a reasoned won't-fix), anchored at the start of a
 * prose line, so a negated explanation ("This was not intentional; fixed") never matches. The softer
 * won't-change phrasings must END their clause (punctuation / end of line) or continue with a reason
 * ("Not changing this because the caller validates"), so a fix confirmation
 * ("Working as intended after fixing X", "Not fixing this would leave…") never matches. */
const DISPUTE_LINE_PATTERN =
  /^\s*(?:[*_]{1,2})?(?:declined|won'?t fix|will not fix|push(?:ing)? back|(?:i |we )?(?:strongly |respectfully )?disagree|false positive|(?:this |that |it )?(?:is not|isn'?t|'s not) (?:a|an) (?:bug|issue|problem)|not (?:a|an) (?:bug|issue)|(?:this is |it is |it's )?(?:intentional|by design))\b|^\s*(?:[*_]{1,2})?(?:(?:this is |it is |it's )?(?:working as (?:intended|designed)|expected behaviou?r)|not applicable(?: here| to (?:this|that|it))?|no (?:change|fix|action) (?:is )?(?:needed|required|necessary)|(?:leaving|keeping|keep|leave) (?:it|this|that) (?:as[- ]is|unchanged)|(?:this is |it is |it's )?out of scope(?: (?:for|of|in) (?:this|the) (?:pr|change|pull request))?|won'?t change(?: (?:it|this|that))?|will not change(?: (?:it|this|that))?|not (?:changing|going to change|fixing|going to fix)(?: (?:it|this|that))?)(?:[*_]{1,2})?\s*(?:[.;:,!—–]|\s-\s|$|(?:because|since|as|given (?:that|the))\b)/i;

/** True iff the reply affirmatively disputes the finding. Only prose lines count: quotes, HTML
 * quotations, fenced/indented code and HTML comments are examples, never a dispute. */
export function isDisputeReply(body: string): boolean {
  const prose = markdownProseLinesAt(body).map((p) => ({ index: p.index, text: p.text.replace(/<!--[\s\S]*?-->/g, "") }));
  // Soft-wrapped prose (issue #1749): each line is evaluated TOGETHER with its continuation lines up
  // to the paragraph boundary (a blank line, or a non-prose line breaking source adjacency), so a
  // refusal or a completion report wrapped across lines reads as the rendered sentence. Every line
  // still starts its own candidate, preserving line-start detection.
  return prose.some((p, i) => {
    if (p.text.trim() === "") return false;
    // An ATX heading's text is prose too: strip its marker so "# Not changing this" still reads as a refusal.
    // A list item's text is prose too: strip its marker ("- Not changing this", "1. Not changing this"),
    // and a heading's optional closing sequence ("# Not changing this #").
    const parts = [stripBlockMarker(p.text).replace(/\\$/, "")];
    // A heading is a single-line block: nothing continues it. A block start (heading, list item,
    // rule, quote, fence) on the next line opens a new block, so it is never a continuation.
    const joinable = (k: number) =>
      prose[k].index === prose[k - 1].index + 1 &&
      prose[k].text.trim() !== "" &&
      !HARD_BREAK.test(prose[k - 1].text) &&
      !/^ {0,3}#{1,6}(?:\s|$)/.test(prose[k - 1].text) &&
      !startsMarkdownBlock(prose[k].text);
    for (let k = i + 1; k < prose.length && joinable(k); k++) {
      parts.push(prose[k].text.trim().replace(/\\$/, ""));
    }
    // A complete refusal on its own line followed by a NEW sentence ("Not changing this\nThe caller
    // already validates.") stays a refusal: the explanation never erases it (issue #1749). A line
    // ending on a reason connector ("… because\nI fixed X") is a wrapped clause, judged joined below.
    if (parts.length > 1 && /^[A-Z]/.test(parts[1])) {
      const own = DISPUTE_LINE_PATTERN.exec(parts[0]);
      if (own !== null && !/(?:because|since|as|given (?:that|the))$/i.test(own[0])) return true;
    }
    const l = parts.join(" ");
    const m = DISPUTE_LINE_PATTERN.exec(l);
    if (m === null) return false;
    // A "because/since …" continuation that reports a COMPLETED fix ("Working as intended because I
    // fixed the cache key") explains a remediation, not a refusal (issue #1749). The completion
    // report must OPEN the reason: one buried in a hypothetical ("because if I fixed it, …") is a refusal.
    return !(/(?:because|since|as|given (?:that|the))$/i.test(m[0]) && COMPLETED_FIX_PATTERN.test(l.slice(m[0].length).trimStart()));
  });
}

/** The line's prose with any list-item marker, heading opener and closing ATX sequence removed. */
function stripBlockMarker(text: string): string {
  const heading = /^ {0,3}#{1,6}(?:\s+|$)/.test(text);
  let out = text.replace(/^ {0,3}#{1,6}(?:\s+|$)/, "").replace(/^\s*(?:[-+*]|\d{1,9}[.)])\s+/, "");
  if (heading) out = out.replace(/(?:^|\s+)#+\s*$/, "");
  return out.trim();
}

/** A Markdown hard break (two+ trailing spaces, or a trailing backslash) ends the rendered line, so
 * the next source line is NOT a soft-wrap continuation (issue #1749). */
const HARD_BREAK = /(?: {2,}|\\)$/;

/** A first-person report of a completed remediation ("I fixed", "we've addressed", "it was fixed").
 * A negated / non-remediation object ("I fixed neither issue", "I changed my mind", "fixed nothing")
 * reports no fix, so it is rejected (issue #1749). A passive report needs a completed-remediation
 * tense and verb ("it was fixed", "it has been addressed"): present passives and behaviour verbs
 * ("it is updated by the caller", "it was updated on every request") describe existing behaviour. */
const COMPLETED_FIX_PATTERN =
  /^(?:(?:i|we)(?:'ve| have)?\s+(?:now\s+|already\s+)?(?:fixed|addressed|corrected|changed|updated|patched|resolved)|(?:it|this|that) (?:was|has been|is now)\s+(?:now\s+|already\s+)?(?:fixed|addressed|corrected|patched|resolved)|(?:it|this|that) is (?:fixed|addressed|corrected|patched|resolved) now)\b(?![-\w])(?!\s+(?:neither|nothing|none|no|not|never|(?:my|our) (?:mind|minds|view|position))\b)/i;

/** True iff an agent reply contests the finding as a human decision: an affirmative dispute that is NOT a
 * decline under the review guide's caps ({@link isReviewGuideDeclineBody}, issue #1948). The ONE check
 * shared by thread auto-resolution and thread routing. */
export function isContestingReply(body: string): boolean {
  return isDisputeReply(body) && !isReviewGuideDeclineBody(body);
}

/** True when `t` is an unresolved thread whose finding the loop already dispositioned (see above). Pure. */
export function hasRecordedDisposition(t: ReviewThread): boolean {
  if (t.isResolved || t.commentsTruncated || !t.id) return false;
  const root = t.bodies[0];
  const last = t.bodies[t.bodies.length - 1];
  if (root === undefined || last === undefined || t.bodies.length < 2) return false;
  if (hasAgentAttributionLine(root)) return false;
  if (!isTrustedAuthor(t.lastAssociation, t.lastLogin)) return false;
  // A DISPUTED finding is a human decision (issue #1701): never auto-resolve it, so the routing
  // policy escalates it instead of the dispute silently closing the thread.
  // Any NON-agent reply (a reviewer or human pushing back, e.g. "the issue is still present") is a
  // live conversation the agent's closing marker must not paper over — leave it for routing.
  // A decline under the review guide's caps (issue #1948 — a nit over the cap, a re-raised declined point)
  // is the repo's own policy, not a contested finding: it closes like a fix.
  if (t.bodies.slice(1).some((b) => !hasAgentAttributionLine(b) || isContestingReply(b))) return false;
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
  /** Fresh read of ONE thread (by node id) before its mutation; it is resolved only if it still
   * qualifies with the same comment count as the snapshot. `null` (thread gone / unreadable) stops
   * resolving (fail closed); a THROW propagates (a transient error reaches the caller's retry path). */
  rereadThread?: (threadId: string) => Promise<ReviewThread | null>;
  /** ONE full read after the mutations — the authoritative post-mutation state (new/reopened threads
   * included). `null` fails closed (unverified resolutions dropped); a THROW propagates. */
  rereadAll?: () => Promise<ReviewThread[] | null>;
}

/** Resolve every dispositioned thread in `threads` and return the threads with the successfully
 * resolved ones marked `isResolved: true` (a failed or skipped resolve leaves the thread open). */
export async function resolveConvergedThreads(
  threads: ReviewThread[],
  resolve: ThreadResolver,
  guards: ResolveGuards = {},
): Promise<{ threads: ReviewThread[]; resolved: number }> {
  const done = new Set<string>();
  let current = threads;
  // Any per-thread re-read that replaced the snapshot means the PR moved under us (e.g. a thread was
  // resolved elsewhere while a new one appeared), so the full reconciliation must run even with no
  // mutation of our own.
  let snapshotChanged = false;
  for (const id of convergedThreadIds(threads)) {
    if (guards.rereadThread) {
      const now = await guards.rereadThread(id);
      if (now === null) break;
      const before = threads.find((t) => t.id === id);
      if (!before || JSON.stringify(before) !== JSON.stringify(now)) snapshotChanged = true;
      current = current.map((t) => (t.id === id ? now : t));
      if (!before || now.id !== id || !hasRecordedDisposition(now) || now.bodies.length !== before.bodies.length) continue;
    }
    // Ownership is re-checked AFTER the (awaited) re-read, immediately before the mutation.
    // A TRANSIENT failure (network, timeout, 5xx, rate limit) propagates so the caller re-polls instead
    // of treating the blip as a definitive "not resolved" (issue #1661); a definitive one fails closed.
    if (guards.guard && !(await guards.guard().catch(definitively(false)))) break;
    if ((await resolve(id).catch(definitively(false))) === true) done.add(id);
  }
  if (guards.rereadAll && (done.size > 0 || snapshotChanged)) {
    // Final verification read. Unavailable → fail closed: retain the ORIGINAL blocking state (a
    // partially re-read snapshot may hide threads that appeared since), without unverified resolutions.
    const final = await guards.rereadAll();
    if (final === null) return { threads, resolved: 0 };
    return { threads: final, resolved: done.size };
  }
  return {
    threads: current.map((t) => (t.id && done.has(t.id) ? { ...t, isResolved: true } : t)),
    resolved: done.size,
  };
}

/** A catch handler that rethrows a TRANSIENT GitHub failure and maps a definitive one to `value`. */
function definitively<T>(value: T): (err: unknown) => T {
  return (err) => {
    if (classifyGithubError(err).transient) throw err;
    return value;
  };
}

/** What the merge stage does with a `review-threads` verdict after trying to resolve dispositioned
 * threads (issue #1661): `repoll` when no unresolved thread remains OR the attempt hit a TRANSIENT
 * GitHub failure (the next poll retries — never spend a review round on a blip); `handoff` back to
 * convergence when threads remain, the state is unreadable, or the failure is definitive. */
export async function threadHealRoute(
  heal: () => Promise<{ resolved: number; remaining: number } | null>,
): Promise<"repoll" | "handoff"> {
  try {
    const healed = await heal();
    return healed !== null && healed.remaining === 0 ? "repoll" : "handoff";
  } catch (err) {
    return classifyGithubError(err).transient ? "repoll" : "handoff";
  }
}

/** Live: read a PR's threads, resolve the dispositioned ones (each re-validated against a fresh read
 * right before its mutation), and report how many unresolved threads remain. `null` when unreadable. */
export async function resolveConvergedPrThreads(
  repo: string,
  number: number | string,
  token: string,
  guard?: () => Promise<boolean>,
): Promise<{ resolved: number; remaining: number } | null> {
  const read = () => fetchReviewThreads(repo, number, token);
  const threads = await read();
  if (threads === null) return null;
  const out = await resolveConvergedThreads(threads, (id) => resolveReviewThread(repo, number, id, token), {
    rereadThread: (id) => fetchReviewThreadById(id, token),
    rereadAll: read,
    ...(guard ? { guard } : {}),
  });
  return { resolved: out.resolved, remaining: out.threads.filter((t) => !t.isResolved).length };
}
