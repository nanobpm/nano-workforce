// Human assessment of a Copilot "Needs a closer look" verdict (issue #1037).
//
// A head-current 🔵 "Needs a closer look" review with no open thread and no open-issue count is a
// request for a HUMAN assessment. It has no thread to fix, and an agent push cannot clear it: every
// new head gets a fresh review that is free to say the same thing. Routing it to the convergence
// path (a fix round) or back to the merge attempt spins forever. This module is the ONE canonical
// place that decides "this verdict needs a human", records/reads the human's acceptance for a head,
// and words the escalation — shared by the merge backstop (`pr.merge`) and the converge-gate.
import { createHash } from "node:crypto";
import type { IssueComment } from "./issuePrLink.ts";
import { ASSESSMENT_ACCEPT_LINE_RE, AUTO_ACCEPT_NOTE_MARKER, hasAgentAttributionLine, isBotLogin, isTrustedAuthor, markdownProseLines } from "./operatorFeedback.ts";
import { HUMAN_ASSESSMENT_WAIT_OUTCOME, parseReviewHead } from "./reviewWait.ts";
import { PR_WAIT_ANSWER_ELEMENT } from "./userTasks.ts";

/** The open-finding label `parseReviewOpenFindings` emits for the 🔵 verdict (app/github.ts). */
export const NEEDS_CLOSER_LOOK = "needs a closer look";

/** The merge-audit outcome the backstop records when it parks a head on a human assessment. */
export const HUMAN_ASSESSMENT_OUTCOME = HUMAN_ASSESSMENT_WAIT_OUTCOME;

// ── Review-bound host acceptances (issues #1994, #2045) ─────────────────────────────────────────
// The closer-look assessor and the opt-in auto-accept each decide on ONE review body. Their acceptance
// is bound to (head, review body): a newer, different "Needs a closer look" review on the SAME commit is
// a new verdict the earlier acceptance never saw.

/** The host deciders whose acceptance is bound to a review body; also their merge-audit `method`. */
export type ReviewBoundMethod = "closer-look-assessor" | "auto-accept";

const REVIEW_BOUND_LABEL: Record<ReviewBoundMethod, string> = {
  "closer-look-assessor": "closer-look assessor",
  "auto-accept": "auto-accept",
};

/** Pure: a stable hash of an exact review body. CRLF is normalised and outer whitespace trimmed. */
export function reviewBodyHash(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n/g, "\n").trim()).digest("hex").slice(0, 16);
}

/** The merge-audit token binding an acceptance to the decided review body's hash. */
export function reviewBodyToken(reviewHash: string): string {
  return `[review ${reviewHash}]`;
}

/** Pure: may this `assessment-accepted` audit row clear `reviewBody`? A row of a review-bound method must
 *  END with that body's token (earlier text may be agent-supplied, so a token inside it proves nothing); a
 *  missing one fails CLOSED. Any other method (a human's decision) is bound to its head only. */
export function auditRowCoversReview(method: string, detail: string, reviewBody: string, legacyHumanConfirmed = false): boolean {
  if (method === "human-assessment") {
    // A `human-assessment` row written before issue #2045 may cache an auto-accept comment misread as a human
    // acceptance (its review was never bound). Only a row stamped with HUMAN_DECISION_TOKEN proves a genuine
    // human decision; an unstamped (legacy) one counts only when a first-hand human acceptance of the head is
    // still on the PR (`legacyHumanConfirmed`), otherwise the acceptance is re-derived (fail closed).
    return detail.trimEnd().endsWith(HUMAN_DECISION_TOKEN) || legacyHumanConfirmed;
  }
  if (!Object.hasOwn(REVIEW_BOUND_LABEL, method)) return true;
  return detail.trimEnd().endsWith(reviewBodyToken(reviewBodyHash(reviewBody)));
}

/** Pure: does a merge-audit row already record an acceptance of `reviewBody` on `head`? THE one rule for the
 *  merge backstop and the draft-promotion check (issue #2051). A steward's row never counts: its grant is live
 *  and must be re-read (`loadStewardGrants`). Every other row counts as `auditRowCoversReview` decides. */
export function auditRecordsAcceptance(rows: readonly Record<string, unknown>[], head: string, reviewBody: string, legacyHumanConfirmed = false): boolean {
  return rows.some((r) => {
    const method = String(r.method ?? "");
    const detail = typeof r.detail === "string" ? r.detail : "";
    return (
      String(r.outcome ?? "") === "assessment-accepted" &&
      method !== "steward-assessment" &&
      parseReviewHead(detail) === head &&
      auditRowCoversReview(method, detail, reviewBody, legacyHumanConfirmed)
    );
  });
}

/** The token ending every `human-assessment` acceptance row written since issue #2045: the row records a
 *  genuine human decision (a verified answer or an unbound human comment), never an auto-accept. */
export const HUMAN_DECISION_TOKEN = "[human-decision]";

