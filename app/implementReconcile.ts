// Implement-step reconcile — reconcile the implement-cell result from GitHub BEFORE escalating to a
// human (issue #801).
//
// The shared `implement-cell` (resources/processes/implement-cell.bpmn) routes ANY implement-step
// outcome that is not a clean terminal (`opened`/`blocked`/`skipped`) to a human escalation. But a
// harness that returns NO machine-readable result envelope (a blank/absent `status`) can still have
// pushed the slice's branch and opened a green PR — a machine-observable, recoverable outcome the
// escalation question literally asked a human to go and check (#796's implement-stage twin). Dead-
// ending that at a person is the defect.
//
// This is the CANONICAL, pure decision for the cell's reconcile step: on a blank/absent `status` — OR
// an off-vocabulary status such as `completed` that CLAIMED completion without being a recognised
// terminal (issue #865) — look for an OPEN PR opened from the cell's deterministic branch
// (`feat/<task.id>`, the agent-guide convention every implement-cell caller shares — see
// resources/prompts/feature.md) and, when one exists, ADOPT it (derive `status = "opened"` + a `pr`
// key) so the run converges exactly as if the agent had reported it — no human escalation. When no PR
// is observable, a claimed-completion-without-delivery is AUTO-RETRIED once with a nudge (#865) before
// it escalates; a true no-result escalates as today. The GitHub read is injected (the canonical
// `listPrsForHead`) so this stays a pure, exhaustively testable mirror of the `ic_reconcile_gw`
// gateway — no second GitHub reconciler.

import { isFalseAuthEscalation } from "./authFaultEscalation.ts";
import { hasAnswerableQuestion } from "./escalationTaxonomy.ts";
import type { BranchLookup, ComparisonLookup, PrCreator } from "./featureReconcile.ts";
import { FIRST_PUSH_DRAFT_MARKER, type HeadPr, RECOVERED_DRAFT_MARKER } from "./github.ts";
import { isClaimedCompletion } from "./implementEscalationReason.ts";
import { KEYLESS_OPENED_SUMMARY } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { sliceBranchCreate } from "./repoEnvelope.ts";

/** The escalate-arm inputs the reconcile step reads from the implement-cell scope. `subjectKey` is the
 *  cell's `owner/repo#N` subject (a feature run's `feature_key`, or a wave slice's epic `plan_key`) —
 *  its `owner/repo` half is the repository to look in. `taskId` is `task.id`, which fixes the
 *  deterministic implement branch `feat/<task.id>`. `status` is the (blank, on this arm) implement-step
 *  status. `pr` is any PR key already in scope (the implement harness may have set it) — carried through
 *  unchanged on the non-adopt fall-through so re-emitting the output never wipes it. `baseBranch` is the
 *  run's pinned base branch (the epic/graph integration branch every implement-cell caller maps into the
 *  cell scope): when known, only a PR whose base matches it is adoptable, so a stale/unrelated PR sharing
 *  the deterministic head branch but targeting a different base is never adopted. */
