// The closer-look ASSESSOR (issue #1398): an agent, not a human, handles a thread-less "Needs a
// closer look" verdict.
//
// Before #1398 every head-current 🔵 "Needs a closer look" verdict with no open thread escalated to a
// human (issue #1176) and only a `nano-assessment: accept <sha>` PR comment or a new head cleared it.
// Most of those were either a real, narrow defect or a trade-off worth a follow-up issue — both
// decisions an agent can make. The converge-gate now routes such a verdict to the `senior:closer-look-assess`
// agent (resources/prompts/closer-look-assess.md), and `pr.apply-closer-look-assessment` applies its
// decision through this module:
//
//   - send-back — a real defect in this change: the loop gets a NARROW instruction (the bounded
//                 ack-only agent round with `operatorFeedbackBrief`), fix exactly this + a test.
//   - accept    — a trade-off / pre-existing / docs-only / coverage nice-to-have: file a follow-up issue
//                 labelled `deferred-from-review`, then post
//                 `nano-assessment: accept <sha7> — <reason> Follow-up: <url>` (the gate's ONE acceptance
//                 channel, so re-entry clears the verdict through the canonical path).
//   - escalate  — SECURITY concerns (and anything the assessor cannot decide) still go to a human, with the
//                 assessor's analysis attached. More than {@link CLOSER_LOOK_SEND_BACK_CAP} send-backs on
//                 one PR also escalates (churn guard).
//
// Every decision is recorded per (PR, head) in `closer_look_assessments` (migration 180), shown by
// `nwf show`. A repo turns the assessor off with `closerLookAssessor: false` in its merge-protocol
// descriptor, which restores the #1176 human assessment.
import { createHash } from "node:crypto";
import type { DataLayer } from "@nanobpm/urban";
import { markerScanSince, securityTermIn, withKeyLock } from "./autoAccept.ts";
import { writeCloserLook } from "./closerLook.ts";
import { DEFERRED_LABEL, DEFERRED_LABEL_COLOR, DEFERRED_LABEL_DESCRIPTION, recordDeferredFollowUp } from "./deferredFollowUp.ts";
import { assessmentAcceptMarker, assessmentQuestion } from "./humanAssessment.ts";
import { parseIssue } from "./issueParse.ts";
import { AUTO_ACCEPT_NOTE_MARKER } from "./operatorFeedback.ts";
import { parseReviewHead, reviewHeadToken } from "./reviewWait.ts";

/** A PR may be sent back by the assessor at most this many times; the next send-back escalates. */
export const CLOSER_LOOK_SEND_BACK_CAP = 2;

/** The label every assessor-filed follow-up issue carries. */

/** Hidden marker on the assessor's acceptance comment (provenance, and per-(PR, head) dedupe). */
export function assessorCommentMarker(prKey: string, head: string): string {
  return `<!-- nwf:closer-look-assessor ${prKey}@${head} -->`;
}

/** Hidden marker on the assessor's follow-up issue body (provenance). */
export function assessorFollowUpMarker(prKey: string, head: string): string {
  return `<!-- nwf:closer-look-followup ${prKey}@${head} -->`;
}

/** Pure: a stable hash of the exact review body the assessor assessed (issue #1994). An acceptance is
 *  bound to (head, review body): a newer, different "Needs a closer look" review on the SAME commit is
 *  a new verdict the earlier acceptance never saw. CRLF is normalised and outer whitespace trimmed. */
export function reviewBodyHash(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 16);
}

/** The merge-audit token binding an assessor acceptance to the assessed review body's hash. */
export function reviewBodyToken(reviewHash: string): string {
  return `[review ${reviewHash}]`;
}

/** Pure: does this assessor `assessment-accepted` audit detail bind to `reviewBody`? The token must END the
 *  detail (earlier text is agent-supplied, so a token inside it proves nothing); a missing one fails CLOSED. */
export function assessorAuditMatchesReview(detail: string, reviewBody: string): boolean {
  return detail.trimEnd().endsWith(reviewBodyToken(reviewBodyHash(reviewBody)));
}