// ── Steward-assessed closer-look gates (issue #1358) ────────────────────────────────────────────
// The escalation steward may assess a closer-look gate on OPTED-IN work (app/closerLookSteward.ts owns
// the policy). Its acceptance comment is AGENT-attributed (`<!-- nano-agent -->`) and carries the
// steward marker below. An agent-attributed acceptance counts ONLY with that marker — any other
// agent-posted `nano-assessment: accept` is ignored — and it is reported as the steward, never as the
// human whose credentials posted it.

/** The hidden marker prefix that makes an agent-attributed acceptance a STEWARD acceptance. The full
 *  marker names the steward's completed user task: `<!-- nano-steward-assessment task=<key> -->`. */
export const STEWARD_ASSESSMENT_MARKER = "<!-- nano-steward-assessment -->";

const STEWARD_MARKER_LINE_RE = /^<!-- nano-steward-assessment task=([0-9A-Za-z_-]{1,64}) -->$/;

/** Pure: the steward marker line naming the completed user task `taskKey`. */
export function stewardAssessmentMarker(taskKey: string): string {
  const k = taskKey.trim();
  if (!/^[0-9A-Za-z_-]{1,64}$/.test(k)) throw new Error(`invalid steward task key: ${JSON.stringify(taskKey)}`);
  return `<!-- nano-steward-assessment task=${k} -->`;
}

/** HOST-VERIFIED steward acceptance grants for one PR: user-task key → the head the steward's
 *  completed, unreverted `accept` of that task assessed (app/closerLookSteward.ts `loadStewardGrants`).
 *  The marker in a comment is public, agent-controlled text; it grants nothing on its own. A steward
 *  comment counts ONLY when the task it names is in this map AND its accept line names the same head. */
export type StewardGrants = ReadonlyMap<string, string>;

const NO_GRANTS: StewardGrants = new Map();

/** The grant key for a host-recorded closer-look ASSESSOR acceptance of `head` on `prKey`. The assessor
 *  (app/closerLookAssessor.ts) posts an agent-attributed accept comment carrying the hidden marker
 *  `<!-- nwf:closer-look-assessor <prKey>@<head> -->`; like the steward's, that text grants nothing on its
 *  own — it counts only when `loadStewardGrants` found the host's `closer_look_assessments` accept row, bound to the
 *  current review body (issue #1994). */
export function assessorGrantKey(prKey: string, head: string): string {
  return `closer-look-assessor:${prKey}@${head.trim().toLowerCase()}`;
}

/** The grant key for a host-recorded AUTO-ACCEPT of `head` on `prKey` (app/autoAccept.ts, issue #2045): its
 *  comment counts only when `loadStewardGrants` found the `auto_accept_decisions` accept row, bound to the
 *  current review body. */
export function autoAcceptGrantKey(prKey: string, head: string): string {
  return `auto-accept:${prKey}@${head.trim().toLowerCase()}`;
}

/** The hidden per-(PR, head) marker on the app-owned auto-accept PR comment: the comment-side dedupe
 *  key, so a redelivery whose earlier comment landed (response lost) never posts a second one. */
export function autoAcceptCommentMarker(prKey: string, head: string): string {
  return `<!-- nwf:auto-accept-comment ${prKey}@${head} -->`;
}

const AUTO_ACCEPT_MARKER_LINE_RE = /^<!-- nwf:auto-accept-comment (\S+)@([0-9a-fA-F]{7,64}) -->$/;

const ASSESSOR_MARKER_RE = /<!-- nwf:closer-look-assessor (\S+)@([0-9a-fA-F]{7,64}) -->/;

/** The acceptor reported for a steward acceptance (never a human login). */
export const STEWARD_ACCEPTOR = "escalation-steward";

/** The agent id prefix the steward's record step completes tasks with (`escalation-steward:<pik>`). */
export const STEWARD_AGENT_ID_PREFIX = "escalation-steward:";

/** Pure: is this completing identity the escalation steward? */
export function isStewardAgentId(id: string | null | undefined): boolean {
  return typeof id === "string" && id.startsWith(STEWARD_AGENT_ID_PREFIX) && id.length > STEWARD_AGENT_ID_PREFIX.length;
}

/** Pure: the user-task key an agent-attributed steward comment names, or null (no/garbled marker). */
export function stewardAcceptanceTask(body: string): string | null {
  if (!hasAgentAttributionLine(body)) return null;
  for (const l of markdownProseLines(body)) {
    const m = STEWARD_MARKER_LINE_RE.exec(l.trim());
    if (m) return m[1];
  }
  return null;
}

/** Pure: is this an agent-attributed STEWARD acceptance comment (agent + task-naming steward marker)?
 *  Shape only — whether it COUNTS is decided against host-verified `StewardGrants`. */
export function isStewardAcceptanceComment(body: string): boolean {
  return stewardAcceptanceTask(body) !== null;
}