export interface ReconcileImplementInput {
  status: unknown;
  subjectKey: unknown;
  taskId: unknown;
  pr?: unknown;
  baseBranch?: unknown;
  /** The agent's own question. An answerable question means a GENUINE escalation even under an
   *  off-vocabulary status — honour it (escalate), never auto-reconcile/auto-retry over it. */
  question?: unknown;
  /** The agent's own summary — passed through unchanged, except on the keyless-`opened` fail-closed arm
   *  where it is stamped with `KEYLESS_OPENED_SUMMARY` so the provenance survives an Abandon/SLA
   *  auto-abandon into record-feature / record-wave / the finalizer (issue #1011 review). */
  summary?: unknown;
  /** Whether this slice has ALREADY consumed its one automatic retry (the `implementRetried` process
   *  variable). A claimed-completion-without-delivery is auto-retried ONCE (issue #865) before it
   *  escalates; this flag bounds that race to a single retry. */
  retried?: unknown;
  /** The branch the agent reported it actually pushed (its result's `branch` key, when present) —
   *  issue #1011. Looked up FIRST, then the deterministic `feat/<task.id>` fallback, so an agent that
   *  pushed a non-deterministic branch is still reconcilable. */
  branch?: unknown;
  /** Whether the supervisor's post-round push SUCCEEDED (issue #1193). With an auth-fault `question` it
   *  marks a FALSE "restore GitHub auth" escalation: reconcile the pushed branch instead of paging. */
  supervisorPushed?: boolean;
  /** The head SHA the supervisor reported pushing for THIS run's implement round (issue #1198) — the
   *  per-run branch-ownership proof. A plan-local task id (`t1`) does not make `feat/<id>` globally
   *  unique, so its pushed branch is auto-opened ONLY when the remote branch head is exactly this SHA:
   *  the branch then carries this run's own push, never another plan's leftover. The caller must pass
   *  only a RUN-AUTHORED head (`runAuthoredHead`: the SHA is among this run's own commits) — a re-push
   *  of an unchanged leftover head reports `pushed: true` too, and is not ownership evidence. */
  pushedHead?: unknown;
  /** Whether the slice's remote branch was CONFIRMED ABSENT when this slice started (issue #1198,
   *  recorded in run state by `pr.slice-branch` as `sliceBranchAbsentAtStart`). The second half of the
   *  plan-local ownership proof: a run-authored head on top of a LEFTOVER branch (another plan's prior
   *  commits) is not this run's branch. Only a literal `true` counts — absent/unknown fails closed. */
  branchAbsentAtStart?: unknown;
}

/** The reconcile decision. `reconciled` is the `ic_reconcile_gw` gate: true → adopt-and-converge (with
 *  `status = "opened"` + `pr` set); false → retry-or-escalate. `retry` is the auto-retry arm (issue
 *  #865): true → re-dispatch the implement agent ONCE with `retryNudge` appended to its prompt; false →
 *  escalate as today. `retried` is the bounded-once marker re-emitted into `implementRetried` so the
 *  second pass can never retry again. `status`/`pr` are re-emitted so the cell (and its caller) route on
 *  the resolved values. `deliveryVerified` is the EVIDENCE the escalation reason needs (issue #865
 *  review): `true` ONLY when a GitHub lookup actually ran and CONFIRMED the delivery state (an adoptable
 *  PR, or a verified absence); `false` when no lookup ran, it threw, or the transport was unavailable —
 *  so the reason never asserts an UNVERIFIED "no pull request / none was found". */
export interface ReconcileImplementResult {
  reconciled: boolean;
  status: string | null;
  pr: string | null;
  retry: boolean;
  retryNudge: string | null;
  retried: boolean;
  deliveryVerified: boolean;
  /** Human-readable lookup evidence for a keyless `opened` that could NOT be reconciled (issue #1011):
   *  "reported opened but no PR from <branch> into <base>". Present ONLY on that arm (omitted
   *  otherwise) so the escalation reason can name exactly what was looked for. */
  evidence?: string;
  /** The (possibly provenance-stamped) summary — see `ReconcileImplementInput.summary`. */
  summary: string | null;
}

/** The injected GitHub read — the canonical `listPrsForHead(repo, headBranch, token)` (so this module
 *  never grows a second PR-lookup transport). */
export type OpenPrLookup = (repo: string, branch: string, token: string) => Promise<HeadPr[] | null>;

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

/** Reconcile (look for a delivered PR) when the agent left no CLEAN, intentional result to route on:
 *  a blank/absent status (#796/#801's no-result), OR an AFFIRMATIVE-completion alias such as `completed`
 *  that CLAIMED completion without being a recognised terminal (#865) — both may nonetheless have pushed
 *  the branch and opened a green PR. A genuine escalation (`status = "escalated"`, or ANY status carrying
 *  an answerable `question`), and a reported non-completion outcome (`failed`/`needs_input`/unknown), are
 *  honoured as the agent's own decision and escalate accurately — never silently reconciled/adopted as a
 *  success by a branch PR that may be unrelated (#865 review). */
