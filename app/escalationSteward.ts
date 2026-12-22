// Opt-in escalation steward (issue #889) — the domain core for the timer-driven loop that reviews
// OPEN escalations on OPTED-IN work and submits an agent's recommended choice for each, keeping the
// fleet moving while every automatic decision stays reviewable by a human after the fact.
//
// This module owns the PURE/host-side pieces so they are unit-testable without the engine:
//
//   • Eligibility — which open escalation user tasks the steward may touch: the task's owning work
//     must have OPTED IN (`auto_resolve_escalations` on its subject row), the escalation must be past
//     a short minimum age (so a human already answering wins), it must not be claimed by an in-flight
//     steward run (a claim/lease so overlapping ticks never double-answer), and it must be a kind the
//     steward is permitted to answer (never a human-only or irreversible-by-construction kind).
//   • The claim/lease fence — a durable compare-and-swap on `escalation_auto_resolutions` so two
//     overlapping steward ticks (or a steward tick racing a human) can never both act on one task.
//   • The record — one `escalation_auto_resolutions` row per escalation the steward resolved or
//     abstained from, so the Auto-resolutions view can render it and an operator can dismiss or
//     intervene.
//   • The loop guard + destructive-option abstention — pure functions the steward's collect step and
//     the agent's record step share, so the "never auto-answer an irreversible/credential choice" and
//     "stop re-answering a subject that keeps re-escalating" rules are enforced in ONE place.
//
// The engine-facing orchestration (the timer-start process, the collect/record service tasks, and the
// `senior:escalation-steward` agent job) lives in `resources/processes/escalation-steward.bpmn` and
// `workers/escalation-steward-*`; the actual ANSWER is submitted through the ONE canonical attributed
// door (`completeUserTaskAttributed`, app/agentCompletion.ts) with AGENT attribution — never recorded
// as a human decision (ADR 0046).

import type { DataLayer } from "@nanobpm/urban";
import { ESCALATION_TASK_ELEMENTS, snapshotUserTaskFormOptions } from "./agentCompletion.ts";
import { closerLookAbstainCategory } from "./closerLookSteward.ts";
import { isUniqueConstraintFence } from "./dbFence.ts";
import { ESCALATION_FORM, GENERIC_HUMAN_FORM, isDeliveryHumanElement } from "./deliveryHuman.ts";
import { assessmentHeadFromQuestion, isEscalationContextUnavailable } from "./humanAssessment.ts";
import { parseIssue } from "./issueParse.ts";
import { parsePr } from "./prParse.ts";
import { AGENT_TASK_NS, isResolvableRepo } from "./repoEnvelope.ts";
import { PR_WAIT_ANSWER_ELEMENT, PR_WAIT_MERGE_ANSWER_ELEMENT, type UserTaskRow } from "./userTasks.ts";

/** The minimal shape of a subject row that carries the opt-in flag. The index signature lets the
 *  steward read each table's distinct PRIMARY-KEY column generically (see {@link optInBySubjectKey}). */
interface OptInSubjectRow {
  process_key: string | null;
  auto_resolve_escalations: number;
  [column: string]: string | number | null;
}

const now = () => new Date().toISOString();

/** Read a string field off a subject row by dynamic column name, returning `null` when it is absent
 *  or not a string. The row is widened to a string-indexed record via its own type (no `as` cast), so
 *  the generic per-table key read in {@link optInBySubjectKey} stays type-safe. */
function keyOf(row: OptInSubjectRow, column: string): string | null {
  const record: Record<string, unknown> = row;
  const v: unknown = record[column];
  return typeof v === "string" && v !== "" ? v : null;
}

/** The `senior:escalation-steward` agent's job type (the dispatch verb the steward process emits). */
export const ESCALATION_STEWARD_JOB_TYPE = "senior:escalation-steward";
/** The steward process definition id (`resources/processes/escalation-steward.bpmn`). */
export const ESCALATION_STEWARD_PROCESS_ID = "escalation-steward";

/** How long an escalation must be open before the steward considers it — a grace window so a human
 *  who is ALREADY answering wins and the steward never snatches a task out from under an operator.
 *  Configurable (`NANO_ESCALATION_STEWARD_MIN_AGE_MS`); default 5 minutes per the issue. */
export const DEFAULT_MIN_AGE_MS = 5 * 60 * 1000;

/** How many times a single subject may be auto-resolved before the steward abstains and leaves the
 *  re-escalation for a human — repeated escalation means the automatic answer isn't working. */
export const LOOP_GUARD_MAX_RESOLUTIONS = 2;

/** The escalation user-task `elementId`s the steward must NEVER auto-answer, because the decision is
 *  irreversible-by-construction, a credential/permission grant, or a gate whose whole point is a human
 *  judgement. These are refused BEFORE the agent is even dispatched (defence-in-depth under the
 *  prompt's own abstain rule), so the steward can never be the path that abandons work, approves a
 *  merge, grants a permission, or overrides a readiness gate.
 *
 *  This guard is INTERSECTED with the canonical agent-answerable allowlist (`ESCALATION_TASK_ELEMENTS`
 *  + the dynamic delivery-human predicate): an element is steward-eligible only if it is BOTH
 *  agent-answerable AND not in this guard set (see {@link isStewardAnswerableElement}). */
export const STEWARD_NEVER_RESOLVE_ELEMENTS: ReadonlySet<string> = new Set([
  // Human-only merge approval (issue #826) — the fleet must never auto-approve a merge.
  "merge-approval",
  // ACP permission prompt (issue #559) — a credential/permission grant; always a human decision.
  "acp-permission",
  // Readiness/preflight gates (issue #674) — an agent must never auto-answer "is upstream ready?".
  // A cleared `readiness-escalation-pf` is acknowledged in CODE instead, only after its own probe
  // passes again, and never with `abandon` (issue #1637, app/readinessAutoAck.ts).
  "readiness-escalation",
  "readiness-escalation-pf",
  // Repo-lock drain timeout (issue #1318) — its abandon arm ends the run; a human decides.
  "lock-drain-escalation",
  // Issue claimed by another login (issue #1349) — taking over another's work is a human decision.
  "issue-claim-escalation",
  // Human-only terminal acknowledgements — a blocked run / a conformance shortfall / an empty plan are
  // exactly the "the automatic path produced nothing usable" cases a human must adjudicate.
  "feature-blocked",
  "conformance-escalation",
  "empty-plan-escalation",
  // Issue #1511: closing an issue (or naming its remaining scope) after delivery is an operator call.
  "issue-open-after-delivery",
  // Release approval (issue #1359) — shipping a release past open deferred follow-ups is a human call.
  "release-approval",
]);

