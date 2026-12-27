// Unified "Tasks" inbox read-model (issue #236) — the schema-driven pages' single source for the
// Tasks page, listing EVERY open native user-task escalation awaiting a human decision so an operator
// can resolve one in the nwf UI (Urban's `taskInbox` at /tasks is a read-only stub).
//
// The four migrated escalations (ADR 0046) are native `userTask`s with linked `.form`s. Their
// completable keys were only ever denormalised for the FEATURE kinds (migrations 031/032, onto
// `feature_runs`); the epic/PR kinds (`plan-review-decision`, `trial-merge-decision`, the PR
// `wait-answer`) had no app-side pointer, so the pages could not drive a completion. This module owns
// the `user_tasks` read-model row shape and the PURE derivation the `pollUserTasks` reconcile
// (app/service.ts) projects: `buildUserTaskRow` (one open task → a desired row) and
// `reconcileUserTasks` (the desired set vs the persisted set → the minimal upserts + deletes). The
// engine iteration + writes live in the poller; the decisions live here so they are unit-testable
// without a host.
//
// Completion is NOT owned here — the page posts the typed form variables to the ONE canonical human
// completer (`completeEscalationAsHuman`, app/agentCompletion.ts) via the `complete-user-task` door,
// the exact resume path the task inbox uses. This module only makes the open
// tasks visible; a completed task's row is removed on the next pass when the engine no longer reports
// it open.
import type { DataLayer } from "@nanobpm/urban";
import { CONFORMANCE_ESCALATION_ELEMENT } from "./conformance.ts";
import { ISSUE_OPEN_AFTER_DELIVERY_ELEMENT, isSettleEscalationJobKey } from "./deliveredIssue.ts";
import { DELIVERY_HUMAN_ELEMENT, isDeliveryHumanElement } from "./deliveryHuman.ts";
import { FEATURE_BLOCKED_ELEMENT, FEATURE_ESCALATION_ELEMENT, type FeatureEscalationRow } from "./feature.ts";
import { FOLLOWUP_REVIEW_ELEMENT } from "./followUps.ts";
import { FRICTION_SUMMARY_ELEMENT } from "./friction.ts";
import { ISSUE_LABELLING_REVIEW_ELEMENT } from "./issueLabelling.ts";
import type { PlanReview } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { RELEASE_APPROVAL_ELEMENT } from "./releaseGateIds.ts";
import type { UserTaskSubjectType } from "./subjectTypes.ts";
import { TRIAGE_REVIEW_ELEMENT } from "./triage.ts";
import type { TrialMergeAuditRow } from "./trialMerge.ts";

const now = () => new Date().toISOString();

/** The plan-review cap escalation user task (plan-fanout.bpmn) — a human directive (proceed/revise)
 *  when the adversarial review loop exhausts its budget without approval. */
export const PLAN_REVIEW_ELEMENT = "plan-review-decision";

/** The empty-plan operator escalation user task (plan-fanout.bpmn) — a human directive (accept/revise)
 *  when the planner emits an EMPTY plan (`{tasks:[]}`). Instead of auto-terminating the run from an
 *  intermediate signal (which rendered "Done" over a still-live instance, #624) or feeding the empty
 *  plan into the adversarial plan-review loop (a plan↔plan-review livelock, #623), the run parks here
 *  for operator attention: Accept a legitimate no-op epic (→ terminal done) or Revise (→ re-plan). */
export const EMPTY_PLAN_ELEMENT = "empty-plan-escalation";

/** The trial-merge escalation user task (plan-fanout.bpmn) — a human decision (proceed/rebase/abandon)
 *  when a wave's trial merge comes back red. */
export const TRIAL_MERGE_ELEMENT = "trial-merge-decision";

/** The PR review-loop escalation user task (convergence-loop.bpmn) — a human answer that resumes the
 *  review loop and is handed to the next round. */
export const PR_WAIT_ANSWER_ELEMENT = "wait-answer";

/** The PR merge-loop escalation user task (merge-loop.bpmn) — a human answer that resumes the merge
 *  loop (re-arms the merge poller) when the PR can't be landed (not mergeable / merge blocked). The
 *  same native user-task path as the review loop's `wait-answer` (#256), answered through the one
 *  canonical `completeUserTask` door and surfaced in this same Tasks inbox. */
export const PR_WAIT_MERGE_ANSWER_ELEMENT = "wait-merge-answer";