export function shouldReconcileImplement(status: unknown, question?: unknown, pr?: unknown, supervisorPushed?: boolean): boolean {
  // Issue #1193: an auth-fault escalation on a job the supervisor pushed is false — the work is on the
  // remote, so reconcile it (adopt / open the PR from the pushed branch) rather than honour the question.
  if (isFalseAuthEscalation({ question, supervisorPushed })) return true;
  if (hasAnswerableQuestion(typeof question === "string" ? question : null)) return false;
  return str(status) === undefined || isClaimedCompletion(status) || isKeylessOpened(status, pr);
}

/** True iff the agent reported the clean `opened` terminal but its result carried NO `pr` key (issue
 *  #1011) — it opened the PR itself with `gh pr create` and left `pr` out of the envelope. Downstream
 *  (the wave gate, `converge-cell`) keys entirely on `pr`, so this is NOT a clean finish: the cell
 *  routes it through the reconcile step (mirror of the `ic_done` guard in implement-cell.bpmn) to
 *  recover the key from GitHub, or escalate with evidence — never pass `pr: null` downstream. */
export function isKeylessOpened(status: unknown, pr: unknown): boolean {
  return str(status) === "opened" && str(pr) === undefined;
}

/** The head branches to look up, in priority order (issue #1011): the branch the agent REPORTED it
 *  pushed (feature runs may use e.g. `feat/issue-<N>`), then the deterministic `feat/<task.id>`
 *  fallback — de-duplicated. */
export function reconcileBranches(taskId: string, reportedBranch?: unknown): string[] {
  const out: string[] = [];
  const reported = str(reportedBranch);
  if (reported) out.push(reported);
  const det = implementCellBranch(taskId);
  if (!out.includes(det)) out.push(det);
  return out;
}

/** The nudge appended to the implement agent's prompt on its one automatic retry (issue #865), naming
 *  exactly what was missing (an ADOPTABLE PR on the run's base) and the workspace-confinement rule.
 *  `status` is the off-vocabulary status it reported.
 *
 *  It does NOT over-assert "no branch was pushed / your work was discarded" (#865 review): this nudge
 *  also fires when an open PR merely targets the WRONG base (a verified absence ON the run's base), where
 *  the pushed work was NOT discarded. So it describes the missing ADOPTABLE PR and points the agent at
 *  recovering an already-pushed branch or retargeting an existing PR — consistent with the resume
 *  instructions in `resources/prompts/feature.md` (check `git ls-remote`, continue from an existing
 *  branch/PR rather than restarting). */
export function retryNudgeFor(status: string): string {
  return `\n\n---\n\n**Automatic retry — your previous attempt claimed completion but no adoptable pull request was found.** You reported status "${status}", yet a GitHub lookup confirmed there is no adoptable pull request for this slice on its base branch. Your work may NOT be lost: if you already pushed the \`feat/<task.id>\` branch, recover it — check the remote with \`git ls-remote --heads origin feat/<task.id>\`, and if a pull request exists but targets the WRONG base, retarget it onto this run's base branch with \`gh pr edit --base <base>\`. Otherwise you likely worked OUTSIDE your run workspace (e.g. \`cd /tmp\`), and those edits were discarded on teardown. This is your FINAL automatic retry; the next failure escalates to a human. Work ONLY inside your run workspace, then \`git commit -s\`, push \`feat/<task.id>\`, and open a PR on the correct base as a first-push draft with \`gh pr create --draft --head feat/<task.id>\`, ending its body with the \`${FIRST_PUSH_DRAFT_MARKER}\` marker line (never run \`gh pr ready\` yourself). Report \`status: "opened"\` with the \`pr\` key — not "${status}".`;
}

/** The cell's deterministic implement branch — `feat/<task.id>` (resources/prompts/feature.md).
 *  Delegates to the ONE canonical `sliceBranchCreate` (issue #945) so the reconcile lookup, the
 *  repository-envelope `branch.create` the harness cuts, and the prompt's branch instruction all share
 *  a single derivation — they can never drift into two branch-naming sources. A task id reaching the
 *  reconcile step is always a real id, so the derivation is never null here; the `?? `` fallback is
 *  defensive only (an implausible id would simply find no adoptable PR, the pre-existing behaviour). */
export function implementCellBranch(taskId: string): string {
  return sliceBranchCreate(taskId) ?? `feat/${taskId}`;
}