/** An `escalation_auto_resolutions` row — the durable, reviewable record of one steward action. */
export interface EscalationAutoResolution {
  id: number;
  user_task_key: string;
  escalation_kind: string | null;
  element_id: string | null;
  subject_type: string | null;
  subject_key: string | null;
  subject_url: string | null;
  process_instance_key: string | null;
  question: string | null;
  /** JSON array snapshot of the form's option values/labels at resolution time. */
  options: string | null;
  /** `resolved` (the steward submitted an answer) | `abstained` (it deliberately left it for a human).
   * `claimed` is the transient, non-final sentinel for an open claim/lease placeholder (never shown in
   * the review surface); the finalise step overwrites it to `resolved`/`abstained`. */
  outcome: "resolved" | "abstained" | "claimed";
  /** JSON of the variables submitted; NULL when abstained. */
  submitted_variables: string | null;
  /** The option value the steward actually selected (derived host-side from the decision's own form
   *  variables at record time), so the review surface shows WHAT was chosen without decoding
   *  `submitted_variables`. NULL when abstained / not derivable. */
  selected_option: string | null;
  rationale: string | null;
  /** JSON/markdown: what the agent checked, with links. */
  evidence: string | null;
  steward_instance_key: string | null;
  agent_job_key: string | null;
  worker: string | null;
  model: string | null;
  created_at: string;
  review_state: "pending" | "dismissed" | "intervened";
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  /** Claim/lease bookkeeping (not part of the review surface): which steward instance holds the claim
   *  and until when. NULL once the row is finalised (resolved/abstained recorded). */
  claimed_by: string | null;
  claimed_until: string | null;
}

export const escalationAutoResolutions = (data: DataLayer) =>
  data.table<EscalationAutoResolution>("escalation_auto_resolutions", "id");

/** Whether an escalation element kind is one the steward is permitted to answer at all. The agent
 *  prompt ALSO carries an abstain rule; this is the host-side fail-closed guard so a mis-prompted or
 *  misrouted steward can never touch a human-only / irreversible / credential kind.
 *
 *  This is an ALLOWLIST gated on the canonical agent-answerable surface, not a denylist: an element is
 *  steward-eligible only if it is BOTH agent-answerable (in `ESCALATION_TASK_ELEMENTS`, or a dynamic
 *  delivery-human node matched by the single-source `isDeliveryHumanElement` predicate — the same
 *  surface the completer resolves against) AND not in the explicit {@link STEWARD_NEVER_RESOLVE_ELEMENTS}
 *  safety guard. Gating on the allowlist (issue #889 review) means an arbitrary/unknown user task that
 *  merely escapes the NEVER_RESOLVE set is refused up front, instead of being claimed and dispatched
 *  only for the completer to refuse it — which would record a spurious abstention and permanently
 *  exclude that task from future steward ticks. */
export function isStewardAnswerableElement(elementId: string): boolean {
  const agentAnswerable = ESCALATION_TASK_ELEMENTS.has(elementId) || isDeliveryHumanElement(elementId);
  return agentAnswerable && !STEWARD_NEVER_RESOLVE_ELEMENTS.has(elementId);
}

/** The ONLY delivery-graph `human` forms a steward may auto-answer. A delivery-graph `human` node
 *  renders a DIFFERENT form per node (explicit → category → generic → agent-router,
 *  `app/deliveryHuman.ts` `resolveHumanForm`), and — unlike the fixed-form escalations — the agent
 *  completer (`completeEscalationAsAgent`) intentionally does NOT validate these dynamic forms (their
 *  typed-emit contract is bound, not field-validated). So ELIGIBILITY, not the completer, is the
 *  fail-closed fence for them. Only the typed-value/decision forms are something an agent can
 *  legitimately produce: the GENERIC typed-emit capture and the continue/retry service-node
 *  ESCALATION form. The bespoke CATEGORY forms are manual/out-of-band human work the steward cannot
 *  perform — `delivery-human-publish` is a manual OTP/OIDC credential publish, `delivery-human-ack` is
 *  a "do X out of band, then click done" acknowledgement — so admitting a delivery-human task on ANY
 *  other (or an absent/unknown) form would let a mis-prompted steward blind-complete a
 *  credential/manual task (issue #889 review). Hence an ALLOWLIST: fail closed for everything else. */
export const STEWARD_SAFE_DELIVERY_HUMAN_FORMS: ReadonlySet<string> = new Set([
  GENERIC_HUMAN_FORM,
  ESCALATION_FORM,
]);

/** Pure, form-aware fail-closed guard for the dynamic delivery-graph `human` task. A FIXED-form
 *  escalation (plan-review-decision, wait-answer, …) is governed by its element id and validated by
 *  the completer, so its form is NOT gated here (returns true). A DYNAMIC delivery-human element,
 *  whose form is only known at runtime and is unvalidated by the completer, is steward-answerable
 *  ONLY when its resolved `formKey` is a known-safe form ({@link STEWARD_SAFE_DELIVERY_HUMAN_FORMS});
 *  an absent/unknown/category form fails closed. */
export function isStewardAnswerableForm(elementId: string, formKey: string | null | undefined): boolean {
  if (!isDeliveryHumanElement(elementId)) return true;
  return formKey != null && STEWARD_SAFE_DELIVERY_HUMAN_FORMS.has(formKey);
}