/** The optional human merge-approval user task (convergence-loop.bpmn, issue #826) — a converged PR
 *  parks here before `pr.finalize` hands it to the merge-loop. Approve merges; request changes loops
 *  the guidance (`answer`) back to the review agent on the same PR. HUMAN-only: never agent-answerable,
 *  so the fleet can never auto-approve a merge. */
export const PR_MERGE_APPROVAL_ELEMENT = "merge-approval";

/** The PR review-loop answer-recording service task (convergence-loop.bpmn) — the `pr.answer-escalation`
 *  job the token moves to IMMEDIATELY when `wait-answer` completes. Its ACTIVE element instance is the
 *  positive-evidence marker that an operator's answer is in-flight (recorded but the loop hasn't looped
 *  yet), so the escalation self-heal must NOT steal the row while it runs (issue #829). */
export const PR_RECORD_ANSWER_ELEMENT = "record-answer";

/** The PR merge-loop answer-recording service task (merge-loop.bpmn) — the merge-path twin of
 *  `PR_RECORD_ANSWER_ELEMENT`, reached when `wait-merge-answer` completes (issue #829). */
export const PR_RECORD_MERGE_ANSWER_ELEMENT = "record-merge-answer";

/** Every `pr.persist-escalation` PRODUCER element across the two PR loops — the service tasks that write
 *  `status="escalated"` (and INSERT the `open` escalation row) IMMEDIATELY BEFORE the engine creates the
 *  `wait-answer` / `wait-merge-answer` user task. An ACTIVE instance of any of these is positive evidence
 *  an escalation is being RAISED right now: the row is already `escalated` but no user task exists yet, so
 *  neither the open-task probe nor the answer-recorder probe covers it. If such a producer stays ACTIVE
 *  past the raise-time grace window (e.g. an app restart / lease delay between the DB commit and the job
 *  completing), the escalated-PR self-heal would otherwise see no parked task and wrongly retire the live
 *  escalation. So the heal must treat an ACTIVE producer as in-flight too (issue #829). This is the single
 *  source of truth for that set; `app/persistEscalationElements.test.ts` fails if it drifts from the
 *  `pr.persist-escalation` tasks actually modelled in the BPMN. */
export const PR_ESCALATION_PRODUCER_ELEMENTS: readonly string[] = [
  // convergence-loop.bpmn
  "persist-escalation",
  "persist-escalation-noprogress",
  "persist-escalation-maxrounds",
  "persist-escalation-blockedcomments",
  "persist-escalation-scope",
  "persist-review-stalled",
  "persist-escalation-capturehead",
  "persist-escalation-conflict",
  // merge-loop.bpmn
  "merge-esc-conflict",
  "merge-esc-attempt",
  "merge-esc-landed",
  "merge-esc-deps",
  "merge-esc-threads",
];

/** The ACP permission-prompt escalation (issue #559, ADR 0056) — the Tasks-inbox kind a bridged
 *  `session/request_permission` surfaces under when an escalate-policy agent asks a human to Allow/Deny
 *  a proposed action. Unlike the other escalation elements this is NOT a BPMN user-task element; it is
 *  the advisory app-tier permission bridge's row kind, raised from a derived permission REQUEST and
 *  answered through the same canonical `completeEscalationAsHuman` door as every other escalation, with
 *  the operator's answer flowed back down the relay as a permission RESOLUTION. The bridge is OPT-IN per
 *  hire — a `yolo`-policy request never reaches this path (see `app/agentic/permission-bridge.ts`). */
export const ACP_PERMISSION_ELEMENT = "acp-permission";

/** The shared human-escalation cell's escalation user task (`human-escalation.bpmn`, ADR 0006 S4,
 *  issue #603/#633). The fine-grained `implement-cell` delegates its escalation to the reusable
 *  `human-escalation` cell via `callActivity`, so once a wave/slice runs as a child instance the
 *  agent-stuck escalation parks on THIS element id (`escalation`) inside that child — NOT on the
 *  parent's inline `feature-escalation`. It renders the SAME `feature-escalation` form and is the same
 *  agent-answerable task escalation, so the inbox surfaces it under the one "Feature escalation" kind
 *  and the poller correlates it back to the parent run via the engine's native parent/root instance
 *  keys (Magikcraft/nano-bpm#977, the #464 option-B decision). Without this the child-instance
 *  escalation is filtered out by the unknown-kind guard and silently vanishes from the Tasks inbox. */
export const HUMAN_ESCALATION_ELEMENT = "escalation";

