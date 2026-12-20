// Upstream routing of unresolved review threads at the converge gate (issue #1701).
//
// Operators were asked to hand-route ordinary actionable review threads in most sweeps. This module
// is the ONE classifier that splits each unresolved SUBSTANTIVE reviewer thread (not an ack thread,
// not operator feedback, not a run-own thread — those keep their existing routes) into:
//   • ROUTINE — a current, undisputed, actionable finding. It routes to the existing bounded
//     fix/reply workflow (the review-round agent, budgeted by `ackRetryMax`), never to a human.
//   • ESCALATE — a true human decision: a disputed finding, a sensitive change, a design choice, a
//     repeated failed remediation, or a thread whose comments could not all be read. The escalation
//     reason carries the thread links and the previous actions recorded on the thread.
// Nothing is dismissed here: every thread keeps BLOCKING convergence until GitHub reports it
// resolved — this only decides who is asked to dispose of it. The merge gates are untouched.
// Distinct from #1661 (retrying the resolution of already-dispositioned threads).

import { hasClosedDispositionLine, isDisputeReply } from "./convergedThreads.ts";
import type { ReviewThread } from "./github.ts";
import { hasAgentAttributionLine, markdownProseLines } from "./operatorFeedback.ts";

/** Paths whose change is sensitive enough that a reviewer finding on them is a human decision. */
const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /^\.github\/workflows\//,
  /^db\/migrations\//,
  /(^|\/)\.releaserc(\.json)?$/,
  /(^|\/)SECURITY\.md$/i,
  /(^|\/)CODEOWNERS$/,
  /(^|\/)\.npmrc$/,
  /(^|\/)package-lock\.json$/,
];

/** Root-comment prose that asks for a design choice rather than a mechanical fix. */
const DESIGN_CHOICE_PATTERN =
  /\b(design (choice|decision)|architectur(e|al) (choice|decision|concern)|trade-?off|should (we|this|the team) (instead|consider|decide)|product decision|needs? (a )?(human|maintainer|team) decision)\b/i;

/** Root-comment prose that explicitly hands the finding to a human (issue #1749), phrased without
 * the design-choice vocabulary above, e.g. "please escalate", "a maintainer should decide". */