/** Why one open escalation user task is (not) steward-eligible on a tick (issue #1703). The ONE
 *  classification: {@link isEligibleEscalation} is `classifyEscalationEligibility(...) === "eligible"`. */
export type EscalationEligibilityReason =
  | "eligible"
  /** The owning work did not opt in (explicit opt-out, default-off, or no tracked subject). */
  | "opt_out"
  /** A human-only / protected kind or form, or a task whose context is unknown. */
  | "unsupported"
  /** Refused by policy before claim (e.g. a closer-look abstain category). */
  | "policy_filter"
  /** The steward already recorded a decision (resolved/abstained) on this task. */
  | "prior_decision"
  /** A live steward run holds the claim. */
  | "claimed"
  /** Opened less than the minimum age ago — a human may be answering. */
  | "too_young"
  /** The task's open-since timestamp is unreadable, so its age cannot be judged. */
  | "stale";

/** Pure: classify one open escalation user task for this tick. Order matters — the first failing rule
 *  is the reported reason. `priorDecisionKeys` (optional) separates an already-recorded decision from a
 *  live claim; without it both read as `claimed` via `claimedUserTaskKeys`. `at` is the current time
 *  (ms epoch); the task's `created_at` is its open-since timestamp. */
export function classifyEscalationEligibility(
  row: Pick<UserTaskRow, "user_task_key" | "element_id" | "created_at" | "form_key"> & { question?: string | null },
  opts: { optedIn: boolean; minAgeMs: number; claimedUserTaskKeys: ReadonlySet<string>; priorDecisionKeys?: ReadonlySet<string>; at: number },
): EscalationEligibilityReason {
  if (!opts.optedIn) return "opt_out";
  if (!isStewardAnswerableElement(row.element_id)) return "unsupported";
  // A "Needs a closer look" assessment (issue #1037) is steward-eligible on opted-in work since issue
  // #1358 — the record step enforces the closer-look policy (abstain categories, round cap, loop guard,
  // app/closerLookSteward.ts). An abstain category visible in the question is refused up front.
  if (assessmentHeadFromQuestion(row.question ?? null) !== null && closerLookAbstainCategory([row.question]) !== null) return "policy_filter";
  // A recovered task whose owning escalation is unknown may be such an assessment — human-only until recovered.
  if (isEscalationContextUnavailable(row.question)) return "unsupported";
  // A PR wait task with NO known question is equally unrecognisable — fail closed (the completer refuses it too).
  if ((row.element_id === PR_WAIT_ANSWER_ELEMENT || row.element_id === PR_WAIT_MERGE_ANSWER_ELEMENT) && row.question == null) return "unsupported";
  if (!isStewardAnswerableForm(row.element_id, row.form_key)) return "unsupported";
  if (opts.priorDecisionKeys?.has(row.user_task_key)) return "prior_decision";
  if (opts.claimedUserTaskKeys.has(row.user_task_key)) return "claimed";
  const openedAt = Date.parse(row.created_at);
  if (Number.isNaN(openedAt)) return "stale";
  return opts.at - openedAt >= opts.minAgeMs ? "eligible" : "too_young";
}

/** Pure: is one open escalation user task ELIGIBLE for the steward right now? Requires:
 *   • the owning work opted in (`optedIn` — derived by the caller from the subject row);
 *   • the kind is steward-answerable ({@link isStewardAnswerableElement});
 *   • for a dynamic delivery-human task, its resolved form is steward-safe ({@link isStewardAnswerableForm});
 *   • the task is past the minimum age (`minAgeMs`) so a human already answering wins;
 *   • the task is not currently claimed by a live steward run (`claimedUserTaskKeys`).
 * Delegates to {@link classifyEscalationEligibility}. */
export function isEligibleEscalation(
  row: Pick<UserTaskRow, "user_task_key" | "element_id" | "created_at" | "form_key"> & { question?: string | null },
  opts: { optedIn: boolean; minAgeMs: number; claimedUserTaskKeys: ReadonlySet<string>; at: number },
): boolean {
  return classifyEscalationEligibility(row, opts) === "eligible";
}

/** The per-task outcome a tick reports (issue #1703): the eligibility reason, or for an eligible task
 *  what the tick did with it. `processed` = claimed for this run; `budget` = claimed but the subject's
 *  loop-guard budget is spent, so the record step will abstain; `eligible_not_processed` = eligible but
 *  not claimed this tick (a racing claim, or an overlap no-op tick); `readiness_auto_ack` = handed to the
 *  in-code readiness auto-acknowledge instead of the agent. */
export type StewardTaskOutcome =
  | Exclude<EscalationEligibilityReason, "eligible">
  | "processed"
  | "budget"
  | "eligible_not_processed"
  | "readiness_auto_ack";

export const STEWARD_TASK_OUTCOMES: readonly StewardTaskOutcome[] = [
  "opt_out", "unsupported", "policy_filter", "prior_decision", "claimed", "too_young", "stale",
  "budget", "readiness_auto_ack", "eligible_not_processed", "processed",
];

/** One task's diagnostic line — identifiers only, NEVER the question text (it can carry sensitive content). */
export type StewardTaskDiagnostic = {
  userTaskKey: string;
  elementId: string;
  subjectType: string | null;
  subjectKey: string | null;
  outcome: StewardTaskOutcome;
};

export type StewardTickDiagnostics = {
  tickKey: string;
  at: string;
  skippedOverlap: boolean;
  open: number;
  totals: Record<StewardTaskOutcome, number>;
  tasks: StewardTaskDiagnostic[];
};

/** Pure: per-outcome totals (every outcome present, zero-filled, so "no eligible tasks" is explicit). */
export function tallyStewardOutcomes(tasks: ReadonlyArray<{ outcome: StewardTaskOutcome }>): Record<StewardTaskOutcome, number> {
  const totals = Object.fromEntries(STEWARD_TASK_OUTCOMES.map((o) => [o, 0]));
  for (const t of tasks) totals[t.outcome] = (totals[t.outcome] ?? 0) + 1;
  // biome-ignore lint/plugin: every StewardTaskOutcome key is zero-filled above
  return totals as Record<StewardTaskOutcome, number>;
}