/** The readiness/preflight escalation user task parked when a LEADING readiness/capability PREFLIGHT
 *  times out before its `ReadinessProbe` went green — a human decision (acknowledge/proceed vs abandon).
 *  This is the `pf_*` embedded-subprocess variant that appears both in `feature.bpmn` (the feature-run
 *  readiness preflight) and `plan-fanout.bpmn` (the producer-capability preflight). It parks on the
 *  run's OWN engine instance (an embedded subprocess, not a callActivity child), renders the deployed
 *  `readiness-escalation` `.form`, and is HUMAN-only: an agent must NOT auto-answer a readiness gate
 *  (that would silently defeat the very "is upstream actually ready?" decision the gate exists to make),
 *  so it lives in `HUMAN_COMPLETABLE_ELEMENTS`, never in `ESCALATION_TASK_ELEMENTS`. Without this the
 *  task's kind is `undefined`, the poller's leak guard drops it, and the run wedges invisibly + unanswerably
 *  (issue #674). */
export const READINESS_ESCALATION_PF_ELEMENT = "readiness-escalation-pf";

/** The readiness/wait-gate escalation user task (`readiness-gate.bpmn`, `wait-gate.bpmn`) — the same
 *  human readiness decision on the standalone inter-epic wait-gate cell rather than the inline preflight.
 *  Same `readiness-escalation` `.form`, same HUMAN-only policy as `READINESS_ESCALATION_PF_ELEMENT`
 *  (issue #674). */
export const READINESS_ESCALATION_ELEMENT = "readiness-escalation";

/** The repo-lock drain escalation user task (issue #1318): a feature or plan-fanout run waited for its
 *  per-repo lock longer than `lockDrainTimeout`, so the interrupting timer boundary on the `lock-wait`
 *  subprocess fired. A human decides: keep waiting (re-arms the drain timeout, keeping the queue
 *  position) or abandon (releases the queue entry and ends the run). HUMAN-only — abandoning a run is
 *  irreversible, so an agent must never answer it. */
export const LOCK_DRAIN_ESCALATION_ELEMENT = "lock-drain-escalation";

/** Pure: the question line for a {@link LOCK_DRAIN_ESCALATION_ELEMENT} task. */
export function lockDrainEscalationQuestion(repo?: string | null, step?: string | null): string {
  const r = typeof repo === "string" && repo.trim() ? repo.trim() : "its repository";
  // Issue #1362 review: a delivery-graph step's Abandon skips only THAT step, so name it (parallel steps
  // waiting on one repo otherwise raise identical questions).
  const s = typeof step === "string" && step.trim() ? step.trim() : "";
  if (s) return `Delivery-graph step ${s} timed out waiting for the repo lock on ${r}: another run still holds it or is ahead in the queue. Keep waiting, or abandon to skip this step (the rest of the graph continues).`;
  return `This run timed out waiting for the repo lock on ${r}: another run still holds it or is ahead in the queue. Keep waiting, or abandon the run.`;
}

/** The issue-claim lock-warning escalation (issue #1349): a feature run's issue is assigned only to
 *  other GitHub logins — another nwf instance or a person claimed it — so no agent work starts. A human
 *  decides: take over (add us and continue), wait (re-check until unassigned, bounded by a timer that
 *  asks again), or cancel (end the run). HUMAN-only — taking over another's work is a human call. */
export const ISSUE_CLAIM_ESCALATION_ELEMENT = "issue-claim-escalation";

/** Pure: the question line for an {@link ISSUE_CLAIM_ESCALATION_ELEMENT} task, naming the issue, its
 *  current holder(s) and the run. */
export function issueClaimEscalationQuestion(issue?: string | null, holders?: string | null, run?: string | null, blocker?: string | null): string {
  const i = typeof issue === "string" && issue.trim() ? issue.trim() : "This run's issue";
  const h = typeof holders === "string" && holders.trim() ? holders.trim() : "other GitHub logins";
  const r = typeof run === "string" && run.trim() ? ` (run ${run.trim()})` : "";
  // A PR held by one of its closing issues (issue #1667): name that issue as the claim, not the PR.
  const b = typeof blocker === "string" && blocker.trim() ? blocker.trim() : "";
  if (b) return `${i} closes ${b}, which is assigned to ${h}, so another instance or person has claimed it${r}. Take over, wait for it to be unassigned, or cancel the run.`;
  return `${i} is assigned to ${h}, so another instance or person has claimed it${r}. Take over, wait for it to be unassigned, or cancel the run.`;
}