/** Pure: does a merge-audit row already record an acceptance of `reviewBody` on `head`? THE one rule for the
 *  merge backstop and the draft-promotion check (issue #2051). A steward's row never counts: its grant is live
 *  and must be re-read (`loadStewardGrants`). An assessor's row counts only for the review body it assessed. */
export function auditRecordsAcceptance(rows: readonly Record<string, unknown>[], head: string, reviewBody: string): boolean {
  return rows.some((r) => {
    const method = String(r.method ?? "");
    const detail = typeof r.detail === "string" ? r.detail : null;
    return (
      String(r.outcome ?? "") === "assessment-accepted" &&
      method !== "steward-assessment" &&
      parseReviewHead(detail) === head &&
      (method !== "closer-look-assessor" || assessorAuditMatchesReview(detail ?? "", reviewBody))
    );
  });
}

export type AssessorDecision = "accept" | "send-back" | "escalate";

/** The assessor agent's raw result, normalised. */
export interface Assessment {
  decision: AssessorDecision;
  category: string;
  reason: string;
  instruction: string;
  followUpTitle: string;
  followUpBody: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Concern categories that ALWAYS escalate to a human, whatever the assessor decided. */
const SECURITY_CATEGORIES: ReadonlySet<string> = new Set([
  "security",
  "authentication",
  "authorization",
  "secret",
  "secrets",
  "session",
  "cookie",
  "sandbox",
  "sandbox-escape",
  "injection",
]);

/** Pure: is this assessor category a security concern (always a human)? */
export function isSecurityCategory(category: string): boolean {
  return SECURITY_CATEGORIES.has(category.trim().toLowerCase());
}

/** Pure: normalise the agent's result variables. An unknown decision, a send-back with no instruction,
 *  or an accept with no reason FAILS CLOSED to escalate — an unparseable assessment never lands a head. */
export function normaliseAssessment(raw: {
  decision?: unknown;
  category?: unknown;
  reason?: unknown;
  instruction?: unknown;
  followUpTitle?: unknown;
  followUpBody?: unknown;
}): Assessment {
  const d = str(raw.decision).toLowerCase().replace(/[_ ]/g, "-");
  const base = {
    category: str(raw.category).toLowerCase() || "unspecified",
    reason: str(raw.reason),
    instruction: str(raw.instruction),
    followUpTitle: str(raw.followUpTitle),
    followUpBody: str(raw.followUpBody),
  };
  if (d === "send-back" || d === "sendback") {
    if (base.instruction === "") return { ...base, decision: "escalate", reason: `assessor sent back without an instruction. ${base.reason}`.trim() };
    return { ...base, decision: "send-back" };
  }
  if (d === "accept") {
    if (base.reason === "") return { ...base, decision: "escalate", reason: "assessor accepted without a reason" };
    return { ...base, decision: "accept" };
  }
  if (d === "escalate") return { ...base, decision: "escalate" };
  return { ...base, decision: "escalate", reason: `assessor returned no usable decision (${JSON.stringify(str(raw.decision))}). ${base.reason}`.trim() };
}

export type AssessorOutcome =
  | { action: "accept" }
  | { action: "send-back" }
  | { action: "escalate"; why: EscalationWhy };

/** Why an assessment escalates to a human. `budget` = a send-back the loop can no longer dispatch
 *  (its ack-retry budget is spent), so it becomes the canonical per-head assessor escalation. `unbound` =
 *  the head already has an acceptance that is not known to cover the assessed review (issue #1994). */
export type EscalationWhy = "security" | "cap" | "assessor" | "budget" | "unbound";

/** Pure: the host-side security screen over the verdict AND every piece of assessor-authored text. The
 *  agent's `category` is a label it chose, so it can never be the only check: an `accept` labelled
 *  `correctness` whose reason (or the reviewer's verdict) names a sensitive surface still escalates.
 *  Reuses the auto-accept classifier's screen ({@link securityTermIn}) — one net, no drift. */
export function securityConcern(a: Assessment, verdict = ""): string | null {
  if (isSecurityCategory(a.category)) return a.category;
  for (const text of [a.category, verdict, a.reason, a.instruction, a.followUpTitle, a.followUpBody]) {
    const term = securityTermIn(text);
    if (term) return term;
  }
  return null;
}

/** Pure: what the app does with an assessment, given how many send-backs the PR already had. Security
 *  always escalates (even if the agent tried to accept or send back) — judged by the host-side screen
 *  over the verdict and assessment text, not the agent's label alone; a missing category escalates
 *  (fail closed); the cap escalates a send-back that would exceed {@link CLOSER_LOOK_SEND_BACK_CAP}. */
export function decideOutcome(a: Assessment, priorSendBacks: number, cap = CLOSER_LOOK_SEND_BACK_CAP, verdict = ""): AssessorOutcome {
  if (securityConcern(a, verdict) !== null) return { action: "escalate", why: "security" };
  if (a.decision !== "escalate" && a.category === "unspecified") return { action: "escalate", why: "assessor" };
  if (a.decision === "escalate") return { action: "escalate", why: "assessor" };
  if (a.decision === "send-back") return priorSendBacks >= cap ? { action: "escalate", why: "cap" } : { action: "send-back" };
  return { action: "accept" };
}

export type AssessorGateStep = "off" | "assess" | "assessed";

/** Pure: the converge-gate's step for an unaccepted, not-yet-escalated closer-look head. `off` = the
 *  #1176 human path; `assessed` = the assessor already decided this head (a send-back whose round did
 *  not move the head, or an accept the gate could not read) → the human path; `assess` = dispatch the
 *  agent. The send-back cap is applied to the agent's decision ({@link decideOutcome}), so a PR that
 *  used its budget can still be ACCEPTED by the assessor; only another send-back escalates. */
export function assessorGateStep(args: { enabled: boolean; assessedThisHead: boolean }): AssessorGateStep {
  if (!args.enabled) return "off";
  return args.assessedThisHead ? "assessed" : "assess";
}

/** Pure: the narrow instruction handed to the review-round agent on a send-back. */
export function sendBackBrief(a: Assessment, head: string): string {
  return (
    "\n\n---\n\n## Closer-look assessment — narrow fix required\n\n" +
    `An assessor reviewed the head-current Copilot "Needs a closer look" verdict on ${head.slice(0, 7)} and found a real defect in this change ` +
    `(${a.category}). Fix EXACTLY this, add a test that covers it, and change nothing else:\n\n${a.instruction}\n` +
    (a.reason ? `\nAssessor's reason: ${a.reason}\n` : "")
  );
}

/** Pure: the follow-up issue filed for an accepted head. */
export function assessorFollowUpIssue(args: { prKey: string; prUrl: string; head: string; verdict: string; a: Assessment }): { title: string; body: string } {
  const title = (args.a.followUpTitle || `Follow-up: review concern deferred from ${args.prKey}`).slice(0, 200);
  const quoted = args.verdict
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");
  return {
    title,
    body:
      `${assessorFollowUpMarker(args.prKey, args.head)}\n` +
      `Deferred from the review of ${args.prUrl} (head \`${args.head.slice(0, 7)}\`). The closer-look assessor accepted the head and deferred this concern.\n\n` +
      `**Assessor's reason (${args.a.category}):** ${args.a.reason}\n\n` +
      (args.a.followUpBody ? `${args.a.followUpBody}\n\n` : "") +
      (args.verdict ? `## Reviewer verdict (verbatim)\n\n${quoted}\n` : ""),
  };
}

/** Pure: the acceptance PR comment. Line 1 is the canonical `nano-assessment: accept <sha7> — …`, which
 *  the converge-gate's acceptance reader matches. */
export function assessorAcceptComment(args: { prKey: string; head: string; reason: string; followUpUrl: string }): string {
  const reason = args.reason.replace(/\s+/g, " ").trim();
  return (
    `${assessmentAcceptMarker(args.head.slice(0, 7))} — ${reason} Follow-up: ${args.followUpUrl}\n` +
    `${AUTO_ACCEPT_NOTE_MARKER}\n` +
    `${assessorCommentMarker(args.prKey, args.head)}\n` +
    "<!-- nano-agent -->"
  );
}

/** Pure: the human escalation question for a closer-look head the assessor could not (or must not) clear. */
export function assessorEscalationReason(args: { repo: string; prNumber: number; head: string; verdict: string; a: Assessment; why: EscalationWhy }): string {
  const why =
    args.why === "security"
      ? "The concern touches a SECURITY surface (by the assessor's category or the host-side screen of the verdict and analysis), which always needs a human."
      : args.why === "cap"
        ? `The assessor already sent this PR back ${CLOSER_LOOK_SEND_BACK_CAP} time(s) for closer-look verdicts (cap ${CLOSER_LOOK_SEND_BACK_CAP}) — escalating to stop the churn.`
        : args.why === "budget"
          ? "The assessor sent this head back for a narrow fix, but the loop's ack-retry budget is exhausted, so no fix round can be dispatched — escalating instead."
          : args.why === "unbound"
            ? "This head already has an assessor acceptance recorded for a different or unknown review, which cannot cover this verdict."
            : "The assessor could not decide this verdict.";
  const analysis = [args.a.category ? `category: ${args.a.category}` : "", args.a.reason, args.a.instruction ? `suggested fix: ${args.a.instruction}` : ""]
    .filter((s) => s !== "")
    .join(" — ");
  return (
    "Convergence blocked: the latest head-current Copilot review reports needs a closer look (a human assessment). " +
    assessmentQuestion({ repo: args.repo, prNumber: args.prNumber, head: args.head, verdict: args.verdict, channel: "comment" }) +
    ` Do NOT dispatch a fix round for this verdict. ${why}` +
    (analysis ? ` Assessor's analysis: ${analysis}.` : "")
  );
}

// ── Durable record ─────────────────────────────────────────────────────────────────────────────

export interface AssessmentRecord {
  prKey: string;
  head: string;
  decision: AssessorDecision;
  category: string | null;
  reason: string;
  instruction: string | null;
  followUpUrl: string | null;
  commentPosted: boolean;
  /** Hash of the assessed review body ({@link reviewBodyHash}); null on a pre-#1994 row. */
  reviewHash: string | null;
  createdAt: string;
}

interface Row {
  pr_key: string;
  head_sha: string;
  decision: string;
  category: string | null;
  reason: string;
  instruction: string | null;
  followup_url: string | null;
  comment_posted: number | null;
  review_hash: string | null;
  created_at: string;
}

/** The table's CHECK constraint pins the column; anything else reads as an escalation (fail closed). */
function asDecision(d: string): AssessorDecision {
  return d === "accept" || d === "send-back" ? d : "escalate";
}

function toRecord(r: Row): AssessmentRecord {
  return {
    prKey: r.pr_key,
    head: r.head_sha,
    decision: asDecision(r.decision),
    category: r.category,
    reason: r.reason,
    instruction: r.instruction,
    followUpUrl: r.followup_url,
    commentPosted: r.comment_posted === 1,
    reviewHash: r.review_hash,
    createdAt: r.created_at,
  };
}

/** Every assessment recorded for a PR, oldest first. Throws on a read failure: the assessor's
 *  decisions (re-bind guard, send-back cap) must never mistake an unreadable table for "no rows". */
function queryAssessments(data: DataLayer, prKey: string): AssessmentRecord[] {
  return data
    .source()
    .db.all<Row>(
      "SELECT pr_key, head_sha, decision, category, reason, instruction, followup_url, comment_posted, review_hash, created_at FROM closer_look_assessments WHERE pr_key = ? ORDER BY created_at, head_sha",
      [prKey],
    )
    .map(toRecord);
}

/** Every assessment recorded for a PR, oldest first ([] when none or unreadable). Display only: never
 *  base a decision on it, because an unreadable table reads as empty. */
export function listAssessments(data: DataLayer, prKey: string): AssessmentRecord[] {
  try {
    return queryAssessments(data, prKey);
  } catch {
    return [];
  }
}

/** The assessment for (PR, head), or null. Throws on a read failure (fail closed). */
export function readAssessment(data: DataLayer, prKey: string, head: string): AssessmentRecord | null {
  return queryAssessments(data, prKey).find((r) => r.head === head) ?? null;
}

/** How many send-backs the PR has had (excluding `exceptHead`, so a redelivery does not count itself).
 *  Throws on a read failure (fail closed). */
export function countSendBacks(data: DataLayer, prKey: string, exceptHead?: string): number {
  return queryAssessments(data, prKey).filter((r) => r.decision === "send-back" && r.head !== exceptHead).length;
}

/** Upsert the (PR, head) assessment row. */
export function recordAssessment(
  data: DataLayer,
  row: { prKey: string; head: string; decision: string; category: string | null; reason: string; instruction: string | null; followUpUrl: string | null; commentPosted: boolean; reviewHash: string | null },
): void {
  const now = new Date().toISOString();
  data
    .source()
    .db.run(
      "INSERT INTO closer_look_assessments (pr_key, head_sha, decision, category, reason, instruction, followup_url, comment_posted, review_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(pr_key, head_sha) DO UPDATE SET decision = excluded.decision, category = excluded.category, reason = excluded.reason, instruction = excluded.instruction, " +
        "followup_url = excluded.followup_url, comment_posted = excluded.comment_posted, review_hash = excluded.review_hash, updated_at = excluded.updated_at",
      [row.prKey, row.head, row.decision, row.category, row.reason, row.instruction, row.followUpUrl, row.commentPosted ? 1 : 0, row.reviewHash, now, now],
    );
}

// ── The effectful apply step (pr.apply-closer-look-assessment) ─────────────────────────────────

/** The GitHub side effects the assessor needs (injectable for tests). */
export interface AssessorGithub {
  /** Create the deferred-follow-up label on demand (idempotent). */
  ensureLabel(repo: string, label: { name: string; color: string; description: string }): Promise<void>;
  /** Ensure the label exists and is ON an adopted follow-up (idempotent): an issue filed before the
   *  label, or by a crashed create, must still reach the release gate's label-filtered list. */
  labelFollowUp(repo: string, number: number): Promise<void>;
  createIssue(repo: string, issue: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }>;
  comment(repo: string, number: number, body: string): Promise<void>;
  /** A trusted-author issue filed at/after `since` whose body carries `marker`, else null. Must THROW
   *  when absence cannot be established (read failure / page cap) — never risk a duplicate follow-up. */
  findIssueByMarker(repo: string, marker: string, since: string): Promise<{ number: number; url: string } | null>;
  /** Is a trusted-author PR comment carrying `marker` already on the PR? Must THROW when unreadable. */
  hasCommentWithMarker(repo: string, number: number, marker: string): Promise<boolean>;
}

/** The ONE lock key overlapping applications of an assessment for (PR, head) serialize on. */
export function assessorLockKey(prKey: string, head: string): string {
  return `closer-look-assessor:${prKey}@${head}`;
}

/** The gate-shaped result the apply step returns (routes like a converge-gate result). */
export interface AssessorResult {
  convergeBlocked: boolean;
  convergeBlockReason: string;
  convergeAckOnly: boolean;
  operatorFeedbackBrief: string;
  assessorDecision: string;
  followUpUrl: string | null;
}

/** Apply the assessor's decision for (PR, head). Idempotent per (PR, head): a redelivery after the
 *  follow-up was filed reuses it, and after the comment landed does not post it again. */
export async function applyAssessment(
  data: DataLayer,
  gh: AssessorGithub,
  ctx: {
    prKey: string;
    repo: string;
    prNumber: number;
    head: string;
    verdict: string;
    raw: Parameters<typeof normaliseAssessment>[0];
    /** The loop's ack-retry budget is spent: a send-back could not be dispatched as a fix round. */
    retryBudgetExhausted?: boolean;
  },
): Promise<AssessorResult> {
  // Overlapping deliveries for one (PR, head) must not both pass the marker lookups and double-post:
  // serialize the whole read → decide → effects sequence (same pattern as applyAutoAccept).
  return withKeyLock(assessorLockKey(ctx.prKey, ctx.head), () => applyAssessmentExclusive(data, gh, ctx));
}

/** A PENDING acceptance may already carry its follow-up URL: reconcile the label and read-model row (as
 *  autoAccept's pending-reuse path does), or it stays invisible to the Deferred page and the release
 *  gate. Idempotent. */
async function surfacePendingFollowUp(data: DataLayer, gh: AssessorGithub, ctx: Parameters<typeof applyAssessment>[2], followUpUrl: string | null, title: string): Promise<void> {
  const number = followUpUrl ? (parseIssue(followUpUrl)?.number ?? 0) : 0;
  if (!followUpUrl || number <= 0) return;
  await gh.labelFollowUp(ctx.repo, number);
  recordDeferredFollowUp(data.source().db, {
    repo: ctx.repo,
    number,
    url: followUpUrl,
    title,
    sourcePrUrl: `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`,
    sourceSha7: ctx.head.slice(0, 7),
  });
}

async function applyAssessmentExclusive(
  data: DataLayer,
  gh: AssessorGithub,
  ctx: Parameters<typeof applyAssessment>[2],
): Promise<AssessorResult> {
  const a = normaliseAssessment(ctx.raw);
  const prior = readAssessment(data, ctx.prKey, ctx.head);
  const assessedHash = reviewBodyHash(ctx.verdict);
  const decided = decideOutcome(a, countSendBacks(data, ctx.prKey, ctx.head), CLOSER_LOOK_SEND_BACK_CAP, ctx.verdict);
  // An undispatchable send-back (budget spent) must reach the human as the canonical, per-head
  // assessor escalation — never as a bare ack-only block the marker resume cannot recognise.
  const outcome: AssessorOutcome = decided.action === "send-back" && ctx.retryBudgetExhausted === true ? { action: "escalate", why: "budget" } : decided;
  const none = { convergeBlockReason: "", convergeAckOnly: false, operatorFeedbackBrief: "", followUpUrl: null };
  // An accept row belongs to the review it was recorded for (issue #1994): its follow-up tracks THAT
  // concern, and the follow-up/comment markers are per head. A delivery for a different review, or on a
  // legacy row whose review is unknown (null), leaves the row as it is and goes to a human.
  if (prior?.decision === "accept" && prior.reviewHash !== assessedHash) {
    // Neutral title: this delivery's assessment may describe another concern than the stored follow-up.
    if (!prior.commentPosted) await surfacePendingFollowUp(data, gh, ctx, prior.followUpUrl, `Follow-up: review concern deferred from ${ctx.prKey}`);
    const why = outcome.action === "escalate" ? outcome.why : "unbound";
    writeCloserLook(data, ctx.prKey, { phase: "escalated", head: ctx.head });
    return {
      ...none,
      convergeBlocked: true,
      convergeBlockReason: assessorEscalationReason({ repo: ctx.repo, prNumber: ctx.prNumber, head: ctx.head, verdict: ctx.verdict, a, why }),
      assessorDecision: "escalate",
    };
  }
  if (outcome.action === "escalate") {
    const decision = { prKey: ctx.prKey, head: ctx.head, decision: "escalate", category: a.category, reason: outcome.why === "cap" ? `send-back cap reached: ${a.reason}` : outcome.why === "budget" ? `ack-retry budget exhausted: ${a.reason}` : a.reason, instruction: a.instruction || null, followUpUrl: null, commentPosted: false, reviewHash: assessedHash };
    recordAssessment(data, decision);
    // One human escalation per head (#1176): a later same-head gate pass parks instead of re-raising.
    writeCloserLook(data, ctx.prKey, { phase: "escalated", head: ctx.head });
    return {
      ...none,
      convergeBlocked: true,
      convergeBlockReason: assessorEscalationReason({ repo: ctx.repo, prNumber: ctx.prNumber, head: ctx.head, verdict: ctx.verdict, a, why: outcome.why }),
      assessorDecision: "escalate",
    };
  }
  if (outcome.action === "send-back") {
    recordAssessment(data, { prKey: ctx.prKey, head: ctx.head, decision: "send-back", category: a.category, reason: a.reason, instruction: a.instruction, followUpUrl: null, commentPosted: false, reviewHash: assessedHash });
    return {
      ...none,
      convergeBlocked: true,
      convergeBlockReason: `Convergence blocked: the closer-look assessor sent ${ctx.head.slice(0, 7)} back for a narrow fix (${a.category}): ${a.instruction}`,
      convergeAckOnly: true,
      operatorFeedbackBrief: sendBackBrief(a, ctx.head),
      assessorDecision: "send-back",
    };
  }
  // accept: file the follow-up first (reused on redelivery), then post the acceptance comment. A write
  // whose response was lost leaves no local trace, so before EITHER write reconcile the remote marker
  // (fail closed: an unreadable lookup throws and the job retries rather than double-posting).
  const accepted = (followUpUrl: string | null, commentPosted: boolean) =>
    recordAssessment(data, { prKey: ctx.prKey, head: ctx.head, decision: "accept", category: a.category, reason: a.reason, instruction: null, followUpUrl, commentPosted, reviewHash: assessedHash });
  let followUpUrl = prior?.decision === "accept" ? prior.followUpUrl : null;
  if (!followUpUrl) {
    // Anchor the marker scan: a pending accept row exists BEFORE the issue is created.
    if (prior?.decision !== "accept") accepted(null, false);
    const since = markerScanSince(readAssessment(data, ctx.prKey, ctx.head)?.createdAt);
    const existing = await gh.findIssueByMarker(ctx.repo, assessorFollowUpMarker(ctx.prKey, ctx.head), since);
    const prUrl = `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`;
    const issue = assessorFollowUpIssue({ prKey: ctx.prKey, prUrl, head: ctx.head, verdict: ctx.verdict, a });
    let filed = existing;
    if (!filed) {
      await gh.ensureLabel(ctx.repo, { name: DEFERRED_LABEL, color: DEFERRED_LABEL_COLOR, description: DEFERRED_LABEL_DESCRIPTION });
      filed = await gh.createIssue(ctx.repo, { ...issue, labels: [DEFERRED_LABEL] });
    } else {
      await gh.labelFollowUp(ctx.repo, filed.number);
    }
    followUpUrl = filed.url;
    // Surface the follow-up on the Deferred page/badge now, not only at the next release-gate refresh.
    recordDeferredFollowUp(data.source().db, {
      repo: ctx.repo,
      number: filed.number,
      url: filed.url,
      title: issue.title,
      sourcePrUrl: prUrl,
      sourceSha7: ctx.head.slice(0, 7),
      filedAt: new Date().toISOString(),
    });
    accepted(followUpUrl, false);
  } else if (!prior?.commentPosted) {
    const prUrl = `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`;
    await surfacePendingFollowUp(data, gh, ctx, followUpUrl, assessorFollowUpIssue({ prKey: ctx.prKey, prUrl, head: ctx.head, verdict: ctx.verdict, a }).title);
  }
  if (!(prior?.decision === "accept" && prior.commentPosted)) {
    if (!(await gh.hasCommentWithMarker(ctx.repo, ctx.prNumber, assessorCommentMarker(ctx.prKey, ctx.head)))) {
      await gh.comment(ctx.repo, ctx.prNumber, assessorAcceptComment({ prKey: ctx.prKey, head: ctx.head, reason: a.reason, followUpUrl }));
    }
    accepted(followUpUrl, true);
  }
  // Attribute the acceptance to the assessor in the merge audit (same as applyAutoAccept): the merge
  // backstop honours a head-matched `assessment-accepted` row before reading PR comments, so it never
  // consumes the posted acceptance marker as a human decision. Idempotent per (PR, head).
  const merges = data.table("merges", "id");
  const priorMerges = await merges.find({ pr_key: ctx.prKey }).catch(() => []);
  const token = reviewHeadToken(ctx.head);
  const bodyToken = reviewBodyToken(assessedHash);
  if (!priorMerges.some((r) => String(r.outcome ?? "") === "assessment-accepted" && String(r.detail ?? "").includes(token) && String(r.detail ?? "").endsWith(bodyToken))) {
    await merges.insert({
      pr_key: ctx.prKey,
      outcome: "assessment-accepted",
      method: "closer-look-assessor",
      detail: `the closer-look assessor accepted the "Needs a closer look" verdict (${a.category}); follow-up ${followUpUrl} ${token} ${bodyToken}`,
      at: new Date().toISOString(),
    });
  }
  return { ...none, convergeBlocked: false, followUpUrl, assessorDecision: "accept" };
}