/** The adoptable-PR verdict for a head-branch listing. Only OPEN PRs are candidates (a merged/closed PR
 *  is not an in-flight result to converge); when `baseBranch` is given, only an open PR whose `baseRef`
 *  matches it is a candidate. Adoption requires EXACTLY ONE candidate: GitHub can carry several open PRs
 *  from one head branch (a stale one from an earlier attempt plus a fresh one, or one per base), and
 *  adopting whichever the API lists first could converge the stale/unrelated PR — so more than one
 *  candidate is `ambiguous`, never silently resolved. `none` covers an absent listing (no transport) too. */
export type AdoptableVerdict =
  | { kind: "none" }
  | { kind: "one"; pr: HeadPr }
  | { kind: "ambiguous"; prs: HeadPr[] };

export function classifyAdoptablePrs(prs: HeadPr[] | null, baseBranch?: string): AdoptableVerdict {
  if (!prs) return { kind: "none" };
  const base = typeof baseBranch === "string" ? baseBranch.trim() : "";
  const candidates = prs.filter((p) => p.state === "open" && (!base || p.baseRef === base));
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "one", pr: candidates[0] };
  return { kind: "ambiguous", prs: candidates };
}

/** The single adoptable PR from a head-branch listing, or `null` when there is none OR the listing is
 *  ambiguous (see `classifyAdoptablePrs`). */
export function pickAdoptablePr(prs: HeadPr[] | null, baseBranch?: string): HeadPr | null {
  const v = classifyAdoptablePrs(prs, baseBranch);
  return v.kind === "one" ? v.pr : null;
}

/** The canonical implement-cell reconcile decision (mirror of `ic_reconcile_gw`). Best-effort: any
 *  missing input, unusable transport, or lookup failure falls through to `escalate` — never worse than
 *  today's behaviour, and idempotent (a pure GitHub read that adopts the SAME open PR on a re-run, so
 *  a re-dispatch never opens or double-adopts a second PR). */
export async function reconcileImplement(
  input: ReconcileImplementInput,
  lookup: OpenPrLookup,
  token: string,
  deliver?: BranchDeliveryIo,
): Promise<ReconcileImplementResult> {
  const res = await reconcileImplementCore(input, lookup, token, deliver);
  const summary = str(input.summary) ?? null;
  // A keyless `opened` that could NOT be reconciled (verified absence, ambiguous listing, failed/null
  // lookup, missing inputs, or an answerable question) must NEVER leave the cell with the SUCCESS status
  // `opened` and no PR (issue #1011 review): an operator Abandon or the escalation-SLA auto-abandon ends
  // the cell straight from the escalation, and `record-feature` would persist a terminal `opened` row with
  // `pr_key: null` — read as delivered. Fail closed: rewrite to the non-success `blocked`, and always
  // carry lookup evidence so the escalation reason names what happened.
  if (!res.reconciled && isKeylessOpened(input.status, input.pr)) {
    return {
      ...res,
      status: "blocked",
      summary: stampKeylessOpened(summary),
      evidence: !res.evidence
        ? "reported opened but its PR could not be looked up on GitHub"
        : res.evidence.startsWith("reported opened")
          ? res.evidence
          : `reported opened but ${res.evidence}`,
    };
  }
  return { ...res, summary };
}

/** Prefix the shared keyless-`opened` marker onto a summary (idempotent). The marker is the ONE
 *  provenance channel downstream consumers key on: record-feature refuses blocked-delivery recovery for
 *  it. */
export function stampKeylessOpened(summary: string | null): string {
  if (!summary) return KEYLESS_OPENED_SUMMARY;
  if (summary.startsWith(KEYLESS_OPENED_SUMMARY)) return summary;
  return `${KEYLESS_OPENED_SUMMARY} — ${summary}`;
}

type CoreResult = Omit<ReconcileImplementResult, "summary">;

/** The injected GitHub compare + PR create (issue #1138) — the canonical `compareCommits` /
 *  `createPullRequest`. When supplied, a slice branch that was PUSHED (ahead of base) but has no PR —
 *  an agent that crashed mid-implementation, or ended without a result — gets its draft PR opened
 *  and adopted, instead of re-running the implementation (auto-retry) or escalating. */