function shaCompatible(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/** Who a first-hand `nano-assessment: accept` line in this comment is attributed to: the steward for a
 *  host-GRANTED steward comment (`grantHead` = the head the grant covers), null (no accept line in it
 *  counts) for any other agent-attributed comment, else the human comment author. `undefined` = an
 *  untrusted author (no marker in it counts at all). A carried line embeds its original acceptor, so it
 *  is read from an agent-posted audit comment too. */
type AcceptanceAuthor = { author: string | null; grantHead?: string; method?: ReviewBoundMethod };

/** Pure: the review-bound host decision an app-posted acceptance comment claims, with its grant key; null
 *  when it names none. Auto-accept markers must be a whole prose line, so a human quoting one is unaffected. */
function reviewBoundClaim(body: string): { method: ReviewBoundMethod; key: string } | null {
  const am = ASSESSOR_MARKER_RE.exec(body);
  if (am !== null) return { method: "closer-look-assessor", key: assessorGrantKey(am[1], am[2]) };
  for (const l of markdownProseLines(body)) {
    const m = AUTO_ACCEPT_MARKER_LINE_RE.exec(l.trim());
    if (m) return { method: "auto-accept", key: autoAcceptGrantKey(m[1], m[2]) };
  }
  return null;
}

function acceptanceAuthor(c: IssueComment, grants: StewardGrants): AcceptanceAuthor | undefined {
  if (!isTrustedAuthor(c.association, c.login)) return undefined;
  const body = c.body ?? "";
  // An auto-accept comment posted before issue #2045 has no agent attribution: its note marker line is what
  // tells it from a human acceptance by the same (operator) account.
  if (hasAgentAttributionLine(body) || markdownProseLines(body).some((l) => l.trim() === AUTO_ACCEPT_NOTE_MARKER)) {
    const task = stewardAcceptanceTask(body);
    if (task === null) {
      // A host-recorded assessor / auto-accept acceptance: the posting (trusted) account is the acceptor, bound to the head.
      const claim = reviewBoundClaim(body);
      const grantHead = claim === null ? undefined : grants.get(claim.key);
      return claim === null || grantHead === undefined ? { author: null } : { author: c.login, grantHead, method: claim.method };
    }
    const grantHead = grants.get(task);
    return grantHead === undefined ? { author: null } : { author: STEWARD_ACCEPTOR, grantHead };
  }
  return { author: c.login };
}

/** One counted acceptance. `method` marks a host-granted, review-bound acceptance: `login` is then only the
 *  posting account, so callers must never record it as that human's decision (issues #1994, #2045). */
type Accepted = { sha: string; login: string; method?: ReviewBoundMethod };

/** Pure: the accepted sha + acceptor of one line under `who`, enforcing a steward grant's head. */
function lineAcceptance(line: string, who: AcceptanceAuthor): Accepted | null {
  const m = markedAcceptance(line, who.author);
  if (m === null) return null;
  // A CARRIED line naming the steward is plain text any agent could post, and it names a NEW head the
  // grant never covered — trusting it would let a forged `carried B from A` clear an unassessed B
  // (reviews r4958641174 / r4959332296). Steward carries therefore never count: the steward's granted
  // first-hand accept of A stays the prior acceptance, and `acceptanceFor` re-verifies A→head (diff +
  // ancestry) every time. Human carries keep their behaviour — their acceptor is the trusted human.
  if (m.from !== undefined && m.login === STEWARD_ACCEPTOR) return null;
  // A granted steward comment authorises ONLY the head its completed task assessed — never a carried
  // line or an accept for another head smuggled into the same body.
  // A granted assessor / auto-accept comment likewise authorises only its recorded head, first-hand (never a carry).
  if (who.method !== undefined) return who.grantHead !== undefined && m.from === undefined && shaCompatible(m.sha, who.grantHead) ? { ...m, method: who.method } : null;
  if (who.grantHead !== undefined && (m.login !== STEWARD_ACCEPTOR || !shaCompatible(m.sha, who.grantHead))) return null;
  return m;
}

/** The marker a trusted human posts on the PR to accept the verdict for one head. */
export const ASSESSMENT_ACCEPT_PREFIX = "nano-assessment: accept";

/** Pure: the PR-comment line that records a human acceptance of `head`. */
export function assessmentAcceptMarker(head: string): string {
  return `${ASSESSMENT_ACCEPT_PREFIX} ${head}`;
}

/** The ONE completion-variable shape that resumes a parked assessment as ACCEPTED (issue #1699). Shared by
 * the poller's marker resume and the typed `acceptAssessment` action so both workflows resume identically:
 * on the convergence loop's `wait-answer` the completion carries `assessmentResume`, routing the token
 * straight back to the converge-gate (acceptance alone never dispatches a fix round whose push would
 * invalidate the accepted head); on the merge loop's `wait-merge-answer` it is the plain `accept`. */
export function assessmentAcceptVariables(elementId: string, subject: { head: string; prKey: string }): Record<string, unknown> {
  // `assessmentHead` / `assessmentPrKey` bind the recorded completion to the exact PR + head it accepted,
  // so a replay of the acceptance can verify it answers the SAME assessment (issue #1699 review).
  const bound = { answer: "accept", assessmentHead: subject.head, assessmentPrKey: subject.prKey };
  return elementId === PR_WAIT_ANSWER_ELEMENT ? { ...bound, assessmentResume: true } : bound;
}

/** The open-issue / open-finding COUNT labels `parseReviewOpenFindings` emits from a review's summary
 * sections (`"1 open issue"`, `"3 open findings"`). Alongside a 🔵 verdict they are part of that verdict
 * (issue #1205): the count lives in the frozen overview body, not in any resolvable thread. */
const OPEN_COUNT_LABEL_RE = /^\d+ open (?:issues?|findings?)$/;

/** Pure: is the ONLY thing blocking a head-current review the "Needs a closer look" verdict? True
 * only when the (reconciled) findings carry that verdict — optionally with the verdict's own
 * open-issue/open-finding COUNT (issue #1205: `["needs a closer look", "1 open issue"]` used to fall
 * onto the ordinary findings path, which never reads the `nano-assessment: accept` comment, so every
 * answer re-escalated) — AND the live thread set is READABLE with no unresolved thread. Anything else
 * ("changes recommended", a count without the 🔵 verdict, an open thread, an unreadable thread set)
 * stays on the ordinary findings path — fail closed. */
export function isAssessmentOnly(
  findings: readonly string[],
  threads: readonly { isResolved: boolean }[] | null,
): boolean {
  if (!findings.includes(NEEDS_CLOSER_LOOK)) return false;
  if (!findings.every((f) => f === NEEDS_CLOSER_LOOK || OPEN_COUNT_LABEL_RE.test(f))) return false;
  if (threads === null) return false;
  return threads.every((t) => t.isResolved);
}

/** Pure: has a trusted, non-bot human accepted the verdict for `head` with a line that STARTS with
 * `nano-assessment: accept <sha>` (sha ≥ 7 hex chars, a prefix of `head`)? Quoted (`>`) and
 * mid-sentence markers do not count; nor do markers for a different head. */
export function isAssessmentAccepted(comments: readonly IssueComment[], head: string, grants: StewardGrants = NO_GRANTS): boolean {
  return assessmentAcceptor(comments, head, grants) !== null;
}

/** Pure: classify a human's escalation answer. `accept` requires an EXACT acceptance command
 * (accept / accepted / approve / approved / lgtm / merge / land, optional trailing `.`/`!`) — any
 * conditional or negative prose ("accept only after fixing…", "merge is not safe") is NOT
 * acceptance and stays unrecognised (fail closed); `fix` (`fix: <instructions>` / `fix …`) re-enters convergence carrying the
 * answer as instructions; anything else is unrecognised (null). */
export function classifyAssessmentAnswer(answer: string | null | undefined): "accept" | "fix" | null {
  const a = (answer ?? "").trim().toLowerCase();
  if (a === "") return null;
  if (/^(?:accept(?:ed)?|approved?|lgtm|merge|land)[.!]?$/.test(a)) return "accept";
  if (/^fix\b/.test(a)) return "fix";
  return null;
}

/** The escalation question for a head parked on a human assessment, quoting the verdict.
 *
 * `channel` names where the human's decision is actually READ (issue #1037 adversarial review):
 *  - `"answer"` (default, pr.merge): the merge stage records the parked head and honours an
 *    escalation reply of "accept" / "fix: …", so both the reply and the PR-comment marker are offered.
 *  - `"comment"` (converge-gate): the convergence escalation path never reads `answer` as an
 *    acceptance — only the `nano-assessment: accept <sha>` PR comment clears the gate. Offering
 *    "reply accept" there would send the operator round the same spin, so ONLY the marker is offered. */
export function assessmentQuestion(args: {
  repo: string;
  prNumber: number;
  head: string;
  verdict: string;
  channel?: "answer" | "comment";
  /** Issue #1052: a merge-only head whose PR-side diff changed — name the hand-resolved files. */
  conflicts?: { from: string; files: readonly string[] } | null;
}): string {
  const sha7 = args.head.slice(0, 7);
  const lead =
    `The head-current Copilot review of ${args.head} says "Needs a closer look" with no open thread — it asks for a HUMAN assessment, which no agent push can clear. ` +
    (args.verdict ? `Reviewer verdict: "${args.verdict}". ` : "") +
    (args.conflicts ? conflictsNote(args.conflicts) : "");
  if (args.channel === "comment") {
    return (
      lead +
      `Assess the change, then post a PR comment on ${args.repo}#${args.prNumber} starting ` +
      `\`${assessmentAcceptMarker(sha7)}\` to accept this head (${sha7}) as-is — that comment is the ONLY ` +
      `way to clear this gate (an escalation reply of "accept" is NOT read here). To request changes ` +
      `instead, reply with your instructions and the next round will act on them.`
    );
  }
  return (
    lead +
    `Assess the change, then reply "accept" to land this head (${sha7}) as-is, or "fix: <instructions>" to send it ` +
    `back to convergence with your instructions. (Equivalent: a PR comment starting ` +
    `\`${assessmentAcceptMarker(sha7)}\` on ${args.repo}#${args.prNumber} accepts this head.)`
  );
}

/** Pure: the trusted, non-bot author of the newest-first acceptance marker for `head`, or null. The
 * attribution the poller stamps when it resumes a parked assessment from a PR comment, so the resumed
 * completion is a first-hand HUMAN decision by the person who posted the marker. */
export function assessmentAcceptor(comments: readonly IssueComment[], head: string, grants: StewardGrants = NO_GRANTS): string | null {
  return exactAcceptance(comments, head, grants)?.login ?? null;
}

/** Pure: every counted acceptance on the PR, in comment/line order, with its comment time. A human CARRIED line
 *  whose source head was accepted by an app-posted (assessor / auto-accept / steward) comment counts only when
 *  that source is ALSO backed by a counted, unbound acceptance by the same acceptor (a first-hand human accept,
 *  or a backed carry): before issue #2045 a carry of an auto-accept was written as a human
 *  `carried B from A by @op` line, and its source auto-accept no longer grants it anything. */
function countedAcceptances(comments: readonly IssueComment[], grants: StewardGrants): (Accepted & { at: string; from?: string })[] {
  const all: (Accepted & { at: string; from?: string })[] = [];
  const appAccepted: string[] = [];
  for (const c of comments) {
    const who = acceptanceAuthor(c, grants);
    if (who === undefined) continue;
    const at = String(c.createdAt ?? "");
    for (const line of markdownProseLines(c.body ?? "")) {
      const raw = markedAcceptance(line, who.author ?? "");
      if (raw !== null && raw.from === undefined && (who.author === null || who.method !== undefined)) appAccepted.push(raw.sha);
      const m = lineAcceptance(line, who);
      if (m !== null) all.push({ ...m, at, ...(raw?.from !== undefined ? { from: raw.from } : {}) });
    }
  }
  const carries = all.filter((a) => a.from !== undefined);
  // A carry counts when its source has a human first-hand accept by the same acceptor, a counted carry by
  // the same acceptor, or (a standalone legacy line whose source comment is gone) no app acceptance and
  // no carry at all. A cycle of carries backs nothing.
  // Least fixed point (review r5068340685): a recursive walk re-validated every path through duplicated
  // carry chains (exponential); iterating to a fixed point validates each line O(n) times, and a cycle of
  // carries is never seeded, so it backs nothing.
  type Row = (typeof all)[number];
  const same = (a: Row, from: string) => (x: Row) => x.method === undefined && x.login.toLowerCase() === a.login.toLowerCase() && shaCompatible(x.sha, from);
  const backed = new Set<Row>();
  for (const a of all) {
    if (a.from === undefined) {
      backed.add(a);
      continue;
    }
    const from = a.from;
    if (all.some((x) => x.from === undefined && same(a, from)(x))) backed.add(a);
    else if (!carries.some((x) => shaCompatible(x.sha, from)) && !appAccepted.some((s) => shaCompatible(s, from))) backed.add(a);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const a of carries) {
      const from = a.from;
      if (backed.has(a) || from === undefined) continue;
      if (carries.some((x) => x !== a && backed.has(x) && shaCompatible(x.sha, from) && same(a, from)(x))) {
        backed.add(a);
        changed = true;
      }
    }
  }
  return all.filter((a) => backed.has(a));
}

