// One typed, idempotent "accept this human assessment" operation (issue #1699).
//
// A "Needs a closer look" park (app/humanAssessment.ts) is cleared by a trusted human's
// `nano-assessment: accept <sha>` PR comment. Before this module an operator did that by hand: post the
// marker, then hope the poller resumed the right task — and a batch of hand-written markers drifted
// (wrong sha, rationale inside the marker comment, a repeat that re-escalated the same head). This is the
// ONE action both workflows share — the convergence loop's `wait-answer` and the merge loop's
// `wait-merge-answer` — so an acceptance is validated, written and resumed the same way every time:
//
//   1. Replay: a task this action (or the poller's marker resume) already completed with `accept` is
//      reported as already accepted — no second marker, no second completion (same-head repeat /
//      redelivery after completion).
//   2. Validate: the task is an open assessment park for THIS PR, parked on `expectedHead`; the PR's head
//      is still `expectedHead` (a concurrent push refuses — acceptance never carries across a new
//      commit); the head-current Copilot verdict is assessment-only (no open thread, no other finding).
//   3. Marker: post ONLY the sha marker line when no trusted acceptance of the head exists yet (a retry
//      after a marker write reuses it). The rationale is never put in the comment — it is retained on
//      the completion ledger (`task_completions.variables_json`).
//   4. Authority: the marker is read back and must resolve to a trusted, non-bot human acceptor (the
//      SAME `assessmentAcceptor` rule the gates read) — the completion is attributed to that human.
//   5. Resume: complete the parked task with `assessmentAcceptVariables` (the shape the poller's marker
//      resume uses), and report whether the gate advanced.
//
// Acceptance alone never dispatches a fix round: the convergence resume carries `assessmentResume`,
// which routes straight back to the converge-gate. Every other gate (checks, human holds, unresolved
// findings, the clean-rebase carry policy) is left to the gates themselves — this action only answers
// the assessment park.
import { parseReviewOpenFindings } from "./github.ts";
import { assessmentAcceptMarker, assessmentAcceptor, assessmentAcceptVariables, assessmentHeadFromQuestion, isAssessmentOnly, isStewardAgentId, STEWARD_ACCEPTOR } from "./humanAssessment.ts";
import type { IssueComment } from "./issuePrLink.ts";
import { isBotLogin } from "./operatorFeedback.ts";
import { parsePr } from "./prParse.ts";
import { PR_WAIT_ANSWER_ELEMENT, PR_WAIT_MERGE_ANSWER_ELEMENT } from "./userTasks.ts";

export interface AcceptAssessmentInput {
  userTaskKey: string;
  /** `owner/repo#N` — must be the parked task's subject. */
  prKey: string;
  /** The head the operator assessed — a FULL 40-char (SHA-1) or 64-char (SHA-256) hex sha, compared
   *  exactly (issue #1725): an abbreviated sha is refused so a prefix can never match a different head. */
  expectedHead: string;
  /** Why the head is accepted. Retained on the completion ledger, never posted in the marker comment. */
  rationale: string;
  /** The requesting operator (audit only — authority is the marker's trusted author). */
  actor: string;
}

/** The open parked task as the read model projects it. */
export interface AssessmentTask {
  elementId: string;
  question: string | null;
  subjectKey: string;
  processInstanceKey: string | null;
}

/** I/O seam — every read and write the action makes, injected so both workflows and every retry
 *  interleaving are testable without GitHub or an engine. */
export interface AcceptAssessmentIo {
  openTask: (userTaskKey: string) => Promise<AssessmentTask | null>;
  /** A non-reverted `accept` completion already recorded for this task, or null. */
  priorAcceptance: (userTaskKey: string) => Promise<PriorAcceptance | null>;
  /** The PR's live head sha. MUST be an UNCACHED read (never the poller's snapshot cache): it is read
   *  twice — once to validate, once after the marker write to catch a push in between (issue #1725). */
  prHead: (repo: string, n: number) => Promise<string | null>;
  latestReview: (repo: string, n: number) => Promise<{ body: string; commitId: string | null } | null>;
  threads: (repo: string, n: number) => Promise<readonly { isResolved: boolean }[] | null>;
  comments: (repo: string, n: number) => Promise<IssueComment[] | null>;
  postComment: (repo: string, n: number, body: string) => Promise<boolean>;
  /** Authorize the caller on the OPEN task, run after the replay path and before any GitHub write (the
   *  marker cannot be undone by a later completion refusal). Returns a refusal, or null to proceed. */
  authorize?: (userTaskKey: string) => Promise<{ status: 403 | 409; error: string } | null>;
  complete: (
    userTaskKey: string,
    task: AssessmentTask,
    variables: Record<string, unknown>,
    acceptor: string,
  ) => Promise<{ ok: true; completionId: number } | { ok: false; reason: string }>;
}