const HANDOFF_PATTERN =
  /\b(please escalate\b|escalat(e|ing) (this|it|to)|please (ask|check with|confirm with|consult|loop in|ping) (a |the )?(human|maintainer|owner|operator|team)|(human|maintainer|owner|operator) (review|judgement|judgment|input|sign-?off|approval|decision) (is )?(needed|required|necessary)|requires? (a )?(human|maintainer|owner|operator)|(needs?|requires?) (an? )?(human|maintainer|owner|operator) to (decide|confirm|review|weigh in)|(a |the )?(human|maintainer|owner|operator|team) should (decide|confirm|weigh in)|defer (this )?to (a |the )?(human|maintainer|owner|operator|team)|do not (auto-?)?fix|don'?t (auto-?)?fix|leave (this|it) for (a |the )?(human|maintainer|owner|operator))\b/i;

/** True iff the root's PROSE asks for a human handoff. Fenced/indented/quoted examples, HTML comments
 * and inline code spans are examples (e.g. a suggested `Do not auto-fix` message), never a request. */
export function requestsHandoff(root: string): boolean {
  return markdownProseLines(root)
    .map((l) => l.replace(/<!--[\s\S]*?-->/g, "").replace(/`[^`]*`/g, ""))
    .some((l) => HANDOFF_PATTERN.test(l));
}

export { isDisputeReply };

/** True iff the reply evidences a completed remediation attempt (not a mere progress update): a
 * STANDALONE prose closing marker — the canonical check shared with thread auto-resolution. */
export function isRemediationAttempt(body: string): boolean {
  return hasClosedDispositionLine(body);
}

/** Agent remediation attempts on one still-open thread after which it is a repeated failure. */
export const MAX_THREAD_ATTEMPTS = 2;

export type ThreadRoute = { route: "remediate" } | { route: "escalate"; reason: string };

export interface RoutedThread {
  /** Stable dedupe key: `<path>::<full normalised root finding>` — one material finding counts once. */
  key: string;
  /** Discussion links of EVERY constituent thread of this (deduplicated) finding. */
  links: string[];
  label: string;
  /** Previous actions recorded on the thread (agent replies), newest last. */
  previousActions: string[];
  route: ThreadRoute;
}

/** Normalise a finding's prose so the same material finding re-posted on a later head dedupes. The
 * WHOLE normalised root is the key (issue #1749): a truncated prefix merged distinct defects that
 * share a path and an opening boilerplate. */
export function findingKey(thread: Pick<ReviewThread, "path" | "bodies">): string {
  const root = (thread.bodies[0] ?? "").toLowerCase().replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim();
  return `${thread.path ?? ""}::${root}`;
}

function firstLine(body: string): string {
  const line = body.split("\n").find((l) => l.trim() !== "" && !l.trim().startsWith("<!--")) ?? "";
  const t = line.trim();
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

/** Classify ONE unresolved substantive thread. Pure; fails CLOSED (escalates) on a partial read. */
export function classifyThread(thread: ReviewThread): ThreadRoute {
  if (thread.commentsTruncated === true) {
    return { route: "escalate", reason: "not every comment could be read (fail closed)" };
  }
  const replies = thread.bodies.slice(1);
  const agentReplies = replies.filter((b) => hasAgentAttributionLine(b));
  if (replies.some((b) => !hasAgentAttributionLine(b))) {
    return { route: "escalate", reason: "disputed: a reviewer or human replied in the thread" };
  }
  if (agentReplies.some(isDisputeReply)) {
    return { route: "escalate", reason: "disputed: the run contests the finding" };
  }
  const attempts = agentReplies.filter(isRemediationAttempt).length;
  if (attempts >= MAX_THREAD_ATTEMPTS) {
    return { route: "escalate", reason: `repeated failed attempts: ${attempts} remediations left it open` };
  }
  const path = thread.path ?? "";
  if (path !== "" && SENSITIVE_PATH_PATTERNS.some((p) => p.test(path))) {
    return { route: "escalate", reason: `sensitive change (${path})` };
  }
  if (DESIGN_CHOICE_PATTERN.test(thread.bodies[0] ?? "")) {
    return { route: "escalate", reason: "design choice" };
  }
  if (requestsHandoff(thread.bodies[0] ?? "")) {
    return { route: "escalate", reason: "explicit human handoff requested" };
  }
  return { route: "remediate" };
}

/** Route every unresolved substantive thread, deduplicated by material finding. A duplicate takes
 * the STRICTER route (escalate wins), so dedupe can never hide an escalation — and the merged entry
 * keeps EVERY constituent thread's link and previous actions, so no discussion or history is lost. */
export function routeThreads(threads: readonly ReviewThread[], repo: string, prNumber: number): RoutedThread[] {
  const byKey = new Map<string, RoutedThread>();
  for (const t of threads) {
    if (t.isResolved) continue;
    const key = findingKey(t);
    const id = t.commentIds?.[0];
    const link = id ? `https://github.com/${repo}/pull/${prNumber}#discussion_r${id}` : null;
    const routed: RoutedThread = {
      key,
      links: link ? [link] : [],
      label: `${t.path ?? "(general)"}: ${firstLine(t.bodies[0] ?? "")}`,
      previousActions: t.bodies.slice(1).map(firstLine),
      route: classifyThread(t),
    };
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, routed);
      continue;
    }
    const stricter = prior.route.route === "remediate" && routed.route.route === "escalate" ? routed : prior;
    byKey.set(key, {
      ...stricter,
      links: [...prior.links, ...routed.links.filter((l) => !prior.links.includes(l))],
      previousActions: [...prior.previousActions, ...routed.previousActions],
    });
  }
  return [...byKey.values()];
}

function describe(r: RoutedThread): string {
  const why = r.route.route === "escalate" ? r.route.reason : "routine";
  const where = r.links.length > 0 ? r.links.join(", ") : r.label;
  const prev = r.previousActions.length > 0 ? `previous actions: ${r.previousActions.join(" | ")}` : "no previous actions";
  return `${where} — ${why}; ${prev}`;
}

/** The gate-facing view of the escalating threads: one label each, with link and prior actions. */
export function threadEscalations(routed: readonly RoutedThread[]): { label: string }[] {
  return routed.filter((r) => r.route.route === "escalate").map((r) => ({ label: describe(r) }));
}

/** The gate-facing view of the ROUTINE threads, so a budget-exhausted escalation still shows the
 * human every thread's link and the actions already taken on it. */
export function routineThreads(routed: readonly RoutedThread[]): { label: string }[] {
  return routed.filter((r) => r.route.route === "remediate").map((r) => ({ label: describe(r) }));
}