export interface BranchDeliveryIo {
  /** Branch head read (canonical `fetchBranchHead`): `null` = the branch does not exist (confirmed
   *  absent — nothing was pushed), a throw = unknown. Distinguishes "never pushed" (retry is safe)
   *  from a compare/create failure on a pushed branch (retry would redo delivered work). */
  branch: BranchLookup;
  compare: ComparisonLookup;
  createPr?: PrCreator;
}

/** Title/body of a PR the implement reconcile opens from a pushed slice branch (issue #1138). A
 *  NON-closing ref: the agent never vouched for the delivery, so the scope classifier must not see a
 *  `Closes` it never claimed. */
export function recoveredPrTitle(issueKey: string, taskId: string): string {
  return `feat: ${issueKey} ${taskId} (recovered delivery)`;
}

/** `issueKey` is the CHILD task's own issue (`owner/repo#<N>` from its `issue-<N>` id), never the run's
 *  subject: in an epic the subject is the parent epic, and attributing the recovered PR to it would mis-
 *  link the child's work (issue #1143). When the subject differs it is kept as a `Part of` context ref. */
export function recoveredPrBody(issueKey: string, branch: string, subjectKey?: string): string {
  return [
    `Refs ${issueKey}`,
    ...(subjectKey && subjectKey !== issueKey ? [`Part of ${subjectKey}`] : []),
    "",
    `The implementation agent pushed \`${branch}\` but ended without opening a pull request (no`,
    `result, or a crash mid-implementation), so the implement-cell reconcile opened this PR from the`,
    `pushed branch (issue #1138) instead of re-running the implementation. Opened as a draft because`,
    `the agent never vouched for it as review-ready.`,
    "",
    RECOVERED_DRAFT_MARKER,
  ].join("\n");
}