/** One row per currently-open native user-task escalation, denormalised for the Tasks page. Keyed on
 *  the completable `user_task_key` (a task is open at most once). Present iff the engine reports the
 *  task open; `pollUserTasks` deletes it once the task is gone. */
export interface UserTaskRow {
  user_task_key: string;
  element_id: string;
  kind_label: string;
  subject_type: string;
  subject_key: string;
  /** The subject's human-readable title (`feature_runs`/`plans`/`pull_requests`.`title`), derived by
   *  `pollUserTasks` from the subject row keyed on `subject_key` and coalesced to `subject_key` at
   *  build time so the title-led grids never render a blank primary line (issue #308). */
  subject_title: string;
  subject_url: string | null;
  question: string | null;
  process_key: string | null;
  /** The engine `formKey` of the parked user task's engine-declared form, denormalised so the single
   *  collapsed Tasks grid can resolve and render the deployed `.form` per row (nano-ide#457). Derived in
   *  the poller from the `/v2/user-tasks/search` result, falling back to the fixed-form kinds' static
   *  `.form` linkage; NULL when neither resolves (the grid degrades to bare completion). */
  form_key: string | null;
  created_at: string;
  updated_at: string;
}

export const userTasks = (data: DataLayer) => data.table<UserTaskRow>("user_tasks", "user_task_key");

/** The read-tool projection of ONE open escalation user task (issue #666, epic #664 — retire the
 *  `/tasks/api/tasks` inbox curl). Sourced from the SAME `user_tasks` read model the Tasks inbox and
 *  Convergence page consume — NOT a second source of truth. It carries the completable `userTaskKey`
 *  an agent answers via `completeUserTask` / `agentCompleteEscalation`, the escalation `kind` (the
 *  BPMN `elementId`), the denormalised decision text (`question` — the question / findings / task the
 *  loop or agent raised, uniform across all four kinds), and the deployed-form context so a tool-aware
 *  agent can discover and answer an escalation without curling the un-projected task inbox. */
export interface EscalationView {
  userTaskKey: string;
  kind: string;
  kindLabel: string;
  /** The PR key when this escalation belongs to a PR (review/merge loop): the subject key, but ONLY
   *  when it is actually PR-key-shaped (`owner/repo#N`). Null for feature / plan / delivery / agent
   *  subjects — and also null for a PR-subject task whose subject key fell back to a non-PR value
   *  (`processKey`/`userTaskKey`) for an orphaned/untracked instance (see `buildUserTaskRow`), so
   *  `prKey` never emits a non-PR key. Use `subjectKey` for raw correlation in that case. */
  prKey: string | null;
  subjectType: string;
  subjectKey: string;
  subjectTitle: string;
  subjectUrl: string | null;
  question: string | null;
  formKey: string | null;
  processKey: string | null;
  /** The denormalised decision/form context the Tasks inbox renders for this task (the same
   *  `question` + subject the deployed `.form` is seeded with). The typed answer fields an agent
   *  submits depend on `kind` (e.g. a PR `{ answer }`, a plan-review `{ directive, notes }`). */
  formVariables: Record<string, unknown>;
}

/** Pure: project one open `user_tasks` row into its `listEscalations` read-tool entry. Reuses the
 *  read model verbatim (no new query / source of truth). `prKey` is the subject key only when the
 *  subject is a PR AND the subject key is genuinely PR-key-shaped (`owner/repo#N`, validated by the
 *  canonical `parsePr`) — an orphaned PR-loop instance whose subject key fell back to a numeric
 *  `processKey`/`userTaskKey` (see `buildUserTaskRow`) yields `prKey: null`, not a non-PR key that
 *  would contradict the OpenAPI contract. `subjectKey` still carries the raw value for correlation. */
export function toEscalationView(row: UserTaskRow): EscalationView {
  return {
    userTaskKey: row.user_task_key,
    kind: row.element_id,
    kindLabel: row.kind_label,
    prKey: row.subject_type === "pr" && parsePr(row.subject_key) ? row.subject_key : null,
    subjectType: row.subject_type,
    subjectKey: row.subject_key,
    subjectTitle: row.subject_title,
    subjectUrl: row.subject_url,
    question: row.question,
    formKey: row.form_key,
    processKey: row.process_key,
    formVariables: {
      question: row.question,
      subjectTitle: row.subject_title,
      subjectUrl: row.subject_url,
      formKey: row.form_key,
    },
  };
}