interface StewardTickRow {
  tick_key: string;
  at: string;
  skipped_overlap: number;
  open_count: number;
  totals: string;
  tasks: string;
}

const STEWARD_TICK_RETENTION = 50;

/** Persist one tick's diagnostics (migration 256). Keeps the newest {@link STEWARD_TICK_RETENTION} ticks.
 *  Idempotent on `tick_key` (a replayed collect job overwrites its own row). */
export async function recordStewardTick(data: DataLayer, tick: StewardTickDiagnostics): Promise<void> {
  const table = data.table<StewardTickRow>("escalation_steward_ticks", "tick_key");
  const row = {
    at: tick.at,
    skipped_overlap: tick.skippedOverlap ? 1 : 0,
    open_count: tick.open,
    totals: JSON.stringify(tick.totals),
    tasks: JSON.stringify(tick.tasks),
  };
  if (await table.get(tick.tickKey)) await table.update(tick.tickKey, row);
  else await table.insert({ tick_key: tick.tickKey, ...row });
  await data.open().exec(
    `DELETE FROM "escalation_steward_ticks" WHERE "tick_key" NOT IN (SELECT "tick_key" FROM "escalation_steward_ticks" ORDER BY "at" DESC LIMIT ?)`,
    [STEWARD_TICK_RETENTION],
  );
}

function isTaskDiagnostic(v: unknown): v is StewardTaskDiagnostic {
  return typeof v === "object" && v !== null && "userTaskKey" in v && "outcome" in v;
}

/** Read recorded ticks newest first (read-only), optionally only the per-task lines for one task/subject. */
export async function listStewardTicks(
  data: DataLayer,
  filter: { limit?: number; userTaskKey?: string; subjectKey?: string } = {},
): Promise<StewardTickDiagnostics[]> {
  const rows = await data.table<StewardTickRow>("escalation_steward_ticks", "tick_key").all();
  rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const out: StewardTickDiagnostics[] = [];
  for (const r of rows.slice(0, filter.limit ?? 10)) {
    let tasks: StewardTaskDiagnostic[] = [];
    let totals: Record<StewardTaskOutcome, number> = tallyStewardOutcomes([]);
    try {
      const parsed: unknown = JSON.parse(r.tasks);
      if (Array.isArray(parsed)) tasks = parsed.filter(isTaskDiagnostic);
      const t: unknown = JSON.parse(r.totals);
      if (typeof t === "object" && t !== null) totals = { ...totals, ...t };
    } catch {
      // a malformed row reads as empty
    }
    if (filter.userTaskKey) tasks = tasks.filter((t) => t.userTaskKey === filter.userTaskKey);
    if (filter.subjectKey) tasks = tasks.filter((t) => t.subjectKey === filter.subjectKey);
    out.push({ tickKey: r.tick_key, at: r.at, skippedOverlap: r.skipped_overlap === 1, open: r.open_count, totals, tasks });
  }
  return out;
}

/** Pure: the loop guard. Given the count of prior steward RESOLUTIONS for a subject, whether the
 *  steward must abstain on a fresh escalation for that same subject (it has already auto-answered
 *  `maxResolutions` times and the work escalated again — the automatic answer isn't working). */
export function loopGuardTripped(priorResolutions: number, maxResolutions: number = LOOP_GUARD_MAX_RESOLUTIONS): boolean {
  return priorResolutions >= maxResolutions;
}

/** Pure: does choosing this option abandon/destroy work or merge past a check — an IRREVERSIBLE or
 *  destructive choice the steward must abstain from even when the kind is otherwise answerable? The
 *  agent is instructed to abstain on these; this guard lets the host ALSO refuse to record a
 *  destructive resolution an agent erroneously submitted (fail-closed). Matched case-insensitively
 *  against the option value. */
const DESTRUCTIVE_OPTION_VALUES = /^(abandon|abandon-run|delete|destroy|discard|force-merge|merge-admin|override-checks?)$/i;
export function isDestructiveOption(optionValue: string): boolean {
  return DESTRUCTIVE_OPTION_VALUES.test(optionValue.trim());
}

/** The `trial-merge-decision` element id (plan-fanout.bpmn) — the D3 trial-merge integration gate. */
export const TRIAL_MERGE_DECISION_ELEMENT = "trial-merge-decision";

/** Pure: is choosing this option on THIS element unsafe for the steward to apply automatically —
 *  either generically destructive ({@link isDestructiveOption}) OR an element-specific override of a
 *  red gate (issue #889 review)? On `trial-merge-decision`, `action: "proceed"` is NOT universally
 *  safe: it explicitly overrides a `suite-failed` D3 trial merge and lets the wave continue past a red
 *  integration gate (SPEC.md §13.2). Because `isDestructiveOption("proceed")` is false, a
 *  value-only guard would let the steward auto-bypass that red gate — contrary to the fail-closed
 *  rule for merging past failures. For that element only the NON-override path (`rebase` — rerun the
 *  trial after a fix) is steward-safe; `proceed` (override) and `abandon` (give up / destroy the wave)
 *  are left for a human. Element-aware so a benign `proceed` on any OTHER element is unaffected. */
export function isUnsafeAutoOption(elementId: string | null, optionValue: string): boolean {
  if (isDestructiveOption(optionValue)) return true;
  if (elementId === TRIAL_MERGE_DECISION_ELEMENT) {
    // Only the non-override "rerun the trial" path is steward-safe on the red integration gate.
    return optionValue.trim().toLowerCase() !== "rebase";
  }
  return false;
}

/** The claim/lease TTL: a steward instance that crashes mid-run releases its claims after this long,
 *  so a later tick can pick the escalation up. Generous relative to the agent SLA. */
export const CLAIM_TTL_MS = 15 * 60 * 1000;

