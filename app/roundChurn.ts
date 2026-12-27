// Non-converging churn guard — the canonical, testable detector the `pr.progress-check` worker uses
// to escalate a review loop that is making head-advancing "progress" every round yet never reaches a
// fixed point (issue #870, reworked by issue #1869).

import { markdownProseLines } from "./operatorFeedback.ts";
//
// The no-progress guard in app/roundProgress.ts catches the OTHER failure mode: an `addressed` round
// whose PR head did NOT advance. Churn is the opposite shape — EVERY round pushes a commit, yet the
// reviewer keeps finding new problems in the SAME file, head after head, until `maxRounds`.
//
// The signal is the PR's REVIEW FINDINGS, not the round agent's summary (#1869): on a real churning
// PR, 27 of 34 inline findings landed on one file while only 3 of 20 round summaries named it, so a
// summary-mined detector never fired. Each inline review comment that opens a thread is a finding,
// attributed to the head it was made on (`original_commit_id`) and the file it names (`path`).
// Resolved and outdated threads still count — a churning loop resolves every thread it touches — and
// the PR author's own comments (the agent posts under the operator's account) never do.
//
// The window runs over REVIEWED HEADS, not rounds: a round that only waits for a review contributes no
// head, so it neither counts toward nor resets the streak. Churn = the same file received findings on
// EVERY one of the last `window` reviewed heads. Requiring the file in every head keeps normal
// convergence (findings moving between areas) from escalating early.

/** How many consecutive REVIEWED HEADS must all carry findings in the same file before the loop is
 * declared non-converging. Kept at 4 (#870's threshold): #1869 asked for the window to be chosen from
 * a replay over nwf's recorded PR history, which is not readable from the agent environment that
 * implemented it, so the original value stands. The replayed fixtures (camunda/c8ctl PRs 1644 and
 * 1656) fire at their 4th reviewed head instead of running to the 20-round cap. */
export const CHURN_WINDOW = 4;

/** One inline review comment, projected to the fields churn detection reads. */
export interface ReviewFinding {
  /** The file the comment is on. */
  readonly path: string | null | undefined;
  /** The head the comment was made on (`original_commit_id`, stable even once the thread is outdated). */
  readonly commit: string | null | undefined;
  /** ISO creation time — orders heads and applies the post-answer reset. */
  readonly createdAt: string | null | undefined;
  /** The commenter's login. */
  readonly author: string | null | undefined;
  /** True for a reply inside an existing thread (not a new finding). */
  readonly isReply: boolean;
  /** True for a dedicated `nano-ack:` acknowledgement root (the canonical recognizer, `isAckBody`).
   * On a contributor-authored PR the agent posts acks under the operator's login, so the PR-author
   * filter cannot exclude them; they are never reviewer findings. Optional: absent = not an ack. */
  readonly isAck?: boolean;
  /** The comment's id (REST `id`). Optional: only needed to link a scope-limit reply to its thread. */
  readonly id?: number | null;
  /** The thread root a reply belongs to (REST `in_reply_to_id`). Optional. */
  readonly inReplyTo?: number | null;
  /** True for a reply that declines its thread as OUTSIDE a stated threat model / scope limit
   * ({@link isScopeLimitBody}, issue #1871) AND was posted by a trusted human account (owner / member /
   * collaborator — the agent posts under the operator's login; `toReviewFinding` enforces this from
   * GitHub's `author_association`). Its thread's root is then not a churn finding. */
  readonly scopeLimit?: boolean;
  /** True for a trusted reply that declines its thread under the review guide's caps (a nit over the cap
   * or a re-raised declined point — `isReviewGuideDeclineBody`, issue #1948). Like `scopeLimit`, its
   * thread's root is then not a churn finding. */
  readonly guideDecline?: boolean;
  /** True for a finding labelled as a style/naming nit (`isNitBody`, issue #1948) — round metrics only. */
  readonly nit?: boolean;
}

/** The marker a round agent puts at the START of a line of its thread reply when a finding lies outside
 * a stated threat model or scope limit (issue #1871): `nano-scope-limit: <the cited limit>`. */
export const SCOPE_LIMIT_MARKER = "nano-scope-limit:";