/** The structured open-escalation pointer surfaced on each active PR by `/status` (issue #666): the
 *  completable `userTaskKey`, the escalation `kind` (BPMN `elementId`), and a one-line `summary` (the
 *  raised question / findings). Derived from the SAME `user_tasks` read model as `listEscalations`
 *  (no denormalised PR-row pointer, no second source of truth); the field is null when the PR is not
 *  parked on an open escalation. */
export interface OpenEscalation {
  userTaskKey: string;
  kind: string;
  summary: string | null;
}

/** Pure: the structured `/status` open-escalation pointer for one open PR user-task row. */
export function toOpenEscalation(row: UserTaskRow): OpenEscalation {
  return { userTaskKey: row.user_task_key, kind: row.element_id, summary: row.question };
}

/** Human-readable label per escalation element. The set of keys is the closed set of user-task
 *  elements the Tasks inbox surfaces — an element absent from here is not an escalation and is
 *  ignored by `buildUserTaskRow`, so an arbitrary internal user task can never leak into the inbox. */
export const USER_TASK_KIND_LABELS: Readonly<Record<string, string>> = {
  [FEATURE_ESCALATION_ELEMENT]: "Feature escalation",
  [HUMAN_ESCALATION_ELEMENT]: "Feature escalation",
  [FEATURE_BLOCKED_ELEMENT]: "Blocked feature run",
  // Issue #1511: a merged run whose issue is still open and not judged fully delivered.
  [ISSUE_OPEN_AFTER_DELIVERY_ELEMENT]: "Issue open after delivery",
  [PLAN_REVIEW_ELEMENT]: "Plan review",
  [EMPTY_PLAN_ELEMENT]: "Empty plan",
  [TRIAL_MERGE_ELEMENT]: "Trial merge",
  [PR_WAIT_ANSWER_ELEMENT]: "PR review",
  [PR_WAIT_MERGE_ANSWER_ELEMENT]: "PR merge",
  [PR_MERGE_APPROVAL_ELEMENT]: "PR merge approval",
  [CONFORMANCE_ESCALATION_ELEMENT]: "Conformance review",
  [READINESS_ESCALATION_PF_ELEMENT]: "Upstream readiness stalled",
  [READINESS_ESCALATION_ELEMENT]: "Readiness escalation",
  [LOCK_DRAIN_ESCALATION_ELEMENT]: "Repo lock wait timed out",
  [ISSUE_CLAIM_ESCALATION_ELEMENT]: "Issue claimed elsewhere",
  [DELIVERY_HUMAN_ELEMENT]: "Delivery: human step",
  [ACP_PERMISSION_ELEMENT]: "Agent permission",
  // Informational operator summary of a friction sweep (issue #1073) — acknowledge-only, auto-closed
  // after 24h by its timer boundary (resources/processes/friction-sweep.bpmn).
  [FRICTION_SUMMARY_ELEMENT]: "Friction summary",
  // Human review of an issue-triage before-video (issue #1157): approve posts it, reject re-records.
  [TRIAGE_REVIEW_ELEMENT]: "Triage video review",
  [ISSUE_LABELLING_REVIEW_ELEMENT]: "Issue label review",
  // One review per merged PR that deferred follow-up issues (issue #1259): Dispatch / Hold / Close each.
  [FOLLOWUP_REVIEW_ELEMENT]: "Follow-up review",
  // Human release approval over open deferred-from-review follow-ups (issue #1359).
  [RELEASE_APPROVAL_ELEMENT]: "Release approval",
};

/** The Tasks-inbox label for an open user-task `elementId`, or `undefined` when the element is not a
 *  surfaced kind (so an arbitrary internal user task is never listed). Exact table lookup PLUS the
 *  delivery-human convention: the S4 compiler inlines each `human` node (and each service node's
 *  bounded-timeout escalation twin) with a per-node id `delivery-human-task__<el>[__esc]`, which a bare
 *  table lookup would miss — matched through the single-source-of-truth `isDeliveryHumanElement`
 *  predicate so every inlined human/escalation task surfaces under the one delivery-human label. */
export function userTaskKindLabel(elementId: string): string | undefined {
  return USER_TASK_KIND_LABELS[elementId] ?? (isDeliveryHumanElement(elementId) ? USER_TASK_KIND_LABELS[DELIVERY_HUMAN_ELEMENT] : undefined);
}