function exactAcceptance(comments: readonly IssueComment[], head: string, grants: StewardGrants): Accepted | null {
  const h = head.trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(h)) return null;
  for (const a of countedAcceptances(comments, grants)) {
    // Either side may be the abbreviated sha (both are ≥ 7 hex chars): a short marker accepts the full
    // head, and a full-sha marker accepts the short head an escalation question names.
    if (h.startsWith(a.sha) || a.sha.startsWith(h)) return { sha: a.sha, login: a.login, ...(a.method ? { method: a.method } : {}) };
  }
  return null;
}

/** Pure: does a recorded completion still stand as a HUMAN acceptance of `head`? A poller marker-resume
 * completion (its variables carry `assessmentHead`) was attributed to whoever the marker reader named;
 * before issue #2045 that reader counted an app-posted auto-accept / assessor comment as a human one, so a
 * completion recorded then is revalidated against the LIVE comments: it stands only while a first-hand,
 * non-review-bound acceptance of `head` is counted (review r5068340666). Any other completion (a direct
 * escalation reply) stands as recorded. Unreadable comments fail closed. */
export function completionStillHumanAccepted(
  variablesJson: string | null | undefined,
  comments: readonly IssueComment[] | null,
  head: string,
  grants: StewardGrants = NO_GRANTS,
): boolean {
  let v: unknown;
  try {
    v = JSON.parse(variablesJson ?? "null");
  } catch {
    return false;
  }
  const markerResume = v !== null && typeof v === "object" && "assessmentHead" in v;
  if (!markerResume) return true;
  if (comments === null) return false;
  const a = exactAcceptance(comments, head, grants);
  return a !== null && a.method === undefined && a.login !== STEWARD_ACCEPTOR;
}