/** Atomically CLAIM a set of eligible escalation tasks for one steward run, so overlapping ticks never
 *  double-answer. For each task we insert a `pending`-outcome placeholder row keyed on `user_task_key`
 *  carrying the claim (`claimed_by`/`claimed_until`); the UNIQUE index on `user_task_key` among
 *  unresolved placeholder rows is the durable fence. A task already claimed (live lease) or already
 *  recorded is skipped. Returns the claimed rows (the subset this run may act on).
 *
 *  The fence is enforced by a partial UNIQUE index created in migration 120
 *  (`ux_auto_resolutions_open_claim` on `user_task_key` WHERE `outcome` IS the claim sentinel). The
 *  placeholder uses `outcome = 'claimed'` (a non-final sentinel distinct from `resolved`/`abstained`),
 *  which the finalise step overwrites. */
export async function claimEscalations(
  data: DataLayer,
  rows: UserTaskRow[],
  stewardInstanceKey: string,
  ttlMs: number = CLAIM_TTL_MS,
): Promise<EscalationAutoResolution[]> {
  const claimed: EscalationAutoResolution[] = [];
  const until = new Date(Date.now() + ttlMs).toISOString();
  // Drop any expired claims first so a crashed steward's leases don't wedge a task forever.
  await releaseExpiredClaims(data);
  for (const row of rows) {
    try {
      // Snapshot the task's REAL form choices at claim time, resolving the form from the task's
      // engine-reported `form_key` first (a delivery-graph human task's element id is dynamic and has
      // no static form linkage, so an element-id-only snapshot would record NULL options for it —
      // issue #889 review). Safe: a `form_key` that names no bundled form yields null, never a throw.
      const optionSnapshot = snapshotUserTaskFormOptions(row.form_key, row.element_id);
      const id = await escalationAutoResolutions(data).insert({
        user_task_key: row.user_task_key,
        escalation_kind: row.kind_label,
        element_id: row.element_id,
        subject_type: row.subject_type,
        subject_key: row.subject_key,
        subject_url: row.subject_url,
        process_instance_key: row.process_key,
        question: row.question,
        options: optionSnapshot != null ? JSON.stringify(optionSnapshot) : null,
        outcome: "claimed",
        submitted_variables: null,
        selected_option: null,
        rationale: null,
        evidence: null,
        steward_instance_key: stewardInstanceKey,
        agent_job_key: null,
        worker: null,
        model: null,
        created_at: now(),
        review_state: "pending",
        reviewed_by: null,
        reviewed_at: null,
        review_note: null,
        claimed_by: stewardInstanceKey,
        claimed_until: until,
      });
      const inserted = await escalationAutoResolutions(data).get(Number(id));
      if (inserted) claimed.push(inserted);
    } catch (err) {
      // A UNIQUE collision means another steward tick (or a racing claim) already holds this task —
      // skip it (the fence fired; that is the intended at-most-once outcome, not an error).
      if (isUniqueConstraintFence(err)) continue;
      throw err;
    }
  }
  return claimed;
}

/** Release claims whose lease has expired (a steward instance that crashed before finalising).
 *  A claim that carries a PERSISTED INTENT (`submitted_variables` set before the engine completion, the
 *  readiness auto-ack path) is never released by expiry: its completion may already have landed, so
 *  only its reconciler (`reconcileReadinessAutoAcks`) may settle it (review r4990935211). */
export async function releaseExpiredClaims(data: DataLayer): Promise<number> {
  const res = await data.open().exec(
    `DELETE FROM "escalation_auto_resolutions" WHERE "outcome" = 'claimed' AND "submitted_variables" IS NULL AND "claimed_until" IS NOT NULL AND "claimed_until" < ?`,
    [now()],
  );
  return res.changed;
}

/** Finalise a claim into a `resolved` or `abstained` record. Overwrites the placeholder row the claim
 *  created (matched by `user_task_key` + the `claimed` sentinel), so there is exactly ONE durable row
 *  per steward-acted escalation.
 *
 *  ATOMIC OWNER+LEASE CAS (issue #889 review): when `owner` is supplied the UPDATE is fenced on
 *  `claimed_by = owner AND claimed_until >= now`, and the function returns whether that guarded UPDATE
 *  actually flipped the row. The completion→finalise pair is NOT atomic — the engine completion lands
 *  first, then this row write — so between the worker's claim read and this finalise an overlapping
 *  tick can release a lapsed lease and RECLAIM the task. An unfenced `WHERE user_task_key + outcome =
 *  'claimed'` would then finalise the OTHER run's live claim (violating the no-double-answer fence).
 *  Fencing on the current owner + an unexpired lease makes the finalise a compare-and-swap: SQLite
 *  serialises the writes, so a stale/foreign owner changes ZERO rows and reports `false`, leaving the
 *  real claim holder's row untouched. (When `owner` is omitted the legacy unfenced behaviour is kept
 *  for back-compat callers and `true` is returned.) */
export async function recordResolution(
  data: DataLayer,
  userTaskKey: string,
  patch: {
    outcome: "resolved" | "abstained";
    submittedVariables?: Record<string, unknown> | null;
    selectedOption?: string | null;
    rationale?: string | null;
    evidence?: string | null;
    options?: unknown[] | null;
    agentJobKey?: string | null;
    worker?: string | null;
    model?: string | null;
  },
  owner?: string,
): Promise<boolean> {
  const params = [
    patch.outcome,
    patch.submittedVariables != null ? JSON.stringify(patch.submittedVariables) : null,
    patch.selectedOption ?? null,
    patch.rationale ?? null,
    patch.evidence ?? null,
    patch.options != null ? JSON.stringify(patch.options) : null,
    patch.agentJobKey ?? null,
    patch.worker ?? null,
    patch.model ?? null,
    userTaskKey,
  ];
  const res =
    owner == null
      ? await data.open().exec(
          `UPDATE "escalation_auto_resolutions"
       SET "outcome" = ?, "submitted_variables" = ?, "selected_option" = ?, "rationale" = ?, "evidence" = ?, "options" = ?,
           "agent_job_key" = ?, "worker" = ?, "model" = ?, "claimed_by" = NULL, "claimed_until" = NULL
     WHERE "user_task_key" = ? AND "outcome" = 'claimed'`,
          params,
        )
      : await data.open().exec(
          `UPDATE "escalation_auto_resolutions"
       SET "outcome" = ?, "submitted_variables" = ?, "selected_option" = ?, "rationale" = ?, "evidence" = ?, "options" = ?,
           "agent_job_key" = ?, "worker" = ?, "model" = ?, "claimed_by" = NULL, "claimed_until" = NULL
     WHERE "user_task_key" = ? AND "outcome" = 'claimed' AND "claimed_by" = ? AND "claimed_until" IS NOT NULL AND "claimed_until" >= ?`,
          [...params, owner, now()],
        );
  return res.changed > 0;
}