/** Pure: whether a review-comment body declines its thread as out of a stated limit — a line that STARTS
 * with {@link SCOPE_LIMIT_MARKER} followed by the cited limit. Only rendered PROSE counts: a marker in a
 * `>` quote, a fenced/indented code block, an HTML comment or a `<blockquote>`/`<pre>` block is an
 * illustration, not a declaration (the canonical {@link markdownProseLines} filter). */
export function isScopeLimitBody(body: string | null | undefined): boolean {
  if (typeof body !== "string") return false;
  return markdownProseLines(body).some((l) => {
    const t = l.trimStart();
    return t.toLowerCase().startsWith(SCOPE_LIMIT_MARKER) && t.slice(SCOPE_LIMIT_MARKER.length).trim() !== "";
  });
}

/** The PR's review-finding history as read from GitHub. A reader returns `null` when unreadable. */
export interface ReviewFindingHistory {
  /** The PR author's login: their comments are replies/acks, never reviewer findings. */
  readonly prAuthor: string | null;
  readonly comments: readonly ReviewFinding[];
}

/** The churn verdict. `churning:false` is the common case (continue the loop). */
export interface ChurnResult {
  readonly churning: boolean;
  readonly file?: string;
  /** How many reviewed heads are in the window (all of which drew findings on `file`). */
  readonly heads?: number;
  /** How many reviewer findings `file` received over those heads. */
  readonly findings?: number;
  /** True when an earlier answered churn escalation on this PR named the same file (#1871). */
  readonly repeat?: boolean;
  readonly question?: string;
}

/** One reviewed head: its commit, when its first finding landed, and the finding count per file. */
export interface ReviewedHead {
  readonly commit: string;
  readonly firstAt: number;
  readonly files: ReadonlyMap<string, number>;
}

/** Clock-skew tolerance for the churn-reset cutoff (issue #1875). The cutoff is an app-recorded time
 * (round end / human answer) compared with GitHub's comment `createdAt` — two different clocks. */
export const CHURN_RESET_SKEW_MS = 120_000;

/** Group the new reviewer findings (thread-opening comments not authored by the PR author) by the
 * head they were made on, ordered oldest→newest by each head's first finding. A human scope decision at
 * `resetAfterMs` restarts the clock, anchored on reviewed HEADS rather than raw timestamps (issue #1875):
 * a head that drew any finding clearly before the cutoff (beyond {@link CHURN_RESET_SKEW_MS}) is a
 * pre-reset head and is dropped entirely — even its later findings; every other head counts in full, so
 * clock skew between the app and GitHub cannot discard findings made just after the answer. Pure. */
export function reviewedHeads(history: ReviewFindingHistory, resetAfterMs = 0, skewMs = CHURN_RESET_SKEW_MS): ReviewedHead[] {
  const author = (history.prAuthor ?? "").toLowerCase();
  // ONE eligibility filter for both passes (the reset pass and the grouping pass): a comment that is
  // not a reviewer finding (reply, ack root, PR-author comment, no path/commit/time) must never mark a
  // head pre-reset, or an ignored old comment could discard a head whose real findings come later.
  const findings: { c: ReviewFinding; path: string; commit: string; at: number }[] = [];
  for (const c of history.comments) {
    if (c.isReply || c.isAck === true) continue;
    if (author !== "" && (c.author ?? "").toLowerCase() === author) continue;
    const path = typeof c.path === "string" ? c.path.trim() : "";
    const commit = typeof c.commit === "string" ? c.commit.trim() : "";
    const at = Date.parse(c.createdAt ?? "");
    if (path === "" || commit === "" || Number.isNaN(at)) continue;
    findings.push({ c, path, commit, at });
  }
  const preReset = new Set<string>();
  if (resetAfterMs > 0) {
    for (const f of findings) if (f.at <= resetAfterMs - skewMs) preReset.add(f.commit);
  }
  // Threads declined as outside a stated limit (#1871): the reply that cites the limit removes its root
  // from the signal, so an out-of-scope finding never pushes the loop toward a churn escalation.
  const declined = new Set<number>();
  for (const c of history.comments) {
    if (c.isReply && (c.scopeLimit === true || c.guideDecline === true) && typeof c.inReplyTo === "number") declined.add(c.inReplyTo);
  }
  const byCommit = new Map<string, { firstAt: number; files: Map<string, number> }>();
  for (const { c, path, commit, at } of findings) {
    if (preReset.has(commit)) continue;
    // The head is registered even when its finding is declined: a reviewed head stays in the window
    // (with no finding on that file), so declining it BREAKS a streak instead of hiding the head and
    // letting the heads either side of it look consecutive (A,A,A,B,A must not read as four A heads).
    let head = byCommit.get(commit);
    if (head === undefined) {
      head = { firstAt: at, files: new Map() };
      byCommit.set(commit, head);
    }
    head.firstAt = Math.min(head.firstAt, at);
    if (typeof c.id === "number" && declined.has(c.id)) continue;
    head.files.set(path, (head.files.get(path) ?? 0) + 1);
  }
  return [...byCommit.entries()]
    .map(([commit, h]) => ({ commit, firstAt: h.firstAt, files: h.files }))
    .sort((a, b) => a.firstAt - b.firstAt || a.commit.localeCompare(b.commit));
}