/** Pure: is this escalation question a human-assessment park, and for which head (the sha prefix it
 * names)? Derived from the ONE question builder above (`assessmentQuestion` always embeds the accept
 * marker), so the automated completers (steward, adjudication replay) and the marker resume share one
 * recognition rule with the writer. Null for any other question. */
const ASSESSMENT_QUESTION_HEAD_RE =
  /^(?:Convergence blocked: the latest head-current Copilot review reports needs a closer look \(a human assessment\)\. |This PR cannot be merged and needs a human decision\. )?The head-current Copilot review of ([0-9a-f]{7,64}) says "Needs a closer look"/i;

export function assessmentHeadFromQuestion(question: string | null | undefined): string | null {
  // Read ONLY the builder-controlled head declaration at the very start of the question — never the
  // first marker anywhere in it, which could come from the quoted (reviewer-authored) verdict excerpt
  // and name an OLD head whose historical acceptance would then authorize the current one.
  // The persisted question may carry exactly one of the two process-controlled lead-ins: the
  // converge-gate's `Convergence blocked: …` reason, or merge-loop.bpmn's escalation preamble.
  const m = ASSESSMENT_QUESTION_HEAD_RE.exec(question ?? "");
  return m ? m[1].toLowerCase() : null;
}

/** The token stamping a `fix` assessment's `review-findings` audit row with its winning completion id,
 * so a redelivered `pr.merge` job replays that verified decision instead of re-opening the assessment. */