async function reconcileImplementCore(
  input: ReconcileImplementInput,
  lookup: OpenPrLookup,
  token: string,
  deliver?: BranchDeliveryIo,
): Promise<CoreResult> {
  const alreadyRetried = input.retried === true;
  const escalate: CoreResult = {
    reconciled: false,
    status: str(input.status) ?? null,
    // Carry any existing PR key through unchanged — the reconcile step's `pr` output is mapped back
    // into the process variable, so returning a bare `null` here would wipe a `pr` the implement
    // harness already set. Only a successful adoption below overwrites it.
    pr: str(input.pr) ?? null,
    retry: false,
    retryNudge: null,
    retried: alreadyRetried,
    // No lookup has CONFIRMED the delivery state on any fall-through path (no lookup ran, it threw, or
    // the transport was unavailable) — the escalation reason must not assert an unverified absence
    // (#865 review). Only the successful-lookup paths below flip this to `true`.
    deliveryVerified: false,
  };
  if (!shouldReconcileImplement(input.status, input.question, input.pr, input.supervisorPushed)) return escalate;
  const taskId = str(input.taskId);
  // `subjectKey` shares the `owner/repo#N` shape parsePr validates; we use only its `repo` half.
  const parsed = parsePr(input.subjectKey);
  if (!taskId || !parsed) return escalate;
  const branches = reconcileBranches(taskId, input.branch);
  const base = str(input.baseBranch);
  let adopt: HeadPr | null = null;
  let adoptBranch: string | null = null;
  let ambiguous: { branch: string; prs: HeadPr[] } | null = null;
  for (const branch of branches) {
    let prs: HeadPr[] | null;
    try {
      prs = await lookup(parsed.repo, branch, token);
    } catch {
      // GitHub is unavailable — a failed lookup does NOT establish that delivery is missing, so it must
      // never consume the one automatic retry (issue #865 review). Escalate (best-effort, unchanged from
      // the pre-#865 no-result behaviour); the next reconcile pass can retry/adopt once GitHub recovers.
      return escalate;
    }
    // A `null` listing is an unavailable transport (no token), not a confirmed "no PR" — same reasoning
    // as the thrown case: escalate rather than retry on unconfirmed state.
    if (prs === null) return escalate;
    const verdict = classifyAdoptablePrs(prs, base);
    if (verdict.kind === "ambiguous") {
      ambiguous = { branch, prs: verdict.prs };
      break;
    }
    if (verdict.kind === "one") {
      adopt = verdict.pr;
      adoptBranch = branch;
      break;
    }
  }
  if (ambiguous) {
    // Several open PRs match — adopting any one could converge a stale PR. Escalate with the ambiguity
    // diagnostics (no auto-retry: a retry would not make the listing less ambiguous).
    const nums = ambiguous.prs.map((p) => `#${p.number}`).join(", ");
    return {
      ...escalate,
      evidence: `ambiguous: ${ambiguous.prs.length} open PRs (${nums}) from ${ambiguous.branch} into ${base ?? "any base"}`,
    };
  }
  if (adopt && adoptBranch && deliver && globallyUniqueIssueNumber(taskId) === null) {
    // #1198 review: a plan-local branch name (`feat/t1`) is not globally unique, so an open PR on it may
    // be another plan's leftover — or the PR a prior pass created right before the branch moved (the
    // post-create re-read escalated, but the PR stayed open). Adopt it ONLY when the branch head is
    // still exactly this run's supervisor-reported push; otherwise escalate unverified.
    let head: string | null;
    try {
      head = await deliver.branch(parsed.repo, adoptBranch, token);
    } catch {
      return escalate;
    }
    if (!head || !ownsPlanLocalBranch(head, input, adoptBranch, taskId)) return escalate;
  }
  if (adopt) {
    return {
      reconciled: true,
      status: "opened",
      pr: `${parsed.repo}#${adopt.number}`,
      retry: false,
      retryNudge: null,
      retried: alreadyRetried,
      // The lookup SUCCEEDED and found the adoptable PR — delivery is verified (present).
      deliveryVerified: true,
    };
  }
  // Issue #1138: the branch may be PUSHED with no PR (a crash mid-implementation, or a run that ended
  // without a result) — whatever base any stale PR on it targets (a wrong-base PR is not adoptable, but
  // the pushed branch still delivers onto the run's base, mirroring #967). Open the PR from it and adopt it — never re-run the implementation or escalate
  // work that is already on the remote. Needs the run's base (the PR's target).
  // With delivery I/O wired but NO known target base (a grandfathered in-flight plan, app/plan.ts), the
  // pushed branch cannot be checked — so absence is UNVERIFIED and must never consume the auto-retry
  // (#1142 review): escalate rather than redispatch work that may already be on the remote.
  if (deliver && !base) return escalate;
  if (deliver && base) {
    // Any branch whose delivery state is UNKNOWN (head/compare read failed, or it is ahead but the
    // create failed / its response was lost) must NOT fall through to the auto-retry: the work may
    // already be pushed or the PR already open, so a redispatch would duplicate it and burn the retry
    // budget (#1142 review). Escalate unverified instead; the next pass re-adopts/re-opens.
    for (const branch of branches) {
      let head: string | null;
      try {
        head = await deliver.branch(parsed.repo, branch, token);
      } catch {
        // Stop at the FIRST unknown: trying a lower-priority candidate could open/adopt a second PR
        // while the first delivery (e.g. a create whose response was lost) stays untracked (#1142).
        return escalate;
      }
      if (!head) continue; // confirmed: nothing pushed on this branch
      // Ownership (#1142 review): `feat/<task.id>` is only globally unique when the id is `issue-<N>`;
      // a plan-local id (`t1`) may name another plan's leftover branch. Auto-open ONLY the
      // deterministic branch of a globally-unique id, and only when its commits reference `#<N>`
      // (checked in openPrFromAheadBranch). Any other pushed branch escalates unverified.
      if (branch !== implementCellBranch(taskId)) return escalate;
      const issueNumber = globallyUniqueIssueNumber(taskId);
      // Issue #1198: a plan-local id is owned by THIS run only when the remote head is exactly the SHA
      // the supervisor reported pushing for this run (verified per-run ownership); anything else —
      // no reported head, or a head that moved/belongs to another plan — escalates unverified.
      if (issueNumber === null && !ownsPlanLocalBranch(head, input, branch, taskId)) return escalate;
      // Attribute the CHILD's own issue (issue #1143) — `issue-<N>` names an issue in the run's repo,
      // which for an epic slice is NOT the epic subject `parsed.prKey`. A plan-local slice has no issue
      // of its own, so it is attributed to the run's subject.
      const issueKey = issueNumber === null ? parsed.prKey : `${parsed.repo}#${issueNumber}`;
      const outcome = await openPrFromAheadBranch(
        parsed.repo,
        branch,
        base,
        deliver,
        token,
        recoveredPrTitle(issueKey, taskId),
        recoveredPrBody(issueKey, branch, parsed.prKey),
        issueNumber ?? undefined,
      );
      if (outcome.kind === "created") {
        // #1198 review: the ownership check above is a SNAPSHOT of a mutable branch name — another run
        // may have moved it before the create, so the PR could carry a head that is not this run's push.
        // Re-read the head AFTER creation and fail closed (unverified) unless it is still this run's SHA.
        if (issueNumber === null) {
          let after: string | null;
          try {
            after = await deliver.branch(parsed.repo, branch, token);
          } catch {
            return escalate;
          }
          if (!after || !ownsPlanLocalBranch(after, input, branch, taskId)) return escalate;
        }
        return {
          reconciled: true,
          status: "opened",
          pr: `${parsed.repo}#${outcome.number}`,
          retry: false,
          retryNudge: null,
          retried: alreadyRetried,
          deliveryVerified: true,
        };
      }
      if (outcome.kind === "unknown") return escalate;
    }
  }
  // The lookup SUCCEEDED and confirmed no adoptable PR — delivery is verified (absent), so the
  // escalation reason may say "none was found"; only now may a claimed completion auto-retry.
  const verifiedAbsent: CoreResult = { ...escalate, deliveryVerified: true };
  if (isKeylessOpened(input.status, input.pr)) {
    // Issue #1011: the agent CLAIMED `opened` but no PR exists on any candidate branch — carry the
    // lookup evidence (never pass `pr: null` downstream). Like a claimed completion it is retried once
    // first (issue #1007, main), then escalates.
    verifiedAbsent.evidence = `reported opened but no PR from ${branches.join(" or ")} into ${base ?? "any base"}`;
  }
  return maybeRetry(input, alreadyRetried, verifiedAbsent);
}