/** The human-facing escalation question, framed as a SCOPE decision with concrete choices. `repeat`
 * is true when an earlier churn escalation on this PR already named the same file and was answered
 * (issue #1871): the question then changes — a plain retry is no longer offered. */
export function churnQuestion(file: string, heads: number, findings: number, repeat = false): string {
  const lead =
    `Convergence is not converging: the reviewer left ${findings} finding(s) on \`${file}\` across the ` +
    `last ${heads} reviewed heads — every head in that window drew new findings in the same file, with ` +
    `no fixed point in sight`;
  if (repeat) {
    return (
      `${lead}. This file ALREADY churned on this PR and an earlier decision did not stop it, so another ` +
      `round of the same kind is not an option. Choose one: (a) SIMPLIFY the design of \`${file}\` so the ` +
      `class of defect behind these findings cannot occur; (b) ACCEPT A STATED LIMIT — write the limit ` +
      `(threat model / scope boundary) the PR accepts and why; findings outside it are answered by citing it ` +
      `and resolved; or (c) SPLIT the rest into a follow-up issue and let this PR converge on its current ` +
      `scope. Reply with the choice (and the limit or the follow-up scope) to resume the loop.`
    );
  }
  return (
    `${lead} (a contested surface whose findings never end, e.g. a fail-closed analyzer ` +
    `whose bypass forms are unbounded). Rather than burn more rounds, this needs a human SCOPE decision: ` +
    `(a) narrow or simplify the contested surface in \`${file}\`; (b) defer the remaining findings ` +
    `to a follow-up issue and accept the current state as non-blocking; or (c) accept the residual ` +
    `findings as non-blocking and let the loop converge. Reply with the decision to resume the loop.`
  );
}

/** Detect non-converging churn over a PR's review-finding history.
 *
 * `history == null` (GitHub unreadable) fails OPEN. `resetAfterMs` is the time of the last answered
 * churn escalation on this run (0 = none): findings at or before it are ignored, so churn can only fire
 * again after a fresh window of same-file heads accumulates past the human's decision. `priorFiles` are
 * the files earlier ANSWERED churn escalations on this PR named: a repeat on one of them asks the
 * changed question (issue #1871). */
export function detectChurn(
  history: ReviewFindingHistory | null | undefined,
  window: number = CHURN_WINDOW,
  resetAfterMs = 0,
  priorFiles: ReadonlySet<string> = new Set(),
): ChurnResult {
  if (history == null || window < 1) return { churning: false };
  const heads = reviewedHeads(history, resetAfterMs);
  if (heads.length < window) return { churning: false };
  const recent = heads.slice(-window);
  let common = new Set(recent[0]?.files.keys() ?? []);
  for (const h of recent.slice(1)) common = new Set([...common].filter((f) => h.files.has(f)));
  if (common.size === 0) return { churning: false };
  // Deterministic choice: the most-hit file, then lexicographic — stable across redeliveries.
  const count = (f: string): number => recent.reduce((n, h) => n + (h.files.get(f) ?? 0), 0);
  const [file] = [...common].sort((a, b) => count(b) - count(a) || a.localeCompare(b));
  if (file === undefined) return { churning: false };
  const findings = count(file);
  const question = churnQuestion(file, recent.length, findings, priorFiles.has(file));
  return { churning: true, file, heads: recent.length, findings, repeat: priorFiles.has(file), question };
}