export function assessmentFixCompletionToken(completionId: number): string {
  return `[assessment-completion:${completionId}]`;
}

/** Pure: the completion id stamped by `assessmentFixCompletionToken`, or null. */
export function assessmentFixCompletionId(detail: string | null | undefined): number | null {
  const m = /\[assessment-completion:(\d+)\]/.exec(detail ?? "");
  return m ? Number(m[1]) : null;
}

/** One `task_completions` ledger row, narrowed to what acceptance verification reads. */
export interface AssessmentCompletionRow {
  element_id: string | null;
  process_instance_key: string | null;
  actor_kind: string;
  actor_id?: string | null;
  auto_applied?: number | null;
  reverted: number;
  variables_json: string;
  created_at: string;
}

/** Pure: the answer a HUMAN gave to THIS parked assessment, or null when `row` does not prove one.
 * Requires the exact winning completion (looked up by the resumed token's `completedCompletionId`) to be
 * a first-hand (not auto-applied, not reverted) human completion of `elementId` on THIS process
 * instance, recorded AFTER the park. A redelivered job carrying a stale inherited `answer`, an
 * agent/steward answer, or an auto-applied adjudication replay never counts (fail closed). */
export function verifiedAssessmentAnswer(
  row: AssessmentCompletionRow | null | undefined,
  expect: { elementId: string; processInstanceKey: string; parkedAt: string },
): string | null {
  if (!row) return null;
  // A human answer, or the escalation steward's (issue #1358 — it may assess closer-look gates on
  // opted-in work). Any other agent answer never counts.
  if (row.actor_kind !== "human" && !(row.actor_kind === "agent" && isStewardAgentId(row.actor_id))) return null;
  if (Number(row.auto_applied ?? 0) !== 0 || Number(row.reverted) !== 0) return null;
  if (row.element_id !== expect.elementId) return null;
  if (expect.processInstanceKey === "" || String(row.process_instance_key ?? "") !== expect.processInstanceKey) return null;
  // `>=`: an in-process resume can land in the same millisecond as the park; a stale completion from an
  // EARLIER park always precedes the job activation that wrote this park row.
  if (!(String(row.created_at) >= expect.parkedAt)) return null;
  try {
    const v: unknown = JSON.parse(row.variables_json);
    const answer = v !== null && typeof v === "object" && "answer" in v ? v.answer : undefined;
    return typeof answer === "string" && answer.trim() !== "" ? answer.trim() : null;
  } catch {
    return null;
  }
}

// ── Carry an acceptance across merge-only heads (issue #1052) ──────────────────────────────────
// An exact-head acceptance alone re-escalates on every merge from base / agent rebase even though the
// PR's own change is identical. `acceptanceFor` is the ONE decision both the converge-gate and the
// merge backstop use: exact-head acceptance first, else carry the NEWEST trusted acceptance forward
// when the PR-side diff (merge-base(base, sha)..sha) is unchanged. Fails CLOSED on any unreadable diff.

/** The audit marker posted when an acceptance carries to a merge-only head. It is itself an acceptance
 * marker for `head` (read by `assessmentAcceptor`), so a carried head is not recomputed or re-posted. */
export const ASSESSMENT_CARRIED_PREFIX = "nano-assessment: carried";
// The carried line embeds the ORIGINAL human acceptor (`by @login`): the audit comment is posted by the
// app under the operator's credentials, so its comment author is NOT the decision-maker. A carried line
// without a valid embedded acceptor never counts as an acceptance (fail closed).
const ASSESSMENT_CARRIED_LINE_RE =
  /^nano-assessment:[ \t]+carried[ \t]+([0-9a-f]{7,64})[ \t]+from[ \t]+([0-9a-f]{7,64})[ \t]+by[ \t]+@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?=[ \t]|$)/i;

/** Pure: the audit comment line recording a carried acceptance, attributed to the original acceptor. */
export function assessmentCarriedMarker(head: string, from: string, acceptor: string): string {
  return `${ASSESSMENT_CARRIED_PREFIX} ${head.slice(0, 7)} from ${from.slice(0, 7)} by @${acceptor} (merge-only head; PR diff unchanged)`;
}