/** The denormalised context the poller has resolved for an open escalation user task. */
export interface UserTaskContext {
  userTaskKey: string;
  elementId: string;
  subjectType: UserTaskSubjectType;
  subjectKey: string;
  /** The subject's human-readable title from its own row (`feature_runs`/`plans`/`pull_requests`.
   *  `title`). Optional/blank tolerated — `buildUserTaskRow` coalesces it to `subjectKey` so the
   *  projected `subject_title` is never blank. */
  subjectTitle?: string | null;
  subjectUrl?: string | null;
  question?: string | null;
  processKey?: string | null;
  /** The engine-resolved `formKey` of the task's engine-declared form, as the poller read it from the
   *  `/v2/user-tasks/search` result (or the fixed-form fallback). Optional/blank tolerated —
   *  `buildUserTaskRow` normalises a blank to NULL. */
  formKey?: string | null;
}

/** Pure: turn one resolved open escalation task into its desired read-model row, or `null` when the
 *  element is not one of the surfaced escalation kinds (so a non-escalation user task is never listed)
 *  or the completable key is blank. `created_at`/`updated_at` default to now for a fresh row; the
 *  reconcile preserves the original `created_at` on an update.
 *
 *  Engine-first sweep (#358): a KNOWN-kind escalation is NOT dropped when no tracked subject row
 *  resolved a subject key for it (an orphaned/untracked instance — the reported 19153 case). The
 *  subject key falls back to a stable, non-blank value — the instance (`processKey`) if known, else the
 *  completable `userTaskKey` — so the row still renders and stays answerable. The blank-`userTaskKey`
 *  and unknown-kind guards below remain (the `USER_TASK_KIND_LABELS` gate keeps arbitrary internal user
 *  tasks out of the inbox). */
export function buildUserTaskRow(ctx: UserTaskContext, at: string = now()): UserTaskRow | null {
  const userTaskKey = ctx.userTaskKey.trim();
  const kindLabel = userTaskKindLabel(ctx.elementId);
  if (!userTaskKey || !kindLabel) return null;
  const subjectKey = ctx.subjectKey.trim() || (ctx.processKey ?? "").trim() || userTaskKey;
  const question = typeof ctx.question === "string" && ctx.question.trim() ? ctx.question.trim() : null;
  const subjectTitle = typeof ctx.subjectTitle === "string" && ctx.subjectTitle.trim() ? ctx.subjectTitle.trim() : subjectKey;
  const formKey = typeof ctx.formKey === "string" && ctx.formKey.trim() ? ctx.formKey.trim() : null;
  return {
    user_task_key: userTaskKey,
    element_id: ctx.elementId,
    kind_label: kindLabel,
    subject_type: ctx.subjectType,
    subject_key: subjectKey,
    subject_title: subjectTitle,
    subject_url: ctx.subjectUrl ?? null,
    question,
    process_key: ctx.processKey ?? null,
    form_key: formKey,
    created_at: at,
    updated_at: at,
  };
}

/** The minimal write plan a reconcile pass applies: rows to insert, rows to update in place (the
 *  task is still open but its denormalised context changed), and keys to delete (the task is gone). */
export interface UserTaskReconcile {
  inserts: UserTaskRow[];
  updates: UserTaskRow[];
  deletes: string[];
}

/** True when the persisted row already matches the freshly-derived one on every display field, so the
 *  reconcile can skip a no-op write (an update touches `updated_at`, which would otherwise churn the
 *  row on every pass). `created_at`/`updated_at` are intentionally excluded. */
function sameRow(a: UserTaskRow, b: UserTaskRow): boolean {
  return (
    a.element_id === b.element_id &&
    a.kind_label === b.kind_label &&
    a.subject_type === b.subject_type &&
    a.subject_key === b.subject_key &&
    a.subject_title === b.subject_title &&
    a.subject_url === b.subject_url &&
    a.question === b.question &&
    a.process_key === b.process_key &&
    a.form_key === b.form_key
  );
}

/** Pure source of truth for the `pollUserTasks` reconcile: diff the DESIRED open-task rows (derived
 *  from the engine this pass) against the PERSISTED rows, returning the minimal insert/update/delete
 *  plan. A desired row not yet persisted is an insert; a persisted row whose task is still desired but
 *  whose context drifted is an update (preserving its original `created_at`); a persisted row no longer
 *  desired is a delete (its task was completed — here, via the inbox, or out-of-band). Idempotent: a
 *  steady state with no drift yields empty lists, so the poller performs zero writes. */