/** Re-acquire (renew) THIS run's own claim lease before finalising it (issue #889 review).
 *
 *  Why it exists: the claim lease ({@link CLAIM_TTL_MS}) is a short CRASH-RECOVERY TTL, but the
 *  `senior:escalation-steward` agent task it must survive has NO bounded runtime (no interrupting
 *  boundary timer). On a long agent run the lease lapses before the record step runs, and
 *  {@link recordResolution}'s owner+lease CAS would then REJECT the expired claim and discard the
 *  agent's valid decision — the next tick would simply repeat the work. Renewing re-asserts the lease
 *  so the finalise CAS can win.
 *
 *  Why owner-fenced but NOT expiry-gated: the whole point is to recover a LAPSED lease, so gating on
 *  an unexpired lease would defeat it. Scoping to `claimed_by = owner` is a sufficient exclusivity
 *  fence here because the steward's overlap guard (collect worker) blocks any OTHER tick from touching
 *  claims while this run is ACTIVE — so no overlapping tick can have released+reclaimed the row out
 *  from under this still-active run. A foreign reclaim (`claimed_by != owner`) or a released/finalised
 *  row (no open `claimed` row) therefore changes ZERO rows and reports `false`, so a stale/foreign run
 *  can never steal or resurrect a claim. Returns whether this run's claim was renewed. */
export async function renewClaim(
  data: DataLayer,
  userTaskKey: string,
  owner: string,
  ttlMs: number = CLAIM_TTL_MS,
): Promise<boolean> {
  const until = new Date(Date.now() + ttlMs).toISOString();
  const res = await data.open().exec(
    `UPDATE "escalation_auto_resolutions" SET "claimed_until" = ?
     WHERE "user_task_key" = ? AND "outcome" = 'claimed' AND "claimed_by" = ?`,
    [until, userTaskKey, owner],
  );
  return res.changed > 0;
}

/** Count a subject's prior steward RESOLUTIONS (for the loop guard). Only `resolved` rows count — an
 *  abstention did not apply an answer, so it must not trip the guard. Scoped by BOTH `subject_type`
 *  AND `subject_key` (issue #889 review): a bare `subject_key` collides across subject types (a plan
 *  `o/r#1` and a PR `o/r#1` share the key), so an unscoped count would let one subject's resolutions
 *  trip an UNRELATED subject's guard. */
export async function countSubjectResolutions(data: DataLayer, subjectType: string | null, subjectKey: string): Promise<number> {
  const rows = await escalationAutoResolutions(data).find({ subject_key: subjectKey, outcome: "resolved" });
  if (subjectType == null) return rows.length;
  return rows.filter((r) => r.subject_type === subjectType).length;
}

/** The set of `user_task_key`s currently claimed by a live steward run (unexpired, unfinalised), plus
 *  every claim carrying a persisted intent regardless of its lease — such a claim stays fenced until its
 *  reconciler settles it (see {@link releaseExpiredClaims}). */
export async function liveClaimedTaskKeys(data: DataLayer): Promise<Set<string>> {
  const rows = await escalationAutoResolutions(data).find({ outcome: "claimed" });
  const out = new Set<string>();
  const at = now();
  for (const r of rows) {
    if (r.submitted_variables != null || (r.claimed_until != null && r.claimed_until >= at)) out.add(r.user_task_key);
  }
  return out;
}

/** The set of `user_task_key`s the steward has ALREADY finally recorded (`resolved`/`abstained`).
 *  The claim fence's partial UNIQUE index only fences an OPEN (`claimed`) claim, so once a row is
 *  finalised it leaves that index — and because an abstention does NOT complete the user task, the
 *  task stays open and every later tick would otherwise re-claim the SAME `user_task_key` and record
 *  another abstention indefinitely (issue #889 review). Exclude already-final keys from eligibility so
 *  a task the steward already answered/abstained is never re-claimed. (A genuinely NEW escalation of
 *  the same work gets a NEW engine `user_task_key`, so this never blocks a fresh escalation.) */
export async function finalRecordedTaskKeys(data: DataLayer): Promise<Set<string>> {
  const rows = await escalationAutoResolutions(data).all();
  const out = new Set<string>();
  for (const r of rows) {
    if (r.outcome === "resolved" || r.outcome === "abstained") out.add(r.user_task_key);
  }
  return out;
}

/** Mark a record dismissed (reviewed, no action) or intervened (operator stepped in), with an optional
 *  note. Only a FINAL (`resolved`/`abstained`), still-`pending` record transitions — an in-flight
 *  `claimed` placeholder starts life `review_state='pending'` too, so without the outcome guard a
 *  guessed/old claim id could be "reviewed" before it finalises, letting its eventual resolution slip
 *  past the pending-review queue (matching the list/read-model, which only ever surfaces final rows).
 *  An already-reviewed record is left alone (idempotent). */
export async function reviewResolution(
  data: DataLayer,
  id: number,
  action: "dismissed" | "intervened",
  reviewedBy: string,
  note: string | null,
): Promise<boolean> {
  const res = await data.open().exec(
    `UPDATE "escalation_auto_resolutions"
       SET "review_state" = ?, "reviewed_by" = ?, "reviewed_at" = ?, "review_note" = ?
     WHERE "id" = ? AND "review_state" = 'pending' AND "outcome" IN ('resolved', 'abstained')`,
    [action, reviewedBy, now(), note, id],
  );
  return res.changed === 1;
}