/** A recorded acceptance: the ledger row plus the element + variables it was completed with. */
export interface PriorAcceptance {
  completionId: number;
  acceptor: string;
  elementId: string | null;
  variables: Record<string, unknown>;
}

export type AssessmentWorkflow = "convergence" | "merge";

export type AcceptAssessmentResult =
  | {
      ok: true;
      outcome: "accepted" | "already-accepted";
      workflow: AssessmentWorkflow | null;
      head: string;
      acceptor: string;
      markerPosted: boolean;
      completionId: number;
      /** True once the parked task is completed — the gate's token has moved on. */
      gateAdvanced: true;
    }
  | { ok: false; status: 400 | 403 | 404 | 409 | 502; error: string; gateAdvanced: false; markerPosted?: boolean };

const WORKFLOW_BY_ELEMENT: Readonly<Record<string, AssessmentWorkflow>> = {
  [PR_WAIT_ANSWER_ELEMENT]: "convergence",
  [PR_WAIT_MERGE_ANSWER_ELEMENT]: "merge",
};

/** Pure: the workflow an assessment park belongs to, or null for any other element. */
export function assessmentWorkflow(elementId: string): AssessmentWorkflow | null {
  return WORKFLOW_BY_ELEMENT[elementId] ?? null;
}

/** A full commit sha: 40 hex (SHA-1) or 64 hex (SHA-256). Abbreviations are refused (issue #1725). */
const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Pure: exact equality of two FULL shas (case-insensitive) — never a prefix match. */
export function sameFullSha(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return FULL_SHA_RE.test(x) && x === y;
}

/** Pure: does the parked question's (process-authored, possibly abbreviated) head name the full sha? */
function parkedOn(parked: string, full: string): boolean {
  const p = parked.trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(p) && FULL_SHA_RE.test(full) && full.startsWith(p);
}


const fail = (status: 400 | 403 | 404 | 409 | 502, error: string, markerPosted?: boolean): AcceptAssessmentResult => ({
  ok: false,
  status,
  error,
  gateAdvanced: false,
  ...(markerPosted === undefined ? {} : { markerPosted }),
});

/** Pure: replay a recorded acceptance only when it answered THIS assessment — an assessment park, for
 *  this PR, on the requested head. An unbound or mismatched completion is never reported as success. */
function replay(prior: PriorAcceptance, prKey: string, expected: string, markerPosted: boolean): AcceptAssessmentResult {
  const workflow = prior.elementId === null ? null : assessmentWorkflow(prior.elementId);
  const head = typeof prior.variables.assessmentHead === "string" ? prior.variables.assessmentHead : "";
  const recordedPr = typeof prior.variables.assessmentPrKey === "string" ? prior.variables.assessmentPrKey : "";
  if (workflow === null || !head || recordedPr !== prKey) return fail(409, "the task's recorded acceptance is not an assessment acceptance of this PR", markerPosted);
  if (!sameFullSha(head, expected)) return fail(409, `the task's acceptance was recorded for ${head.slice(0, 7)}, not ${expected.slice(0, 7)}`, markerPosted);
  return { ok: true, outcome: "already-accepted", workflow, head, acceptor: prior.acceptor, markerPosted, completionId: prior.completionId, gateAdvanced: true };
}

/** Pure: a bot login, the bare steward label, or a real steward agent id (`escalation-steward:<pik>`) —
 *  none may act as (or be credited as) a human acceptor. */
function isNonHumanActor(id: string): boolean {
  return isBotLogin(id) || id.toLowerCase() === STEWARD_ACCEPTOR || isStewardAgentId(id);
}