export function reconcileUserTasks(persisted: UserTaskRow[], desired: UserTaskRow[]): UserTaskReconcile {
  const persistedByKey = new Map(persisted.map((r) => [r.user_task_key, r]));
  const desiredByKey = new Map(desired.map((r) => [r.user_task_key, r]));
  const inserts: UserTaskRow[] = [];
  const updates: UserTaskRow[] = [];
  const deletes: string[] = [];

  for (const row of desired) {
    const existing = persistedByKey.get(row.user_task_key);
    if (!existing) {
      inserts.push(row);
    } else if (!sameRow(existing, row)) {
      updates.push({ ...row, created_at: existing.created_at });
    }
  }
  for (const row of persisted) {
    if (!desiredByKey.has(row.user_task_key)) deletes.push(row.user_task_key);
  }
  return { inserts, updates, deletes };
}

// ── Audit-table accessors + derivations used by the poller to enrich the question text ────────────
// These read the question/findings each escalation kind already records in a SURVIVING audit table,
// keyed by the subject, so the Tasks grid can show WHAT is being decided. They are display-only.
//
// NB: the bespoke `plan_escalations` / `plan_review_escalations` mirror tables were retired in
// migration 027 (the CONTRACT phase of the native-userTask migration), so the enrichment is derived
// from the canonical append-only audit logs that DID survive — `plan_reviews` (the adversarial
// plan-review log) and `plan_trial_merges` (the D3 trial-merge gate log) — not from a dropped mirror.
// The PR-loop `escalations` audit table was deliberately KEPT by 027, so `prEscalations` still reads it.

/** Pure: the findings that drove the still-open `plan-review-decision` escalation — the latest
 *  adversarial plan-review round's critique. `plan_reviews` is append-only per (epoch, round); the
 *  parked escalation is the tail of the current epoch, so the latest round by (epoch, round) carries
 *  the rejecting findings the human is being asked to overrule. `null` when there is no round yet. */
export function latestPlanReviewFindings(reviews: readonly PlanReview[]): string | null {
  let latest: PlanReview | undefined;
  for (const r of reviews) {
    if (!latest || r.epoch > latest.epoch || (r.epoch === latest.epoch && r.round > latest.round)) latest = r;
  }
  return latest?.findings ?? null;
}

/** Pure: the summary that drove the still-open `trial-merge-decision` escalation — the newest
 *  UNRESOLVED red trial-merge attempt. `plan_trial_merges` is append-only and supersede-on-insert
 *  marks superseded rows `resolved = 1`, so the newest unresolved `suite-failed`/`merge-conflict` row
 *  (highest `id`) is the wave awaiting the human decision. `null` when none is open. */
export function latestTrialMergeQuestion(audits: readonly TrialMergeAuditRow[]): string | null {
  let latest: TrialMergeAuditRow | undefined;
  for (const a of audits) {
    if (a.resolved === 1) continue;
    if (a.result !== "suite-failed" && a.result !== "merge-conflict") continue;
    if (!latest || a.id > latest.id) latest = a;
  }
  return latest?.summary ?? null;
}

/** Pure: the "what is the run waiting on" question line for a readiness/preflight escalation
 *  (`readiness-escalation-pf` / `readiness-escalation`, issue #674) — the unresolved probe/capability
 *  the leading readiness gate stalled on. The wait-gate projection already renders that clause on the
 *  subject row: a plan gated behind a producer capability carries it on `plans.wait_gate_label`
 *  ("waiting on <clause> · re-checks …", app/waitGate.ts), and a feature preflight carries its rollup
 *  on `feature_runs.delivery_label`. Prefer whichever the subject supplies; fall back to a static
 *  readiness-stalled line so the Tasks grid never renders a blank question for a parked gate.
 *  Always returns a non-empty string — the static fallback guarantees a question is never blank. */
/** The minimum quiet re-check window an ACKNOWLEDGED feature readiness gate waits before it re-escalates
 *  (issue #1350). A probe whose own timeout is longer keeps that longer bound (issue #1393), so an
 *  acknowledgement never makes a run re-escalate sooner than it would have unacknowledged — mirrors the `be_pf_reescalate` FEEL in `resources/processes/feature.bpmn`. */
export const READINESS_ACK_RECHECK_CAP = "P1D";