/** List auto-resolution records, newest first, optionally filtered by review state / subject / kind. */
export async function listAutoResolutions(
  data: DataLayer,
  filter: { reviewState?: string; subjectKey?: string; kind?: string } = {},
): Promise<EscalationAutoResolution[]> {
  let rows = await escalationAutoResolutions(data).all();
  // Only FINAL records are reviewable — an unfinalised `claimed` placeholder is an in-flight steward
  // action, not a reviewable decision, so it never reaches the view.
  rows = rows.filter((r) => r.outcome === "resolved" || r.outcome === "abstained");
  if (filter.reviewState) rows = rows.filter((r) => r.review_state === filter.reviewState);
  if (filter.subjectKey) rows = rows.filter((r) => r.subject_key === filter.subjectKey);
  if (filter.kind) rows = rows.filter((r) => r.escalation_kind === filter.kind || r.element_id === filter.kind);
  return rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
}

/** Count of PENDING (not-yet-reviewed) final records — the nav badge / list header. */
export async function pendingAutoResolutionCount(data: DataLayer): Promise<number> {
  return (await listAutoResolutions(data, { reviewState: "pending" })).length;
}

/** Build the `processInstanceKey` → opted-in map across EVERY escalation-raising subject table
 *  (`feature_runs`, `plans`, `pull_requests`, `delivery_graph_runs`). The steward's eligibility reads
 *  the flag off the SUBJECT row keyed by the escalation's owning instance — the durable source of
 *  truth, immune to an agent-completion clobber of the process variable (#887/#888). A subject whose
 *  row is absent, has no `process_key`, or carries `auto_resolve_escalations != 1` maps to NOT opted
 *  in (fail-closed: work that didn't opt in is never touched). */
export async function optInByProcessKey(data: DataLayer): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  const collect = async (table: string, key: string) => {
    const rows: OptInSubjectRow[] = await data.table<OptInSubjectRow>(table, key).all();
    for (const r of rows) {
      if (r.process_key) out.set(String(r.process_key), r.auto_resolve_escalations === 1);
    }
  };
  await collect("feature_runs", "feature_key");
  await collect("plans", "plan_key");
  await collect("pull_requests", "pr_key");
  await collect("delivery_graph_runs", "run_key");
  return out;
}

/** The same opt-in derivation keyed by the SUBJECT's primary key (`feature_key`/`plan_key`/`pr_key`/
 *  `run_key`) rather than its engine `process_key`. The collect step needs BOTH: an escalation that
 *  parks INSIDE a callActivity child cell (the shared `human-escalation`/`implement-cell`, ADR 0006 S4)
 *  is denormalised onto `user_tasks` with the CHILD's `process_key` (which no subject row tracks) but
 *  the PARENT run's `subject_key` (which `pollUserTasks` correlates via the root instance, #603/#633).
 *  Resolving eligibility off the subject key lets those child-cell escalations opt in exactly as their
 *  owning run did, where a `process_key`-only lookup would always read them as non-opted-in. */
export async function optInBySubjectKey(data: DataLayer): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  // Each subject table's PRIMARY-KEY column differs, so read it generically: the row's key field is
  // the one named `key`. The map is keyed by a `<subjectType>:<subjectKey>` COMPOUND key, never the
  // bare subject key — a `feature_key`, `plan_key`, `pr_key` and `run_key` share one string space, so
  // an un-scoped key would let one subject's opt-in (or opt-OUT) silently clobber a DIFFERENT subject
  // type's row with a colliding key, making a non-opted-in task eligible (issue #889 review). A
  // missing/blank key is dropped so it never matches a real escalation subject.
  const collect = async (table: string, key: string, subjectType: string) => {
    const rows: OptInSubjectRow[] = await data.table<OptInSubjectRow>(table, key).all();
    for (const r of rows) {
      // Read the subject's primary-key column generically (it differs per table). `keyOf` is a type
      // guard, not an `as` cast, so the dynamic read stays type-safe.
      const keyValue = keyOf(r, key);
      if (keyValue) out.set(`${subjectType}:${keyValue}`, r.auto_resolve_escalations === 1);
    }
  };
  await collect("feature_runs", "feature_key", "feature");
  await collect("plans", "plan_key", "plan");
  await collect("pull_requests", "pr_key", "pr");
  await collect("delivery_graph_runs", "run_key", "delivery");
  return out;
}

/** True when `https://github.com/<repo>` round-trips through URL parsing with its path intact: a
 *  dot segment (`acme/.`, `acme/..`) is normalised away by the URL parser, so the broker would drop
 *  the scope entry. Such a repo is rejected so a valid subject URL can supply the scope instead. */
function urlPreservesSlug(repo: string): boolean {
  try {
    return new URL(`https://github.com/${repo}`).pathname === `/${repo}`;
  } catch {
    return false;
  }
}

/** GitHub top-level routes that look like `/<owner>/<repo>` but are not repositories. */
const NON_REPO_OWNERS = new Set([
  "orgs", "users", "settings", "marketplace", "sponsors", "topics", "collections", "explore",
  "features", "enterprise", "apps", "login", "logout", "notifications", "search", "pulls", "issues",
  "codespaces", "organizations", "account", "about", "pricing", "security", "site", "trending", "new",
  "readme", "events", "customer-stories", "resources", "solutions", "team", "contact", "dashboard",
  "stars", "watching", "discussions", "copilot", "github-copilot", "education", "readme-guides",
  "join", "signup", "sessions", "advisories", "community", "blog", "mobile", "status", "premium-support",
]);

/** A repository HOMEPAGE (`https://github.com/<owner>/<repo>`, optional trailing slash, `www.`/any
 *  host case): exactly two path segments, no query/fragment, owner not a reserved GitHub route. A
 *  delivery escalation can carry one as its subject URL (issue #1665 review). */