/** The ONE assessment-acceptance action (issue #1699). See the module header for the contract. */
export async function acceptAssessment(io: AcceptAssessmentIo, input: AcceptAssessmentInput): Promise<AcceptAssessmentResult> {
  const userTaskKey = input.userTaskKey.trim();
  const pr = parsePr(input.prKey);
  const prKey = pr ? `${pr.repo}#${pr.number}` : "";
  const expected = input.expectedHead.trim().toLowerCase();
  const rationale = input.rationale.trim();
  const actor = input.actor.trim();
  if (!userTaskKey) return fail(400, "userTaskKey is required");
  if (!pr) return fail(400, "prKey must be owner/repo#N");
  if (!FULL_SHA_RE.test(expected)) return fail(400, "expectedHead must be a full 40- or 64-char hex sha");
  if (!rationale) return fail(400, "rationale is required");
  if (!actor) return fail(400, "actor is required");
  if (isNonHumanActor(actor)) return fail(403, `actor ${actor} may not accept a human assessment`);

  // 1. Replay a completed acceptance (same-head repeat, redelivery after completion). The ledger is
  //    authoritative, not the open-task projection: a completed task's projection can survive (its
  //    deletion is best-effort), so a recorded acceptance is replayed BEFORE consulting the projection —
  //    otherwise a retry would re-validate GitHub and fail (502/409) despite a completed acceptance.
  const recorded = await io.priorAcceptance(userTaskKey);
  if (recorded !== null) return replay(recorded, prKey, expected, false);
  const task = await io.openTask(userTaskKey);
  if (task === null) {
    // The poller may have completed the task (and deleted its projection) between the read above and
    // openTask: re-read the ledger before reporting 404, so a recorded acceptance is still replayed.
    const raced = await io.priorAcceptance(userTaskKey);
    if (raced !== null) return replay(raced, prKey, expected, false);
    return fail(404, "no open assessment task with that key");
  }

  if (io.authorize) {
    const refused = await io.authorize(userTaskKey);
    if (refused) return fail(refused.status, refused.error);
  }

  // 2. Validate the park, the head and the verdict.
  const workflow = assessmentWorkflow(task.elementId);
  if (workflow === null) return fail(409, `task ${userTaskKey} (${task.elementId}) is not an assessment park`);
  if (task.subjectKey !== prKey) return fail(409, `task ${userTaskKey} belongs to ${task.subjectKey}, not ${pr.repo}#${pr.number}`);
  const parkedHead = assessmentHeadFromQuestion(task.question);
  if (parkedHead === null) return fail(409, `task ${userTaskKey} is not parked on a human assessment`);
  if (!parkedOn(parkedHead, expected)) return fail(409, `task ${userTaskKey} is parked on ${parkedHead.slice(0, 7)}, not ${expected.slice(0, 7)}`);
  const head = await io.prHead(pr.repo, pr.number);
  if (head === null) return fail(502, "could not read the PR head");
  if (!sameFullSha(head, expected)) return fail(409, `head changed: ${pr.repo}#${pr.number} is at ${head.slice(0, 7)}, not ${expected.slice(0, 7)}`);
  const review = await io.latestReview(pr.repo, pr.number);
  if (review === null) return fail(502, "could not read the latest Copilot review");
  if (review.commitId === null || !sameFullSha(review.commitId, head)) return fail(409, "the latest Copilot review is not head-current");
  const threads = await io.threads(pr.repo, pr.number);
  if (threads === null) return fail(502, "could not read the review threads");
  if (!isAssessmentOnly(parseReviewOpenFindings(review.body), threads)) {
    return fail(409, "the head-current verdict is not assessment-only (open threads or other findings remain)");
  }

  // 3. Write the marker unless a trusted acceptance of this head is already on the PR.
  const before = await io.comments(pr.repo, pr.number);
  if (before === null) return fail(502, "could not read the PR comments");
  let acceptor = assessmentAcceptor(before, head);
  let markerPosted = false;
  if (acceptor === null) {
    if (!(await io.postComment(pr.repo, pr.number, assessmentAcceptMarker(head)))) return fail(502, "could not post the acceptance marker");
    markerPosted = true;
    // 4. Authority: the marker counts only if its author is a trusted human.
    const after = await io.comments(pr.repo, pr.number);
    if (after === null) return fail(502, "could not re-read the PR comments", markerPosted);
    acceptor = assessmentAcceptor(after, head);
    if (acceptor === null) return fail(403, "the posting account is not a trusted author; the marker does not count", markerPosted);
  }
  if (isNonHumanActor(acceptor)) return fail(403, "a steward acceptance is completed by the steward, not this action", markerPosted);

  // A push between the marker write and the resume: the marker names the OLD head only, so it is inert;
  // refuse to resume the park (the gate re-escalates for the new head).
  const still = await io.prHead(pr.repo, pr.number);
  if (still === null || !sameFullSha(still, expected)) return fail(409, "head changed while accepting; the acceptance does not carry", markerPosted);

  // 5. Resume.
  const variables = { ...assessmentAcceptVariables(task.elementId, { head, prKey }), assessmentRationale: rationale, assessmentRequestedBy: actor };
  let done: Awaited<ReturnType<AcceptAssessmentIo["complete"]>>;
  try {
    done = await io.complete(userTaskKey, task, variables, acceptor);
  } catch (err) {
    // A THROWN completion (the production completer rethrows engine failures) may equally be the loser
    // of a race with the poller's marker resume: reconcile it the same way, rethrow only when no
    // acceptance was recorded.
    const prior = await io.priorAcceptance(userTaskKey);
    if (prior !== null) return replay(prior, prKey, expected, markerPosted);
    throw err;
  }
  if (!done.ok) {
    // The poller's marker resume may have won the race: report its completion, never a second one.
    const prior = await io.priorAcceptance(userTaskKey);
    if (prior !== null) return replay(prior, prKey, expected, markerPosted);
    return fail(409, `could not resume the task: ${done.reason}`, markerPosted);
  }
  return { ok: true, outcome: "accepted", workflow, head, acceptor, markerPosted, completionId: done.completionId, gateAdvanced: true };
}