/** No adoptable PR was found on a SUCCESSFUL lookup. A claimed-completion-without-delivery (an
 *  affirmative-completion alias such as `completed`) is auto-retried ONCE with a nudge (issue #865)
 *  before it escalates; everything else — a true no-result, a reported non-completion status, or a slice
 *  that has already consumed its retry — escalates as today. */
function maybeRetry(
  input: ReconcileImplementInput,
  alreadyRetried: boolean,
  escalate: CoreResult,
): CoreResult {
  const status = str(input.status);
  if (!alreadyRetried && status !== undefined && (isClaimedCompletion(status) || isKeylessOpened(status, input.pr))) {
    return {
      // Spread the (successful-lookup) escalate base so `deliveryVerified: true` is preserved — this
      // arm is only reached after a lookup CONFIRMED no adoptable PR.
      ...escalate,
      reconciled: false,
      status: escalate.status,
      pr: escalate.pr,
      retry: true,
      retryNudge: retryNudgeFor(status),
      retried: true,
    };
  }
  return escalate;
}

/** The ONE canonical "open the missing PR from a pushed branch" step, shared by the feature-run
 *  blocked reconcile (#967) and the implement-cell reconcile (#1138). Deliver only when the branch
 *  observably carries commits base lacks (`aheadBy > 0` — GitHub's three-dot compare counts commits on
 *  head since the merge-base, so a `diverged` branch that merely needs a rebase still qualifies; the
 *  convergence loop owns green/mergeability). `identical`/`behind` is a confirmed `notAhead`; an unknown
 *  comparison (null/throw), no `createPr`, or a create failure is `unknown` — never record a delivery
 *  with no PR, and never treat unknown as confirmed absence. The PR is
 *  always a DRAFT: the agent never vouched for it as review-ready. Callers MUST run their open-PR
 *  adoption lookup first, so a re-run adopts the PR an earlier pass opened instead of duplicating it. */