/** Pure: the NON-authoritative audit line for a review-bound acceptance carried to a merge-only head (issues
 * #1994, #2045). It never parses as an acceptance (neither `accept` nor `carried`), so a reread cannot turn the
 * review-bound grant into an unbound human one: each read re-derives the carry from the original
 * host-granted comment and the PR-side diff instead. */
export function reviewBoundCarriedAuditLine(method: ReviewBoundMethod, head: string, from: string): string {
  return `nano-assessment-audit: ${REVIEW_BOUND_LABEL[method]} acceptance of ${from.slice(0, 7)} applies to ${head.slice(0, 7)} (merge-only head; PR diff unchanged; non-authoritative)`;
}

/** Pure: the sha a line-start acceptance marker names and the human it is attributed to — the comment
 * author for a first-hand accept, the embedded original acceptor for a carried line — or null. */
function markedAcceptance(line: string, author: string | null): { sha: string; login: string; from?: string } | null {
  const a = ASSESSMENT_ACCEPT_LINE_RE.exec(line);
  if (a) return author === null ? null : { sha: a[1].toLowerCase(), login: author };
  const c = ASSESSMENT_CARRIED_LINE_RE.exec(line);
  // GitHub logins are case-insensitive: canonicalise the reserved steward identity so a case variant
  // (`@Escalation-Steward`) can never dodge the steward checks (review r4959332361).
  if (c && !isBotLogin(c[3])) return { sha: c[1].toLowerCase(), login: c[3].toLowerCase() === STEWARD_ACCEPTOR ? STEWARD_ACCEPTOR : c[3], from: c[2].toLowerCase() };
  return null;
}

/** Pure: the newest trusted, non-bot acceptance on the PR (any head), or null. Newest by comment
 * `createdAt` (ties: later in the list, then later line in the body). Quoted markers never count. */
export function latestAcceptance(comments: readonly IssueComment[], grants: StewardGrants = NO_GRANTS): Accepted | null {
  let best: (Accepted & { at: string }) | null = null;
  for (const a of countedAcceptances(comments, grants)) {
    if (best === null || a.at >= best.at) best = { sha: a.sha, login: a.login, at: a.at, ...(a.method ? { method: a.method } : {}) };
  }
  return best ? { sha: best.sha, login: best.login, ...(best.method ? { method: best.method } : {}) } : null;
}

/** Pure: the comparison form of one file patch — the bytes verbatim. Hunk ranges, whitespace and
 * carriage returns are all substantive (a CR can be source content, e.g. `#!/bin/sh\r`), so a merge
 * that only shifts line numbers or line endings does NOT compare equal (it escalates, fail closed). */
export function normalisePatch(patch: string): string {
  // Hunk line ranges are KEPT: with them stripped, an edit relocated between blocks with identical
  // patch context compares equal (a hand-resolved merge could carry an unassessed edit). A pure line
  // shift therefore no longer carries — it escalates (fail closed).
  return patch;
}

/** One file of a PR-side diff: its normalised patch (null when GitHub omitted it — binary/too large). */
export type PrSideDiff = ReadonlyMap<string, string | null>;

/** Pure: the files whose PR-side diff differs between two heads, or null when the comparison is
 * inconclusive (an omitted patch on a file that appears in either side). Empty ⇒ identical. */
export function prDiffDelta(a: PrSideDiff, b: PrSideDiff): string[] | null {
  const norm = normalisePatch;
  const files = new Set([...a.keys(), ...b.keys()]);
  const out: string[] = [];
  for (const f of [...files].sort()) {
    const pa = a.get(f);
    const pb = b.get(f);
    if (pa === null || pb === null) return null;
    if (pa === undefined || pb === undefined || norm(pa) !== norm(pb)) out.push(f);
  }
  return out;
}

/** I/O seam for `acceptanceFor`: the PR-side diff of a sha (null/throw ⇒ inconclusive), and whether
 * `head` adds only merge commits on top of `from` (true), adds a non-merge commit (false), or is not a
 * verifiably not a descendant of it — e.g. a rebase (null). Unreadable ancestry must THROW (fail closed). */
export interface AssessmentCarryReader {
  prSideDiff: (sha: string) => Promise<PrSideDiff | null>;
  mergeOnly: (from: string, head: string) => Promise<boolean | null>;
}

export type AssessmentAcceptance =
  | { kind: "exact"; acceptor: string; method?: ReviewBoundMethod }
  | { kind: "carried"; acceptor: string; from: string; marker: string; method?: ReviewBoundMethod }
  | { kind: "conflicts"; from: string; files: string[] }
  | { kind: "none" };

/** The ONE acceptance decision for a head (issue #1052). Exact-head acceptance wins; else the newest
 * trusted acceptance carries when the PR-side diff is unchanged (a clean merge from base, or a rebase
 * with an identical diff). A merge-only head whose PR-side diff changed (hand-resolved conflicts) is
 * `conflicts`, naming the files. Anything else — a new PR commit, no prior acceptance, an inconclusive
 * or failed compare — is `none` (escalate as before). */