export function readinessEscalationQuestion(label?: string | null, gate: "feature-preflight" | "readiness-gate" = "feature-preflight"): string {
  const t = typeof label === "string" ? label.trim().replace(/[.\s]+$/, "") : "";
  // Issue #1350: never claim the upstream is published — the gate only escalates because the probe
  // has NOT gone green. Name the blocker when the subject supplies it, but never assert its current
  // state (the label is configuration, not an observation), and spell out what each answer does.
  // A plan-level readiness-gate label is the projected gate STATUS (`plans.wait_gate_label`, e.g.
  // "escalated · still waiting on …"): quote it intact as the gate status, never re-prefixed.
  if (gate === "readiness-gate") {
    const gateWhat = t
      ? `The readiness gate timed out before it could confirm readiness (gate status: ${t}); the blocker's current state is not verified here.`
      : "The readiness gate timed out without confirming that the upstream is ready.";
    return `${gateWhat} ${READINESS_GATE_ESCALATION_CHOICES}`;
  }
  const what = t
    ? `The readiness preflight timed out before it could confirm readiness (${/^(waiting on|configured prerequisites:) /i.test(t) ? t : `waiting: ${t}`}); the blocker's current state is not verified here.`
    : "The readiness check timed out without confirming that the upstream is ready.";
  return `${what} ${READINESS_ESCALATION_CHOICES}`;
}

/** The answer semantics for a plan-level `readiness-escalation` task. That element id is shared by the
 *  standalone wait-gate (acknowledge releases the gate) and the capability readiness-gate (acknowledge
 *  closes the task while the plan keeps waiting for a matching release), and the inbox cannot tell them
 *  apart, so the wording promises neither a bypass nor a re-check. */
export const READINESS_GATE_ESCALATION_CHOICES =
  "Acknowledge = record the decision: a standalone wait-gate proceeds without the upstream, while a capability readiness-gate keeps waiting for a matching release. Abandon = fail the gate.";

/** The answer semantics appended to every feature-preflight readiness escalation question (issue #1350).
 *  Runs started on a pre-#1350 `feature` definition stay pinned to it and still re-escalate every
 *  `probeTimeout`, so the quiet window is stated as applying to current runs only. */
export const READINESS_ESCALATION_CHOICES =
  `Acknowledge = keep waiting on THIS prerequisite only: its check keeps running and re-escalates only if it is still not ready after ${READINESS_ACK_RECHECK_CAP} or its own configured timeout, whichever is longer, or at once if its upstream issue/PR closes without a matching release, while its last-attempt verification keeps running on its own configured timeout (this applies to runs on the current feature definition; runs started on an older definition keep that definition's timing, e.g. re-escalating every probeTimeout or after one day). Other prerequisites keep their own checks and may still escalate, and the run proceeds only once ALL prerequisites are ready. On runs started on the current feature definition, while this task is open the prerequisite is re-checked every 10 minutes: if it goes green, this task closes by itself and the run continues to wait for any other prerequisites (runs on an older definition never re-check, so answer them). Abandon = end the run.`;

export interface PrEscalationRow {
  id: number;
  pr_key: string;
  round_no: number;
  kind: string;
  question: string;
  answer: string | null;
  status: string;
  asked_at: string;
  answered_at: string | null;
}

export const prEscalations = (data: DataLayer) =>
  data.table<PrEscalationRow>("escalations", "id");

/** Pure: the question for the still-open PR review-loop escalation. `escalations` is append-only and
 *  `id` is an AUTOINCREMENT PK, so when a PR has multiple `open` rows the newest (highest `id`) is the
 *  live one the human is being asked; a positional `[0]` from an unordered `find` could surface a stale
 *  row. `null` when there is no open escalation. */
export function latestOpenEscalationQuestion(rows: readonly PrEscalationRow[]): string | null {
  let latest: PrEscalationRow | undefined;
  for (const r of rows) {
    if (r.status !== "open") continue;
    if (!latest || r.id > latest.id) latest = r;
  }
  return latest?.question ?? null;
}

/** Pure: the question for the still-open `feature-escalation`, sourced from the append-only
 *  `feature_escalations` audit log (migration 048) — the feature analogue of `latestOpenEscalationQuestion`.
 *  `record-feature-escalation` appends one row per escalation entry, so the newest row (highest `id`) is
 *  the live question the operator is being asked; a run that escalated, was answered, then re-escalated
 *  with a fresh question is covered because the later entry has the higher `id`. `null` when the feature
 *  has no recorded escalation (the poller then falls back to the legacy `feature_runs` column). */
export function latestFeatureEscalationQuestion(rows: readonly FeatureEscalationRow[]): string | null {
  let latest: FeatureEscalationRow | undefined;
  for (const r of rows) {
    // A settle instance's question belongs only to its own task (issue #1748).
    if (isSettleEscalationJobKey(r.job_key)) continue;
    if (!latest || r.id > latest.id) latest = r;
  }
  return latest?.question ?? null;
}