export function parseRepoHomepage(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return undefined;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com")) return undefined;
  if (u.search || u.hash || u.username || u.password || u.port) return undefined;
  const m = /^\/([^/]+)\/([^/]+)\/?$/.exec(u.pathname);
  if (!m || NON_REPO_OWNERS.has(m[1].toLowerCase())) return undefined;
  const repo = `${m[1]}/${m[2].replace(/\.git$/, "")}`;
  return isResolvableRepo(repo) && urlPreservesSlug(repo) ? repo : undefined;
}

/** Issue #1660: the gh repo scope for the steward agent job. The worker harness installs its
 *  per-job gh broker only when the job carries a GitHub scope (`io.nanobpm.agentTask.task.repos`,
 *  among others); without one the agent runs the real `gh` and the sandbox refuses it. Derives the
 *  DISTINCT repos of the claimed escalations' subjects (`owner/repo#N` keys, GitHub PR/issue URLs, or
 *  repository homepage URLs)
 *  as `https://github.com/<owner>/<repo>` URLs. Returns `{}` when no repo resolves. No branch, no
 *  repository clone, no push. The scope is NOT read-only: the broker runs with the worker's
 *  credentials, and the steward deliberately files follow-up issues (`gh issue create`) for an
 *  accepted closer-look before the record step validates the decision. */
export function stewardRepoScope(
  rows: ReadonlyArray<{ subject_type?: string | null; subject_key?: string | null; subject_url?: string | null }>,
): Record<string, unknown> {
  const repos = new Set<string>();
  const valid = (repo: string | undefined): string | undefined =>
    repo !== undefined && isResolvableRepo(repo) && urlPreservesSlug(repo) ? repo : undefined;
  for (const row of rows) {
    // The ONE canonical grammars (`parsePr` / `parseIssue`): anchored, exact-host (`www.`, any case),
    // so an org/project link never yields a bogus repo and a valid PR/issue URL is never missed.
    // A delivery subject key is a run id, never a GitHub ref, so only its URL counts; any keyed repo
    // that fails validation falls back to the URL rather than shadowing it.
    const keyed = row.subject_type === "delivery" ? undefined : valid(parsePr(row.subject_key)?.repo);
    const repo =
      keyed ??
      valid(parsePr(row.subject_url)?.repo) ??
      valid(typeof row.subject_url === "string" ? parseIssue(row.subject_url)?.repo : undefined) ??
      parseRepoHomepage(row.subject_url);
    if (repo !== undefined) repos.add(`https://github.com/${repo}`);
  }
  if (repos.size === 0) return {};
  return { [AGENT_TASK_NS]: { task: { repos: [...repos].sort() } } };
}

/** Issue #1635: the latest agent result that led to an escalation — the steward reads it FIRST, since
 *  the cause of a repeat escalation is usually in the prior agent's summary, not in the question. */
export interface PriorAgentResult {
  status: string | null;
  summary: string | null;
  question?: string;
}

/** Byte cap on the prior agent's summary (UTF-8); the TAIL is kept, where agents put the verdict. */
export const PRIOR_AGENT_RESULT_MAX_BYTES = 4096;

/** Pure: keep the last `maxBytes` UTF-8 bytes of `text`, prefixed with an ellipsis when cut. */
export function capTailBytes(text: string, maxBytes: number = PRIOR_AGENT_RESULT_MAX_BYTES): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  // Skip UTF-8 continuation bytes so the cut never splits a code point.
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return `…${buf.subarray(start).toString("utf8")}`;
}

function decodeVar(value: unknown): string | null {
  if (value == null) return null;
  let v: unknown = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      // a raw (non-JSON) string value
    }
  }
  if (v == null) return null;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.trim() === "" ? null : s;
}

interface VariableRow {
  name: string;
  value: string;
  variableKey?: string;
  isTruncated?: boolean;
}

/** Pure: derive the prior agent result from the escalation task's EFFECTIVE variables (one row per
 *  name, already resolved along the task's own scope chain by the engine — so a retained task-local
 *  or a sibling scope's stale result can never be picked). Null when the agent reported neither a
 *  status nor a summary. A row whose value is still a clipped preview (`isTruncated`) is treated as
 *  unknown: a preview's HEAD is the wrong half of a summary whose verdict sits at the tail. */
export function priorAgentResultFromVariables(rows: readonly VariableRow[]): PriorAgentResult | null {
  const pick = (name: string): string | null => {
    const r = rows.find((row) => row.name === name);
    return r && r.isTruncated !== true ? decodeVar(r.value) : null;
  };
  const status = pick("status");
  const summary = pick("summary");
  if (status === null && summary === null) return null;
  const out: PriorAgentResult = { status, summary: summary === null ? null : capTailBytes(summary) };
  const question = pick("question");
  if (question !== null) out.question = capTailBytes(question);
  return out;
}

/** Best-effort engine read of {@link priorAgentResultFromVariables} for one escalation user task. Reads
 *  the task's effective variables (`userTaskKey` filter, #704) and replaces any clipped preview with
 *  its full value via `fetchFull` (a failed/absent fetch leaves that field unknown). */
export async function readPriorAgentResult(
  engine: { searchVariables: (filter: { userTaskKey: string; name: string }) => Promise<VariableRow[]> },
  userTaskKey: string | null,
  fetchFull?: (variableKey: string) => Promise<string | undefined>,
): Promise<PriorAgentResult | null> {
  if (!userTaskKey) return null;
  try {
    const rows: VariableRow[] = [];
    for (const name of ["status", "summary", "question"]) {
      const r = (await engine.searchVariables({ userTaskKey, name })).find((row) => row.name === name);
      if (!r) continue;
      if (r.isTruncated !== true) rows.push(r);
      else {
        const full = r.variableKey && fetchFull ? await fetchFull(r.variableKey) : undefined;
        rows.push(full === undefined ? r : { name, value: full, isTruncated: false });
      }
    }
    return priorAgentResultFromVariables(rows);
  } catch {
    return null;
  }
}