export async function acceptanceFor(
  comments: readonly IssueComment[],
  head: string,
  reader: AssessmentCarryReader | null | undefined,
  grants: StewardGrants = NO_GRANTS,
): Promise<AssessmentAcceptance> {
  const exact = exactAcceptance(comments, head, grants);
  if (exact !== null) return { kind: "exact", acceptor: exact.login, ...(exact.method ? { method: exact.method } : {}) };
  const prior = latestAcceptance(comments, grants);
  if (prior === null || !reader) return { kind: "none" };
  const d = await headDiffCarry(prior.sha, head.trim(), reader);
  if (d.kind === "carried") return { kind: "carried", acceptor: prior.login, from: prior.sha, marker: prior.method ? reviewBoundCarriedAuditLine(prior.method, head.trim(), prior.sha) : assessmentCarriedMarker(head.trim(), prior.sha, prior.login), ...(prior.method ? { method: prior.method } : {}) };
  return d.kind === "changed" && d.mergeOnly ? { kind: "conflicts", from: prior.sha, files: d.files } : { kind: "none" };
}

/** Post a carried acceptance's audit line unless a trusted comment on the PR already records it. An assessor,
 * auto-accept or steward carry is re-derived on EVERY read (its line is never an acceptance), so the gate, the merge
 * backstop and their redeliveries would otherwise each repeat it. The line names the source and target
 * heads, so it is its own dedupe key; a hit only skips the post and never grants anything. */
export async function postCarriedOnce(
  acceptance: AssessmentAcceptance,
  comments: readonly IssueComment[] | null,
  post: (marker: string) => Promise<void>,
): Promise<void> {
  if (acceptance.kind !== "carried") return;
  const { marker } = acceptance;
  const recorded = (comments ?? []).some(
    (c) => isTrustedAuthor(c.association, c.login) && markdownProseLines(c.body ?? "").some((l) => l.trim() === marker),
  );
  if (!recorded) await post(marker);
}

/** Outcome of comparing a head against an earlier (reviewed / accepted) head's PR-side diff. */
export type HeadDiffCarry =
  | { kind: "carried" }
  | { kind: "changed"; files: string[]; mergeOnly: boolean }
  | { kind: "none" };

/** The ONE "is this head's PR change identical to `from`'s" decision (issues #1052, #1497), shared by
 * the assessment carry and the clean-rebase review carry. `carried` — the PR-side diff is byte-identical
 * (hunk ranges included) and `head` adds no new non-merge commit on top of `from` (a merge from base,
 * or a rebase that applied every hunk unchanged). `changed` — the diff differs on a merge-only head or a
 * rebase (a hand-resolved conflict), naming the files. `none` — a new PR commit on top of `from`, or an
 * inconclusive/failed read (fail closed). */
export async function headDiffCarry(from: string, head: string, reader: AssessmentCarryReader): Promise<HeadDiffCarry> {
  if (!/^[0-9a-f]{7,64}$/i.test(from.trim()) || !/^[0-9a-f]{7,64}$/i.test(head.trim())) return { kind: "none" };
  try {
    const [was, now] = await Promise.all([reader.prSideDiff(from.trim()), reader.prSideDiff(head.trim())]);
    if (!was || !now) return { kind: "none" };
    const delta = prDiffDelta(was, now);
    if (delta === null) return { kind: "none" };
    // Ancestry first: a new NON-merge commit can change code while leaving the normalised diff equal
    // (an edit moved between repeated blocks) — never carry across one. `null` (verified non-descendant,
    // e.g. a rebase) still carries an IDENTICAL diff; unreadable ancestry throws ⇒ `none` below.
    const mergeOnly = await reader.mergeOnly(from.trim(), head.trim());
    if (mergeOnly === false) return { kind: "none" };
    // Only a byte-identical (hunk ranges included) PR-side diff carries. Any other change — even one
    // that only rewrote context — could relocate an edit.
    if (delta.length === 0) return { kind: "carried" };
    return { kind: "changed", files: delta, mergeOnly: mergeOnly === true };
  } catch {
    return { kind: "none" };
  }
}

/** Pure: the extra sentence an escalation carries when the head is merge-only with resolved conflicts. */
export function conflictsNote(a: { from: string; files: readonly string[] }): string {
  return `Merge-only head since the accepted ${a.from.slice(0, 7)}; conflicts resolved in ${a.files.join(", ")}; assess the resolution. `;
}

/** The question a recovered (untracked) PR escalation task carries when its OWNING escalation cannot be
 * identified (the instance's seeded `escalationId` is missing or names no open escalation of the PR).
 * Its real question is unknown, so it may be a human-only assessment: this explicit marker (never a
 * null/undefined "no question") keeps the task human-only — the steward never claims it and no
 * automated completer resolves it — until the context is recovered. */
export const ESCALATION_CONTEXT_UNAVAILABLE_QUESTION =
  "Escalation context unavailable: this task's owning escalation could not be identified, so its question is unknown. It may be a human-only assessment — answer it from the PR directly.";

/** Pure: is this question the explicit "owning escalation context unavailable" marker? */
export function isEscalationContextUnavailable(question: string | null | undefined): boolean {
  return question === ESCALATION_CONTEXT_UNAVAILABLE_QUESTION;
}