export type AheadBranchOutcome =
  | { kind: "created"; number: number }
  /** CONFIRMED: the branch carries nothing over base (identical/behind). */
  | { kind: "notAhead" }
  /** Delivery state unknown: the compare failed/was unavailable, or the branch IS ahead but no PR
   *  could be created (no creator, a create failure, or a lost/invalid response). */
  | { kind: "unknown" };

export async function openPrFromAheadBranch(
  repo: string,
  branch: string,
  base: string,
  io: { compare: ComparisonLookup; createPr?: PrCreator },
  token: string,
  title: string,
  body: string,
  requireIssueRef?: number,
  draft = true,
): Promise<AheadBranchOutcome> {
  try {
    const cmp = await io.compare(repo, base, branch, token);
    if (!cmp) return { kind: "unknown" };
    if (cmp.aheadBy <= 0) return { kind: "notAhead" };
    // Ownership proof (issue #1138): when required, at least one ahead commit must reference `#<N>`;
    // unlisted messages or no reference is unverified — never open someone else's commits.
    if (requireIssueRef !== undefined && !commitsReferenceIssue(cmp.commitMessages, requireIssueRef, repo)) return { kind: "unknown" };
  } catch {
    return { kind: "unknown" };
  }
  if (!io.createPr) return { kind: "unknown" };
  try {
    const created = await io.createPr(repo, branch, base, title, body, draft, token);
    if (!created || !Number.isFinite(created.number) || created.number <= 0) return { kind: "unknown" };
    return { kind: "created", number: created.number };
  } catch {
    return { kind: "unknown" };
  }
}

/** The issue number when `taskId` is the globally-unique `issue-<N>` form (feature runs), else `null`
 *  — a plan-local id like `t1` does not identify its `feat/<id>` branch across plans (#1142 review). */
export function globallyUniqueIssueNumber(taskId: string): number | null {
  const m = /^issue-([1-9]\d*)$/.exec(taskId.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/** Per-run ownership proof (issue #1198): the remote branch head equals the head SHA the supervisor
 *  reported pushing for this run. Compared case-insensitively; a blank/absent reported head never owns. */
export function ownsByRunPush(remoteHead: string, pushedHead: unknown): boolean {
  const want = str(pushedHead)?.toLowerCase();
  return want !== undefined && remoteHead.trim().toLowerCase() === want;
}

/** Plan-local branch ownership (issue #1198): this run CREATED the branch (it was confirmed absent at
 *  slice start) AND the remote head is this run's own pushed head. The slice-start absence marker is
 *  probed ONLY for the deterministic `sliceBranchCreate(taskId)` branch, so it proves nothing about any
 *  other branch name — a different (e.g. reported custom) branch never owns (#1198 review). Fails closed. */
export function ownsPlanLocalBranch(
  remoteHead: string,
  input: Pick<ReconcileImplementInput, "pushedHead" | "branchAbsentAtStart">,
  branch: string,
  taskId: string,
): boolean {
  const probed = sliceBranchCreate(taskId);
  return probed !== null && branch === probed && input.branchAbsentAtStart === true && ownsByRunPush(remoteHead, input.pushedHead);
}

/** Whether any commit message references issue `#<n>` OF `repo` (word-bounded, so `#11` never matches
 *  `#1`). Ownership evidence is keyed by owner/repo + issue (issue #1143): a bare `#<n>` resolves to the
 *  repo the commits live in (`repo`), and a qualified `owner/repo#<n>` counts only when it names `repo`
 *  (case-insensitive, as GitHub is) — a same-numbered issue in ANOTHER repo is never evidence. */
export function commitsReferenceIssue(messages: readonly string[] | undefined, n: number, repo: string): boolean {
  if (!messages) return false;
  const want = repo.trim().toLowerCase();
  const re = new RegExp(`(?<![\\w/.#-])(?:([\\w.-]+/[\\w.-]+))?#${n}(?!\\d)`, "g");
  // Blank out every URL span first: a `#<n>` inside a URL (fragment or query, e.g. `?q=#12`) is not
  // an issue reference, so a URL-only message is never ownership evidence (#1144 review).
  const url = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]*/gi;
  return messages.some((m) => [...m.replace(url, " ").matchAll(re)].some((hit) => hit[1] === undefined || hit[1].toLowerCase() === want));
}
