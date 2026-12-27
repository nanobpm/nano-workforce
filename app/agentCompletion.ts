// Attributed escalation completion (epic #156, slice U6; ADR 0046) — the SINGLE place an escalation
// user task is completed on the host side, so an AGENT assignee can answer the exact same `.form` a
// human would without forking a second lane or a second completion implementation.
//
// Every escalation the epic migrated (task, plan-review, trial-merge, PR review-loop) parks on a
// native `userTask` bearing a linked `.form`. Whoever holds the assignment completes it with the
// form's typed variables, and the engine resumes the process. This module wraps that one canonical
// primitive (`engine.completeUserTask`) with two cross-cutting concerns ADR 0046 requires of an
// agent-answerable escalation:
//
//   • Attribution — record WHO completed the task (an agent identity vs a human) and the exact
//     typed variables they submitted, in the `task_completions` ledger, so the audit trail can tell
//     an agent answer apart from a human one.
//   • Reversibility — a completed user task cannot be un-completed in the engine, so an AGENT answer
//     must not be a silent irreversible commit: it is recorded `reversible`, and a human can mark it
//     reverted/overridden (recording who + when). Host-side consumers read the ledger to see whether
//     the latest completion is still authoritative.
//
// Derivation over duplication: the human out-of-band answer paths (app/plan.ts) route through the
// SAME `completeUserTaskAttributed` (as `human`), so there is exactly one implementation of "complete
// an escalation user task" — the agent path is an extension of it, not a parallel copy.

import { readFileSync } from "node:fs";
import type { DataLayer, EngineClient, GatewayDataSource } from "@nanobpm/urban";
import { type Caller, callerHasRole } from "@nanobpm/urban/runtime";
import { invalidateAdjudication, invalidateAdjudicationByCompletion } from "./adjudications.ts";
import { CONFORMANCE_ESCALATION_ELEMENT } from "./conformance.ts";
import { ISSUE_OPEN_AFTER_DELIVERY_ELEMENT } from "./deliveredIssue.ts";
import { DELIVERY_HUMAN_ELEMENT, ESCALATION_FORM, GENERIC_HUMAN_FORM, isDeliveryEscalationTwin, isDeliveryHumanElement, isDeliveryQueueEscalationTwin, isDeliveryWaitEscalationTwin, resolveDeliveryHumanTask } from "./deliveryHuman.ts";
import { FOLLOWUP_REVIEW_ELEMENT, FOLLOWUP_REVIEW_FORM, normalizeFollowUpReviewCompletion } from "./followUps.ts";
import { FRICTION_SUMMARY_ELEMENT, FRICTION_SUMMARY_FORM } from "./friction.ts";
import { assessmentHeadFromQuestion, isEscalationContextUnavailable, isStewardAgentId } from "./humanAssessment.ts";
import { attributionOf, completionActorKind, type Gate, isAuthenticated, mayCompleteTask, operatorRoles, principalOf, problemBody, taskOwnership } from "./identity.ts";
import { ISSUE_LABELLING_REVIEW_ELEMENT } from "./issueLabelling.ts";
import { withMergePolicyLock } from "./mergePolicyLock.ts";
import { RELEASE_APPROVAL_ELEMENT, releaseApprovalRejection } from "./releaseGate.ts";
import { mayAutoReplayAdjudication } from "./scopeDecision.ts";
import { serialSection, serialTx } from "./serialTx.ts";
import { TRIAGE_REVIEW_ELEMENT, TRIAGE_REVIEW_FORM } from "./triage.ts";
import { ACP_PERMISSION_ELEMENT, EMPTY_PLAN_ELEMENT, ISSUE_CLAIM_ESCALATION_ELEMENT, LOCK_DRAIN_ESCALATION_ELEMENT, PR_MERGE_APPROVAL_ELEMENT, PR_WAIT_ANSWER_ELEMENT, PR_WAIT_MERGE_ANSWER_ELEMENT, READINESS_ESCALATION_ELEMENT, READINESS_ESCALATION_PF_ELEMENT, userTasks } from "./userTasks.ts";

const now = () => new Date().toISOString();

/** Who completed an escalation user task. `agent` completions are reversible (a human may override);
 *  `human` completions are already the authority. */
export type ActorKind = "agent" | "human";

/** The completing identity: an agent (per ADR 0046) or a human operator. `id` is the audit handle
 *  (agent id / operator name). */
export interface Actor {
  kind: ActorKind;
  id: string;
  /** Issue #2024: the agent id the request DECLARED (`X-Nano-Agent-Id`). Recorded beside `id`, never
   *  in place of it, and never consulted for any decision. */
  declaredAgent?: string | null;
}

/** One escalation user-task completion, recorded for attribution + reversibility. */
export interface TaskCompletion {
  id: number;
  user_task_key: string;
  process_instance_key: string | null;
  element_id: string | null;
  actor_kind: ActorKind;
  actor_id: string;
  /** The typed form variables submitted, as JSON — the same shape a human submits. */
  variables_json: string;
  /** 1 when a human may still override this completion (agent completions). */
  reversible: number;
  /** 1 when this completion is a machine AUTO-APPLY of a prior durable adjudication (issue #806), not
   *  a first-hand submission — recorded reversible so a human can always override the replayed answer. */
  auto_applied: number;
  /** The `pr_adjudications.id` this completion replayed, when it is an auto-apply (issue #806). NULL for
   *  a first-hand submission. `revertAgentCompletion` invalidates this exact adjudication on revert so
   *  the override is not silently re-applied by the next poller pass. */
  source_adjudication_id: number | null;
  /** 1 once a human has reverted/overridden it. */
  reverted: number;
  reverted_by: string | null;
  /** The human's corrective guidance that overrides the agent answer (when supplied on revert). */
  reverted_note: string | null;
  reverted_at: string | null;
  created_at: string;
  /** Issue #2024: the declared agent id of the request that made this completion (a claim). */
  declared_agent?: string | null;
}

export const taskCompletions = (data: DataLayer) =>
  data.table<TaskCompletion>("task_completions", "id");

/** The escalation user-task `elementId`s an agent assignee may answer (the four kinds the epic
 *  migrated to `userTask` + `.form`). The agent completer refuses any other parked task, so the
 *  agent path is scoped to escalations — it can never complete an arbitrary internal user task. */
export const ESCALATION_TASK_ELEMENTS: ReadonlySet<string> = new Set([
  "feature-escalation",
  "escalation", // shared human-escalation cell (human-escalation.bpmn, ADR 0006 S4 #603/#633) — the same
  //              agent-answerable feature-escalation task, relocated into a callActivity child cell
  "plan-review-decision",
  "trial-merge-decision",
  "wait-answer", // PR review-loop escalation (convergence-loop.bpmn, U3)
  "wait-merge-answer", // PR merge-loop escalation (merge-loop.bpmn) — same native user-task path (#256)
  DELIVERY_HUMAN_ELEMENT, // delivery-graph `human` node (ADR 0005 S3) — a scheduled user task, answerable by a human OR an agent (ADR 0046)
]);

/** The `feature-blocked` operator user-task element id (feature.bpmn) — the native wait a run parks on
 *  when the agent reports a `blocked` outcome. Unlike an escalation it is NOT agent-answerable (only a
 *  human operator retires a blocked run), so it lives OUTSIDE `ESCALATION_TASK_ELEMENTS` — the agent
 *  completer (`completeEscalationAsAgent`) must never touch it — but it IS a human-completable decision
 *  on the Tasks inbox, so the HUMAN completer accepts it (issue #332 folded the bespoke
 *  `acknowledge-blocked` door onto the one canonical `complete-user-task` door). */
export const FEATURE_BLOCKED_TASK_ELEMENT = "feature-blocked";

/** The `conformance-escalation` operator user-task element id (retro.bpmn) — the native ack a retro
 *  run parks on when the spec-conformance audit finds the epic did NOT cleanly meet its spec (a
 *  reduced / not-verified slice, or an unraised deviation). Like `feature-blocked` it is a human-only
 *  acknowledgement (never agent-answerable), so it lives OUTSIDE `ESCALATION_TASK_ELEMENTS` and only
 *  the HUMAN completer accepts it (issue #216). Re-exported from the canonical
 *  `CONFORMANCE_ESCALATION_ELEMENT` (app/conformance.ts) — one source of truth, no drift surface. */
export const CONFORMANCE_ESCALATION_TASK_ELEMENT = CONFORMANCE_ESCALATION_ELEMENT;

/** The `empty-plan-escalation` operator user-task element id (plan-fanout.bpmn) — the native decision a
 *  plan-fanout run parks on when the planner emits an EMPTY plan. Like `feature-blocked` and
 *  `conformance-escalation` it is a HUMAN-only operator decision (never agent-answerable, or the fleet
 *  could silently auto-resolve the very "no work was produced" case a human must adjudicate), so it
 *  lives OUTSIDE `ESCALATION_TASK_ELEMENTS` and only the HUMAN completer accepts it (issues #623/#624).
 *  Re-exported from the canonical `EMPTY_PLAN_ELEMENT` (app/userTasks.ts) — one source of truth. */
export const EMPTY_PLAN_TASK_ELEMENT = EMPTY_PLAN_ELEMENT;

/** The readiness/preflight escalation user-task element ids (`readiness-escalation-pf` in feature.bpmn's
 *  readiness preflight + plan-fanout.bpmn's producer-capability preflight; `readiness-escalation` in
 *  readiness-gate.bpmn / wait-gate.bpmn). Like `feature-blocked`, `conformance-escalation` and
 *  `empty-plan-escalation` these are HUMAN-only decisions — an agent must never auto-answer a readiness
 *  gate (that would silently defeat the "is upstream actually ready?" adjudication the gate exists for),
 *  so they live OUTSIDE `ESCALATION_TASK_ELEMENTS` and only the HUMAN completer accepts them (issue
 *  #674). Re-exported from the canonical constants in app/userTasks.ts — one source of truth. */
export const READINESS_ESCALATION_PF_TASK_ELEMENT = READINESS_ESCALATION_PF_ELEMENT;
export const READINESS_ESCALATION_TASK_ELEMENT = READINESS_ESCALATION_ELEMENT;

/** The user-task `elementId`s a HUMAN operator may complete from the Tasks inbox via the one canonical
 *  `complete-user-task` door: every agent-answerable escalation PLUS the human-only `feature-blocked`
 *  and `conformance-escalation` acknowledgements, PLUS the advisory ACP permission prompt
 *  (`ACP_PERMISSION_ELEMENT`, issue #559) a bridged escalate-policy `session/request_permission` raises.
 *  The AGENT completer stays scoped to `ESCALATION_TASK_ELEMENTS` (none of these three), so widening the
 *  human surface never lets an agent retire a blocked run, a conformance review, or an agent-permission
 *  prompt. The permission element has no static `.form` (it is not a BPMN user task), so
 *  `validateEscalationVariables` leaves its Allow/Deny variables unenforced — the permission bridge
 *  translates them into a RESOLUTION frame (`app/agentic/permission-bridge.ts`). */
export const HUMAN_COMPLETABLE_ELEMENTS: ReadonlySet<string> = new Set([
  ...ESCALATION_TASK_ELEMENTS,
  FEATURE_BLOCKED_TASK_ELEMENT,
  CONFORMANCE_ESCALATION_TASK_ELEMENT,
  EMPTY_PLAN_TASK_ELEMENT,
  READINESS_ESCALATION_PF_TASK_ELEMENT,
  READINESS_ESCALATION_TASK_ELEMENT,
  // Human-only (issue #1318): abandoning a run whose repo-lock wait timed out is irreversible.
  LOCK_DRAIN_ESCALATION_ELEMENT,
  // Human-only (issue #1349): taking over an issue another login claimed is a human call.
  ISSUE_CLAIM_ESCALATION_ELEMENT,
  ACP_PERMISSION_ELEMENT,
  // Human-only (issue #826): never agent-answerable, so it stays OUT of ESCALATION_TASK_ELEMENTS and the
  // fleet can never auto-approve a merge.
  PR_MERGE_APPROVAL_ELEMENT,
  // Human-only acknowledgement of a friction-sweep summary (issue #1073) — informational, never
  // agent-answerable.
  FRICTION_SUMMARY_ELEMENT,
  // Human-only review of an issue-triage before-video (issue #1157) — a human must watch it.
  TRIAGE_REVIEW_ELEMENT,
  // Human-only (issue #896): approving low-confidence label proposals is exactly the call the
  // confidence gate held back from the agent, so it stays OUT of ESCALATION_TASK_ELEMENTS.
  ISSUE_LABELLING_REVIEW_ELEMENT,
  // Human-only (issue #1259): whether to spend a run on a deferred follow-up is the operator's call.
  FOLLOWUP_REVIEW_ELEMENT,
  // Human-only (issue #1511): closing an issue, or naming its remaining scope, is an operator call.
  ISSUE_OPEN_AFTER_DELIVERY_ELEMENT,
  // Human-only (issue #1359): approving a release past open deferred follow-ups is an operator call.
  RELEASE_APPROVAL_ELEMENT,
]);

/** Each escalation `elementId` → the `.form` whose contract governs its completion variables (the
 *  BPMN `zeebe:formDefinition formId`). Kept beside `ESCALATION_TASK_ELEMENTS` so the completer
 *  validates against the SAME `.form` the task inbox renders — one contract, no second field list. */
const ESCALATION_FORM_BY_ELEMENT: Readonly<Record<string, string>> = {
  "feature-escalation": "feature-escalation",
  "escalation": "feature-escalation", // shared human-escalation cell renders the SAME feature-escalation form (#603/#633)
  "plan-review-decision": "plan-review-decision",
  "trial-merge-decision": "trial-merge-decision",
  "wait-answer": "pr-escalation",
  "wait-merge-answer": "pr-escalation",
  "feature-blocked": "feature-blocked",
  [EMPTY_PLAN_TASK_ELEMENT]: "empty-plan-escalation",
  [CONFORMANCE_ESCALATION_TASK_ELEMENT]: "conformance-escalation",
  [READINESS_ESCALATION_PF_TASK_ELEMENT]: "readiness-escalation",
  [READINESS_ESCALATION_TASK_ELEMENT]: "readiness-escalation",
  [LOCK_DRAIN_ESCALATION_ELEMENT]: "lock-drain-escalation",
  [ISSUE_CLAIM_ESCALATION_ELEMENT]: "issue-claim-escalation",
  [PR_MERGE_APPROVAL_ELEMENT]: "merge-approval",
  [FRICTION_SUMMARY_ELEMENT]: FRICTION_SUMMARY_FORM,
  [TRIAGE_REVIEW_ELEMENT]: TRIAGE_REVIEW_FORM,
  [ISSUE_LABELLING_REVIEW_ELEMENT]: "issue-labelling-review",
  [FOLLOWUP_REVIEW_ELEMENT]: FOLLOWUP_REVIEW_FORM,
  [ISSUE_OPEN_AFTER_DELIVERY_ELEMENT]: "issue-open-after-delivery",
  [RELEASE_APPROVAL_ELEMENT]: "release-approval",
  // NOTE: the delivery-graph `human` node (`DELIVERY_HUMAN_ELEMENT`, ADR 0005 S3) is intentionally
  // ABSENT here. Unlike the fixed-form escalations above, ONE `delivery-human-task` element is DESIGNED
  // to render DIFFERENT forms per node (explicit → category → generic → agent-router, `app/deliveryHuman.ts`
  // `resolveHumanForm`) — the S4 runner selects one at activation; this S3 slice deploys the generic
  // form as the static default. Either way a single static required-field contract cannot fit it. Its typed-emit
  // contract is enforced instead by `bindHumanEmits` against the node's declared `emits[]` (binds are
  // validated, not stringly — Decision 3/4), so `validateEscalationVariables` leaves it unenforced
  // (returns `null`) and the completer accepts the captured form variables for the emit binder to type.
  // (Its SERVICE-node escalation TWINS — `…__esc`/`…__contract` — are different: they render a FIXED
  // form, so `escalationFormId` maps them to `ESCALATION_FORM` via `isDeliveryEscalationTwin` rather
  // than listing each per-node id here.)
};

/** The fixed `.form` linkage (a `zeebe:formDefinition formId`) that governs a fixed-form escalation
 *  kind's completion, or `undefined` for a kind with no static form (the per-node delivery-graph `human`
 *  task, which renders DIFFERENT forms per node — its `formKey` only ever comes from the engine at
 *  runtime). A delivery-graph SERVICE-node escalation TWIN (`…__esc`/`…__contract`), by contrast, ALWAYS
 *  renders the fixed {@link ESCALATION_FORM} — a strict superset of the generic form — so it DOES carry a
 *  static contract here (via {@link isDeliveryEscalationTwin}): this is what lets the canonical completers
 *  reject a present-but-invalid `decision` (continue/retry) on a retry-node escalation, while leaving the
 *  select-less generic-form twins unaffected (the form has no required fields, so they never false-reject).
 *  Exposed so the Tasks-inbox poller can denormalise a row's `form_key` from this SAME single source of
 *  truth when the raw `/v2/user-tasks/search` result omits the engine-resolved key (issue #461) — the
 *  REST gateway addresses a deployed form by value whether that value is a deploy key or an authored
 *  form id, so this id resolves the same deployed `.form` the completer validates against. */
export function escalationFormId(elementId: string): string | undefined {
  // Derive the twin's COMPILED form from its id rather than inferring one form from the shared `__esc`
  // suffix: a `wait`-gate twin (`…__esc__wait`, kind marker stamped by the compiler) renders the
  // select-less GENERIC_HUMAN_FORM (no retry path); a service-node `__esc`/`__contract` twin renders the
  // retry-capable ESCALATION_FORM. Mapping the wait twin to ESCALATION_FORM would denormalise a bogus
  // "Retry this step" onto its Tasks row (the wait process silently ignores `decision`) whenever the
  // engine omits `formKey` (PR #863 review, app/agentCompletion.ts:186).
  if (isDeliveryWaitEscalationTwin(elementId) || isDeliveryQueueEscalationTwin(elementId)) return GENERIC_HUMAN_FORM;
  return ESCALATION_FORM_BY_ELEMENT[elementId] ?? (isDeliveryEscalationTwin(elementId) ? ESCALATION_FORM : undefined);
}

/** A field's `conditional.hide` rule, parsed from the FEEL subset the `.form` files use
 *  (`=<ref> != "<value>"` / `=<ref> == "<value>"`). A required field is only enforced when it is
 *  actually shown, so an "answer only when resolution=answer" field is not demanded on the abandon
 *  path. */
interface HideRule {
  ref: string;
  op: "==" | "!=";
  value: string;
}

interface FormContract {
  /** Field keys marked `validate.required` in the `.form`. */
  required: string[];
  /** `select` field key → its allowed `values`. */
  allowed: Record<string, string[]>;
  /** Field key → its `conditional.hide` rule (only for fields whose visibility is conditional). */
  hideWhen: Record<string, HideRule>;
  /** Every answerable field, in form order — the documented answer shape (issue #989). */
  fields: ExpectedField[];
}

/** One answer field an escalation's `.form` expects, derived from the canonical `.form` (issue #989)
 *  so `listEscalations` can tell a caller exactly which `variables` to submit, with no second list. */
export interface ExpectedField {
  name: string;
  type: "string";
  /** True when the field is `validate.required` AND unconditionally shown. A conditionally-required
   *  field (e.g. `answer` only when `resolution=answer`) is `false` here; see `requiredWhen`. */
  required: boolean;
  /** For a conditionally-shown required field: the condition under which it becomes required. */
  requiredWhen?: string;
  /** The allowed values of a `select` field. */
  enum?: string[];
  description: string;
}

const formContractCache = new Map<string, FormContract>();

/** Parse the `.form` FEEL subset used by `conditional.hide` — `=<ref> (!=|==) "<value>"` — into a
 *  structured rule, or `null` for anything outside that subset (treated as "always shown", so a
 *  required field is never silently skipped by an unrecognised expression). */
function parseHide(expr: string | undefined): HideRule | null {
  if (!expr) return null;
  const m = /^=\s*([A-Za-z_$][\w$]*)\s*(==|!=)\s*"([^"]*)"\s*$/.exec(expr);
  if (!m) return null;
  const op = m[2] === "==" ? "==" : "!=";
  return { ref: m[1], op, value: m[3] };
}

/** Whether a `conditional.hide` rule hides its field given the submitted `variables`. */
function isHidden(rule: HideRule, variables: Record<string, unknown>): boolean {
  const actual = String(variables[rule.ref] ?? "");
  return rule.op === "!=" ? actual !== rule.value : actual === rule.value;
}

/** Derive a `.form`'s required-field + select allowed-value + conditional-visibility contract, cached
 *  per formId. The `.form` files (`resources/forms/*.form`, deployed via nano.app.json) are the
 *  CANONICAL contract, so this reads them rather than re-encoding the field lists — no drift surface. */
function formContract(formId: string): FormContract {
  const cached = formContractCache.get(formId);
  if (cached) return cached;
  const raw: {
    components?: {
      key?: string;
      label?: string;
      description?: string;
      validate?: { required?: boolean };
      values?: { value?: string }[];
      conditional?: { hide?: string };
    }[];
  } = JSON.parse(readFileSync(new URL(`../resources/forms/${formId}.form`, import.meta.url), "utf8"));
  const required: string[] = [];
  const allowed: Record<string, string[]> = {};
  const hideWhen: Record<string, HideRule> = {};
  const fields: ExpectedField[] = [];
  for (const c of raw.components ?? []) {
    if (!c.key) continue;
    if (c.validate?.required) required.push(c.key);
    if (c.values?.length) {
      allowed[c.key] = c.values.map((v) => v.value ?? "").filter((v) => v !== "");
    }
    const hide = parseHide(c.conditional?.hide);
    if (hide) hideWhen[c.key] = hide;
    const field: ExpectedField = {
      name: c.key,
      type: "string",
      required: c.validate?.required === true && !hide,
      description: [c.label, c.description].filter((t): t is string => typeof t === "string" && t !== "").join(" — "),
    };
    // A hidden-unless rule `x != "v"` means the field is shown (and so required) when x == "v".
    if (c.validate?.required === true && hide) {
      field.requiredWhen = `${hide.ref} ${hide.op === "!=" ? "==" : "!="} "${hide.value}"`;
    }
    if (allowed[c.key]) field.enum = allowed[c.key];
    fields.push(field);
  }
  const contract: FormContract = { required, allowed, hideWhen, fields };
  formContractCache.set(formId, contract);
  return contract;
}

/** The answer fields a deployed `.form` expects (issue #989), derived from the canonical `.form`. */
export function formExpectedFields(formId: string): ExpectedField[] {
  return formContract(formId).fields;
}

/** The answer fields an open escalation of BPMN `elementId` expects — the SAME `.form` contract
 *  {@link validateEscalationVariables} enforces, so the listing and the completer cannot disagree.
 *  Empty when the element has no linked form contract (nothing is enforced). */
export function escalationExpectedFields(elementId: string, formKey?: string | null): ExpectedField[] {
  const formId = escalationFormId(elementId);
  if (formId) return formExpectedFields(formId);
  // A per-node form (the delivery `human` step) carries its resolved form id on the row; describe it
  // when it is one of this app's deployed `.form`s, otherwise there is no static contract to offer.
  if (formKey && /^[a-z0-9-]+$/.test(formKey)) {
    try {
      return formExpectedFields(formKey);
    } catch {
      return [];
    }
  }
  return [];
}

/** Validate completion `variables` against the escalation's `.form` contract (required fields present
 *  + `select` values within the allowed set), so a completion can never resume the process with a
 *  missing/invalid decision (e.g. a `wait-answer` with no `answer`, or a `trial-merge-decision` with
 *  an `action` outside proceed/rebase/abandon). A conditionally-shown required field is only enforced
 *  when its `conditional.hide` rule leaves it visible — so a `feature-escalation` with
 *  `resolution="answer"` demands a non-blank `answer` (re-dispatch guidance), but the `abandon` path,
 *  which hides `answer`, does not. Returns a human-readable reason on violation, or `null` when the
 *  variables satisfy the contract. Derived from the canonical `.form` — the same contract the task
 *  inbox renders — so both the agent and human completers reject invalid input the exact same way,
 *  with one implementation. An element with no linked form contract is not enforced. */
export function validateEscalationVariables(
  elementId: string,
  variables: Record<string, unknown>,
): string | null {
  const formId = escalationFormId(elementId);
  if (!formId) return null;
  const { required, allowed, hideWhen } = formContract(formId);
  for (const key of required) {
    const hide = hideWhen[key];
    if (hide && isHidden(hide, variables)) continue;
    const v = variables[key];
    if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) {
      return `${elementId}: "${key}" is required`;
    }
  }
  for (const [key, values] of Object.entries(allowed)) {
    const v = variables[key];
    if (v !== undefined && v !== null && !values.includes(String(v))) {
      return `${elementId}: "${key}" must be one of ${values.join(", ")}`;
    }
  }
  return null;
}

/** Snapshot the REAL option values an escalation's deployed `.form` offers (the union of every `select`
 *  field's allowed `values`), read from the canonical form contract host-side. The escalation-steward
 *  record step persists THIS — never the deciding agent's self-reported `options` array, which the agent
 *  may omit or misstate (issue #889 review) — so the reviewable record shows the choices that were
 *  genuinely on offer. Returns `null` when the element has no linked form (nothing to snapshot). */
export function snapshotEscalationFormOptions(elementId: string): string[] | null {
  const formId = escalationFormId(elementId);
  if (!formId) return null;
  return optionUnionForForm(formId);
}

/** The SELECT-field KEYS a fixed-form escalation's deployed `.form` carries (e.g. `["action"]` for
 *  `trial-merge-decision`, `["directive"]` for `plan-review-decision`), read from the SAME canonical
 *  form contract the completer validates against — one derivation, no second field list. The
 *  escalation-steward record step uses this to scope its destructive-option guard to the field the
 *  task's ACTUAL form submits, so a foreign recognized key (a `resolution` on a `trial-merge-decision`,
 *  whose own select is `action`) can never shadow the real destructive choice (issue #889 review).
 *  Returns `null` when the element has no linked form (nothing to scope to — the caller falls back to
 *  its conservative recognized-key sweep). Never throws on an unreadable form (yields `null`). */
export function escalationFormSelectKeys(elementId: string): string[] | null {
  const formId = escalationFormId(elementId);
  if (!formId) return null;
  let contract: FormContract;
  try {
    contract = formContract(formId);
  } catch {
    return null;
  }
  return Object.keys(contract.allowed);
}

/** The union of every `select` field's allowed option values in a deployed `.form`, or `null` when the
 *  form id is blank/unreadable (a missing or non-`.form` key never throws — see the try/catch). Shared
 *  by {@link snapshotEscalationFormOptions} (fixed-form escalations, keyed off the element) and
 *  {@link snapshotUserTaskFormOptions} (keyed off the engine-resolved `form_key`). */
function optionUnionForForm(formId: string): string[] | null {
  let contract: FormContract;
  try {
    contract = formContract(formId);
  } catch {
    // `formContract` does a `readFileSync` and THROWS on a missing/unreadable `.form` — a `form_key`
    // can be a key that doesn't name a bundled form. Treat that as "nothing to snapshot", never a throw
    // that would incident the record tick.
    return null;
  }
  const out: string[] = [];
  for (const values of Object.values(contract.allowed)) {
    for (const v of values) if (!out.includes(v)) out.push(v);
  }
  return out;
}

/** Snapshot the REAL option values a parked user task's deployed form offers, resolving the form from
 *  the engine-reported `formKey` FIRST and falling back to the element's static form linkage — the SAME
 *  precedence the Tasks grid denormalises with (`app/service.ts`), so there is one derivation. This is
 *  what the escalation-steward record step persists for a DELIVERY-GRAPH human task, whose element id is
 *  dynamic (`delivery-human-task__<node>`) and so has NO static `escalationFormId` mapping — snapshotting
 *  off `element_id` alone would record `NULL` options for exactly those tasks (issue #889 review). Reads
 *  the `formKey` safely (a key that doesn't name a bundled `.form` yields `null`, never a throw).
 *  Returns `null` when neither source resolves a readable form. */
export function snapshotUserTaskFormOptions(
  formKey: string | null | undefined,
  elementId: string | null | undefined,
): string[] | null {
  const engineKey = typeof formKey === "string" ? formKey.trim() : "";
  if (engineKey) {
    const fromKey = optionUnionForForm(engineKey);
    if (fromKey != null) return fromKey;
  }
  if (elementId) {
    const formId = escalationFormId(elementId);
    if (formId) return optionUnionForForm(formId);
  }
  return null;
}

/** The canonical attributed completer. Records an attribution row in `task_completions` and THEN
 *  completes the user task with the exact typed `variables` — so the ledger row can never be lost by a
 *  resume that fires before the write. If the engine completion throws (a failed/rejected completion,
 *  or a lost race), the just-written row is rolled back so the ledger never claims a completion that
 *  did not happen, and the error is re-raised so the caller can retry. Returns the new completion id.
 *  This is the ONE host-side implementation of "complete an escalation user task"; the agent path, the
 *  human out-of-band answer path, AND the auto-apply replay all route through it.
 *
 *  Reversibility of the recorded row: a FIRST-HAND completion is reversible IFF the actor is an agent —
 *  a human's first-hand answer is the authority and is NOT reversible. `opts.autoApplied` OVERRIDES
 *  that: an auto-applied REPLAY of a prior durable adjudication (issue #806) is ALWAYS recorded
 *  reversible (and flagged `auto_applied`) even when it preserves a prior HUMAN adjudicator's
 *  attribution, so a machine re-application is never an unchallengeable human authority and an operator
 *  may override it. `opts.sourceAdjudicationId` links such a replay back to the adjudication it
 *  re-applied (persisted only when `autoApplied`) so a later revert can invalidate it. Callers must
 *  therefore NOT infer irreversibility from a `human` attribution alone — check `auto_applied`. */
/** Process-owned variables no completer (human UI, d8ctl, or agent) may supply on a user-task
 *  completion (Copilot review of #1109). They carry scope-decision provenance and the completion's own
 *  identity, which the PROCESS and this door derive — a completion that set e.g. `scopePending: false`
 *  plus `scopeAnsweredBy: "operator"` could otherwise forge an operator scope ruling. Rejected at the
 *  ONE canonical completion door so every completer path is covered. */
export const RESERVED_COMPLETION_VARIABLES: readonly string[] = [
  "scopePending",
  "scopeAnswer",
  "scopeAnsweredBy",
  "scopeRulings",
  "scopeAdvisories",
  "nextScopeRulings",
  // The binding operator design-rulings brief (issue #1870) is derived from durable answered escalations;
  // no completion may forge or clear it.
  "designRulingsBrief",
  "scopeFixRound",
  "answeredBy",
  "completedUserTaskKey",
  "completedCompletionId",
  // The parked escalation's question is process-owned: the merge loop binds a recovery acknowledgment to
  // it, so a completion of another task must not be able to spoof it (review r4999426263).
  "question",
  // Merge-policy inputs: an answer must not flip the merge gate (e.g. `autoMerge: false` letting an
  // uncertain scope verdict skip human approval while the durable merge policy still merges).
  "autoMerge",
  "convergeOnly",
  "humanApproval",
  // Escalation ownership (issue #1189): seeded at submit and read to authorize later answers, so a
  // completion must not be able to rewrite who may answer the run's subsequent escalations.
  "submittedBy",
  "escalationAssignee",
  "escalationCandidateGroup",
];

/** The reserved process-owned keys present on a completion payload (empty when clean). */
export function reservedCompletionKeys(variables: Record<string, unknown> | null | undefined): string[] {
  if (!variables) return [];
  return RESERVED_COMPLETION_VARIABLES.filter((k) => Object.hasOwn(variables, k));
}

/** Thrown by {@link completeUserTaskAttributed} when the caller's liveness fence has expired. */
export class CompletionFenceLostError extends Error {
  constructor() {
    super("completion fence lost: the caller's deadline expired before the completion");
    this.name = "CompletionFenceLostError";
  }
}

export async function completeUserTaskAttributed(
  data: DataLayer,
  engine: EngineClient,
  target: {
    userTaskKey: string;
    processInstanceKey?: string | null;
    elementId?: string | null;
    variables: Record<string, unknown>;
  },
  actor: Actor,
  opts?: { autoApplied?: boolean; sourceAdjudicationId?: number; live?: () => boolean },
): Promise<{ completionId: number }> {
  // Normalize + validate the attribution keys upfront so the ledger can never record a row with
  // blank attribution or whitespace-mismatched keys.
  const userTaskKey = target.userTaskKey.trim();
  if (!userTaskKey) throw new Error("userTaskKey is required");
  const actorId = actor.id.trim();
  if (!actorId) throw new Error("actor id is required");
  const reserved = reservedCompletionKeys(target.variables);
  if (reserved.length > 0) throw new Error(`completion may not set process-owned variable(s): ${reserved.join(", ")}`);

  // An AUTO-APPLIED replay of a prior durable adjudication (issue #806) is always human-overridable,
  // regardless of the original actor kind — a machine re-application must never be an unchallengeable
  // authority, so it is recorded `reversible` (and marked `auto_applied`) even when attributed to a
  // prior HUMAN adjudicator.
  const autoApplied = opts?.autoApplied === true;
  const reversible = autoApplied || actor.kind === "agent";
  // Liveness fence (issue #1479 review): a caller whose bounded wait has already expired (the poller's
  // per-task enrichment deadline) must not write the ledger or complete the engine task late.
  const live = opts?.live ?? (() => true);
  if (!live()) throw new CompletionFenceLostError();
  // Queued through the process-wide serial queue BEFORE the engine resume (#1809 review): the insert
  // autocommits and can never join (and be rolled back with) another handler's suspended `serialTx`
  // transaction, so the resumed token's `completedCompletionId` always names a COMMITTED ledger row.
  const id = await serialSection(() => {
    // Re-check liveness INSIDE the queue (#1809 review): the wait behind another transaction can
    // outlast the fence, so a lost poller must not write the ledger or resume the engine late.
    if (!live()) throw new CompletionFenceLostError();
    return taskCompletions(data).insert({
    user_task_key: userTaskKey,
    process_instance_key: target.processInstanceKey ?? null,
    element_id: target.elementId ?? null,
    actor_kind: actor.kind,
    actor_id: actorId,
    variables_json: JSON.stringify(target.variables ?? {}),
    reversible: reversible ? 1 : 0,
    auto_applied: autoApplied ? 1 : 0,
    // Link an auto-apply back to the durable adjudication it replayed (issue #806) so a later revert can
    // invalidate it. NULL for a first-hand submission; ignored (NULL) unless this is an auto-apply.
    source_adjudication_id: autoApplied ? (opts?.sourceAdjudicationId ?? null) : null,
    reverted: 0,
    reverted_by: null,
    reverted_note: null,
    reverted_at: null,
    created_at: now(),
    declared_agent: actor.declaredAgent ?? null,
  });
  });
  const completionId = Number(id);
  // A follow-up review completion always carries all three decision lists (issue #1259 review): an
  // omitted list must not inherit the start's Dispatch seed.
  const completionVariables = target.elementId === FOLLOWUP_REVIEW_ELEMENT ? normalizeFollowUpReviewCompletion(target.variables) : target.variables;
  // Merge-approval approve: serialize the engine completion + projection stamp against gated adoption
  // on the same loop (PR #950 review) so a concurrent adopter's stale `1` can never land after our `0`.
  const approvingMerge = target.elementId === PR_MERGE_APPROVAL_ELEMENT && target.variables.mergeDecision === "approve";
  const lockKey = approvingMerge ? target.processInstanceKey?.trim() : undefined;
  const resume = async (): Promise<void> => {
  try {
    // Re-check after the ledger insert: the deadline may expire while the insert is in flight. Throwing
    // here takes the rollback path below, so the ledger never keeps a row for a completion not made.
    if (!live()) throw new CompletionFenceLostError();
    // Carry the completed user-task's identity forward on the resumed token (Copilot review of #806).
    // `pr.answer-escalation` (record-answer) reconciles the durable adjudication AFTER this completion
    // resumes the token; a convergence-loop instance is REUSED across rounds, so correlating the
    // winning completion by process-instance + answer alone is ambiguous — an older round's completion,
    // or a delayed higher-id same-answer row, can share both. Stamping the exact `userTaskKey` here lets
    // that step require an EXACT ledger match against THIS wait-answer's completion (and fail open to a
    // null adjudicator when the identity is absent) rather than attribute to an unrelated row. Reserved,
    // additive keys — consumed only by record-answer; every other escalation flow simply never reads them.
    // Injected only into the resumed token's variables, NOT the ledger row's `variables_json` above, so
    // the recorded completion payload (and the answer correlation over it) is unchanged.
    //
    // Also stamp the EXACT ledger id of THIS completion (`completedCompletionId`). The engine resumes
    // the token with exactly ONE completion's variables — the winner's — so its ledger id uniquely
    // identifies the winning racer even when both racers submitted the IDENTICAL answer (answer
    // correlation alone cannot separate two same-answer rows on the same `user_task_key`; the higher-id
    // one may be the loser — Copilot review of #806). record-answer selects that exact row by id.
    await engine.completeUserTask(userTaskKey, { ...completionVariables, completedUserTaskKey: userTaskKey, completedCompletionId: completionId });
  } catch (err) {
    // The completion did not take — roll the attribution row back so the ledger reflects only
    // completions that actually happened, and let the caller retry. The rollback is best-effort:
    // if the delete itself throws, the engine failure remains the primary signal we re-raise.
    // Guarded on `reverted = 0`: an operator may revert this attribution while the engine call is in
    // flight, and that reverted row is the operator's veto (review r4991208087) — deleting it would let
    // a later reconcile re-attribute and replay the acknowledgement. One atomic statement, no
    // read-then-delete window.
    // Queued through the SAME serial queue as the insert (#1809 review): an autocommitted DELETE issued
    // while another handler's `serialTx` is open would join that transaction, and its rollback would
    // RESTORE the rejected row — leaving the ledger claiming a completion the engine never took.
    try {
      await serialSection(() => data.open().exec(`DELETE FROM "task_completions" WHERE "id" = ? AND "reverted" = 0`, [completionId]));
    } catch {
      // swallow — never let a rollback failure mask the original engine error
    }
    throw err;
  }
  // Merge-policy projection (issue #947): a human APPROVE at the convergence loop's `merge-approval`
  // task clears the loop's `humanApproval` variable via the task's output mapping — mirror that
  // decision onto the durable row column `/status` reads, so the projection lifts the
  // `human-approval` blocker the moment approval lands instead of reporting a stale block until
  // `startMerge` re-stamps. Best-effort (the engine resume above already succeeded — a projection
  // miss only leaves the row reading blocked until the merge hand-off, never blocks the merge) and
  // ownership-guarded on the instance the task parked on, so a completion replayed against a stale
  // instance can never clear a SUCCESSOR run's gate after a reopen re-pointed `process_key`.
  if (approvingMerge) {
    await stampMergeApprovalProjection(data, target.processInstanceKey);
  }
  };
  if (lockKey) await withMergePolicyLock(lockKey, resume);
  else await resume();
  return { completionId };
}

/** Mirror a `merge-approval` approve onto the durable `/status` merge-policy projection
 *  (`merge_human_approval = 0` — decided-and-approved; 132_pull_requests_merge_policy.sql). The
 *  stamp is keyed by the OWNING instance: the row is only updated while its `process_key` still
 *  names the instance the completed task parked on, so a late/stray completion against an
 *  already-replaced run is a no-op. Best-effort and never throws — the engine-side completion is
 *  the authority; this column only feeds the read projection. */
async function stampMergeApprovalProjection(data: DataLayer, processInstanceKey: string | null | undefined): Promise<void> {
  const key = processInstanceKey?.trim();
  if (!key) return;
  try {
    // ONE guarded UPDATE (PR #950 review): the ownership check and the stamp are a single atomic
    // statement, so a reopen that re-points `process_key` between a lookup and a write can never let
    // the PREVIOUS run's approval clear its successor's gate (no read-then-write window).
    await data.open().exec(`UPDATE "pull_requests" SET "merge_human_approval" = 0 WHERE "process_key" = ?`, [key]);
  } catch {
    // swallow — a projection miss never masks a completion the engine has already resumed
  }
}

/** The newest recorded completion for a user-task key, or undefined. */
export async function latestCompletion(
  data: DataLayer,
  userTaskKey: string,
): Promise<TaskCompletion | undefined> {
  const rows = await taskCompletions(data).find({ user_task_key: userTaskKey });
  let newest: TaskCompletion | undefined;
  for (const row of rows) {
    if (!newest || row.id > newest.id) newest = row;
  }
  return newest;
}

/** The newest NON-reverted completion an AGENT recorded for a user-task key under a specific
 *  `agentId`, or undefined. The escalation-steward record step uses this to make its
 *  completion→record pair idempotent across a service-job retry (issue #889 review): the engine
 *  completion lands first, then the record worker finalises the claim row — if that finalise fails
 *  transiently, the retry finds the user task already COMPLETED (the attributed door reports "no open
 *  completable task") and must NOT degrade the already-applied decision to a false `abstained`.
 *  Detecting the prior agent-attributed row lets the retry recover the original submitted variables
 *  and finalise the SAME decision instead. Reverted rows are excluded: a human overrode that
 *  completion, so it is not a live applied decision to recover. */
export async function priorAgentCompletion(
  data: DataLayer,
  userTaskKey: string,
  agentId: string,
): Promise<TaskCompletion | undefined> {
  const rows = await taskCompletions(data).find({ user_task_key: userTaskKey });
  let newest: TaskCompletion | undefined;
  for (const row of rows) {
    if (row.actor_kind !== "agent" || row.actor_id !== agentId) continue;
    if (row.reverted === 1) continue;
    if (!newest || row.id > newest.id) newest = row;
  }
  return newest;
}

export interface AgentCompleteResult {
  ok: boolean;
  reason?: string;
  completionId?: number;
  userTaskKey?: string;
  elementId?: string;
  /** Issue #1189: the verified caller is not the task's assignee, a candidate, or an operator. */
  forbidden?: { status: 403; body: Record<string, unknown> };
}

/** Resolve a parked escalation user task by key: return its `elementId` if it is one of the `allowed`
 *  completable tasks, or a failure reason otherwise. Shared by the agent and human completers so both
 *  refuse a non-completable / missing target the exact same way (a key with no matching open task is a
 *  404-style no-op). The AGENT completer passes the default `ESCALATION_TASK_ELEMENTS`; the HUMAN
 *  completer passes the wider `HUMAN_COMPLETABLE_ELEMENTS` (which also admits `feature-blocked`).
 *  Queries `openUserTasks` (lifecycle-state `CREATED` only), NOT `searchUserTasks` (which returns
 *  tasks in ANY state) — a looping instance keeps COMPLETED/CANCELED tasks whose key could otherwise
 *  match and drive a doomed re-completion (a thrown 5xx) instead of the intended 404-style no-op.
 *
 *  When the CALLER already knows the task's owning `processInstanceKey` (the convergence poller does —
 *  it just discovered the task in its sweep), pass it so the resolve scans that ONE instance instead of
 *  every open user task engine-wide. The auto-apply resume runs this once per already-adjudicated PR in
 *  a single poll pass, so an unfiltered global scan there is O(N²) work/REST load across the fleet
 *  (Copilot review of #806); a `processInstanceKey`-filtered scan makes it O(N). The filter never
 *  changes the outcome — the task lives in exactly that instance. Resolution is three-tiered (#1194):
 *  (1) an explicit `processInstanceKey` scopes the scan, and a miss there is final (no fallback);
 *  (2) a bare-key caller is scoped via the projected `user_tasks.process_key`; (3) only when the task
 *  is not projected does it fall back to the last-resort engine-wide scan. */
/** Is `userTaskKey` still an OPEN completable escalation task in the engine? Used to verify that a
 *  ledger row really means the engine completion landed (the ledger row is written BEFORE
 *  `engine.completeUserTask`, so a crash in between leaves a row for a still-open task). */
export async function isEscalationTaskOpen(data: DataLayer, engine: EngineClient, userTaskKey: string, processInstanceKey?: string | null): Promise<boolean> {
  return (await resolveEscalationTask(data, engine, userTaskKey, ESCALATION_TASK_ELEMENTS, processInstanceKey ?? undefined)).ok;
}

/** Positive proof that the engine COMPLETED a user task (not canceled/failed, not merely gone): the task
 *  is reported in the `COMPLETED` lifecycle state. A canceled run's task is `CANCELED` (or absent), so a
 *  recovery path that must prove its own completion landed can never mistake a cancel for success.
 *  Read failures propagate (fail closed: the caller retries). */
export async function isEscalationTaskCompleted(engine: EngineClient, userTaskKey: string, processInstanceKey?: string | null): Promise<boolean> {
  const pik = processInstanceKey?.trim();
  const tasks = await engine.searchUserTasks({ ...(pik ? { processInstanceKey: pik } : {}), state: "COMPLETED" });
  return tasks.some((t) => t.userTaskKey === userTaskKey);
}

/** Positive proof that the engine CANCELED a user task (its run was torn down). Paired with
 *  `isEscalationTaskCompleted`: a task reported in NEITHER terminal state is INCONCLUSIVE (task reads
 *  are eventually consistent), never "canceled". Read failures propagate. */
export async function isEscalationTaskCanceled(engine: EngineClient, userTaskKey: string, processInstanceKey?: string | null): Promise<boolean> {
  const pik = processInstanceKey?.trim();
  const tasks = await engine.searchUserTasks({ ...(pik ? { processInstanceKey: pik } : {}), state: "CANCELED" });
  return tasks.some((t) => t.userTaskKey === userTaskKey);
}

/** Re-drive the engine completion for an EXISTING ledger row, keeping the row (never deleting it on an
 *  inconclusive read). The engine command is authoritative: it succeeds (the task really was open) or
 *  throws (e.g. it already completed — the caller's job retries and recovers from the row). */
export async function recompleteFromLedger(engine: EngineClient, row: TaskCompletion): Promise<void> {
  let vars: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.variables_json);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) vars = { ...parsed };
  } catch {
    throw new Error(`ledger row ${row.id} has malformed variables_json — cannot re-drive its completion`);
  }
  await engine.completeUserTask(row.user_task_key, { ...vars, completedUserTaskKey: row.user_task_key, completedCompletionId: row.id });
}

async function resolveEscalationTask(
  data: DataLayer,
  engine: EngineClient,
  userTaskKey: string,
  allowed: ReadonlySet<string> = ESCALATION_TASK_ELEMENTS,
  processInstanceKey?: string,
): Promise<{ ok: true; elementId: string; processInstanceKey: string | null; variables: Record<string, unknown> } | { ok: false; reason: string }> {
  // Issue #1194: an UNFILTERED `openUserTasks()` returns only the engine's first search page (100), so
  // on an engine carrying >100 unrelated open user tasks a newer escalation is never found and a bare-key
  // door 404s. Never rely on the unscoped scan when the owning instance is knowable: a bare-key caller's
  // task is resolved through the poller's `user_tasks` read model, whose `process_key` is the task's own
  // process instance — so the scan is instance-scoped (bounded, one page is plenty). The global scan is
  // only the last-resort fallback for a task the read model has not projected yet.
  const scopes: string[] = [];
  const explicit = processInstanceKey?.trim();
  if (explicit) scopes.push(explicit);
  else {
    const projected = (await projectedTaskInstance(data, userTaskKey))?.trim();
    if (projected) scopes.push(projected);
  }
  let match: Awaited<ReturnType<EngineClient["openUserTasks"]>>[number] | undefined;
  for (const pik of scopes) {
    match = (await engine.openUserTasks({ processInstanceKey: pik })).find((t) => t.userTaskKey === userTaskKey);
    if (match) break;
  }
  if (!match && !explicit) match = (await engine.openUserTasks()).find((t) => t.userTaskKey === userTaskKey);
  if (!match) return { ok: false, reason: "no open completable task" };
  if (!match.elementId || !isCompletableElement(match.elementId, allowed)) {
    return { ok: false, reason: "not a completable task" };
  }
  // Issue #1916: a shared-cell delivery-human task is routed to its graph node through the ONE lookup —
  // when that node (or its calling graph instance) cannot be resolved, refuse rather than guess a node.
  if (match.elementId === DELIVERY_HUMAN_ELEMENT) {
    const node = await resolveDeliveryHumanTask(engine, { elementId: match.elementId, processInstanceKey: match.processInstanceKey ?? null });
    if (node !== null && !node.ok) return { ok: false, reason: `unresolved delivery-human node: ${node.reason}` };
  }
  return { ok: true, elementId: match.elementId, processInstanceKey: match.processInstanceKey ?? null, variables: match.variables ?? {} };
}

/** The task-ownership variables the completion gate reads (issue #1189). */
const OWNERSHIP_VARIABLES = ["escalationAssignee", "escalationCandidateGroup"] as const;

/** Issue #1944: the ONE completion gate the three answer doors share. An engine's user-task search need
 *  not carry the task's variables (`variables` is optional on `UserTaskSummary`, and the WASM engine
 *  omits it), so the ownership the gate checks would read as absent and refuse the task's own assignee.
 *  For an authenticated caller, fill any missing ownership variable from the owning instance's root
 *  scope, where the escalation process receives it.
 *  - An operator passes BEFORE any lookup: `mayCompleteTask` grants operators regardless of ownership,
 *    so a failing variable read must not block them.
 *  - Absent (pre-#1189) ownership falls back to `operators`, but UNREADABLE ownership (a truncated
 *    value) is refused: defaulting it would admit an `operators`-group member the real value refuses. */
async function taskCompletionGate(
  engine: EngineClient,
  caller: Caller | undefined,
  resolved: { variables: Record<string, unknown>; processInstanceKey: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<Gate> {
  // Anonymous callers pass regardless (auth disabled); operators pass regardless of ownership.
  if (!isAuthenticated(caller) || callerHasRole(caller, operatorRoles(env))) return mayCompleteTask(caller, {}, env);
  const { variables, processInstanceKey } = resolved;
  const missing = OWNERSHIP_VARIABLES.filter((n) => !(n in variables));
  const filled: Record<string, unknown> = { ...variables };
  if (processInstanceKey) {
    for (const name of missing) {
      const row = (await engine.searchVariables({ processInstanceKey, scopeKey: processInstanceKey, name }))[0];
      if (!row) continue;
      if (row.isTruncated) {
        return { ok: false, status: 403, body: problemBody(403, `Insufficient permissions to perform operation 'UPDATE_USER_TASK' on resource 'PROCESS_DEFINITION': task ownership (${name}) is unreadable`) };
      }
      try {
        filled[name] = JSON.parse(row.value);
      } catch {
        filled[name] = row.value;
      }
    }
  }
  return mayCompleteTask(caller, taskOwnership(filled), env);
}

/** The owning process instance the poller projected for a user task (`user_tasks.process_key`), or
 *  undefined when the task is not projected (or the read model is unavailable — fail open to the scan). */
async function projectedTaskInstance(data: DataLayer, userTaskKey: string): Promise<string | null | undefined> {
  try {
    return (await userTasks(data).get(userTaskKey))?.process_key;
  } catch {
    return undefined;
  }
}

/** Whether an open task's `elementId` is completable through the given `allowed` surface. Exact-set
 *  membership PLUS the delivery-human convention: any surface that admits the bare `DELIVERY_HUMAN_ELEMENT`
 *  (both `ESCALATION_TASK_ELEMENTS` and `HUMAN_COMPLETABLE_ELEMENTS` do) also admits the per-node inlined
 *  human tasks and their bounded-timeout escalation twins (`delivery-human-task__<el>[__esc]`) the S4
 *  compiler emits — matched through the single-source-of-truth `isDeliveryHumanElement` predicate so the
 *  routing can never drift from the compiler's id form (a human node is answerable by a human OR an
 *  agent, ADR 0046). */
function isCompletableElement(elementId: string, allowed: ReadonlySet<string>): boolean {
  if (allowed.has(elementId)) return true;
  return allowed.has(DELIVERY_HUMAN_ELEMENT) && isDeliveryHumanElement(elementId);
}

/** A PR escalation parked on a HUMAN assessment of a Copilot "Needs a closer look" verdict (issue
 *  #1037) is human-only: an agent, the escalation steward, or an auto-applied adjudication replay must
 *  never answer it (the verdict asks for a human; a machine "accept" would launder it). Recognised off
 *  the projected task question through the ONE `assessmentHeadFromQuestion` rule the question writer
 *  shares. Returns a refusal reason, or null when the task may be completed automatically. */
async function refuseAutomatedAssessment(
  data: DataLayer,
  userTaskKey: string,
  elementId: string,
  knownQuestion?: string | null,
  stewardAssessment = false,
): Promise<string | null> {
  if (elementId !== PR_WAIT_ANSWER_ELEMENT && elementId !== PR_WAIT_MERGE_ANSWER_ELEMENT) return null;
  // Issue #1358: the escalation steward's record step (and ONLY it) may assess a closer-look gate on
  // opted-in work; the caller proves it via `stewardAssessment` + a steward agent id.
  if (stewardAssessment) return null;
  const row = await userTasks(data).get(userTaskKey);
  // Fail CLOSED while neither the task's projection nor a caller-derived question is available: an
  // unknown question may be a human-only assessment.
  const question = row ? (row.question ?? null) : knownQuestion;
  if (question === undefined || question === null) return `${elementId}: task question unavailable — refusing automated completion`;
  if (isEscalationContextUnavailable(question)) return `${elementId}: owning escalation context unavailable — refusing automated completion`;
  return assessmentHeadFromQuestion(question) !== null
    ? `${elementId}: a human assessment of a "Needs a closer look" verdict is human-only`
    : null;
}

/** Complete an escalation user task AS AN AGENT (ADR 0046). Resolves the parked task by its key,
 *  refuses anything that is not one of the migrated escalation tasks, and routes the typed form
 *  variables through the shared attributed completer with the agent's identity. Reuses the exact
 *  form contract + resume path a human uses — no parallel completion. A key with no matching open
 *  escalation task is a 404-style no-op. */
export async function completeEscalationAsAgent(
  data: DataLayer,
  engine: EngineClient,
  input: {
    userTaskKey: string;
    variables: Record<string, unknown>;
    agentId: string;
    processInstanceKey?: string | null;
    /** Issue #1358: set ONLY by the escalation steward's record step, after its closer-look policy
     *  (abstain rules, round cap, loop guard) passed. Honoured only with a steward agent id. */
    stewardAssessment?: boolean;
    /** Issue #1189: the VERIFIED caller of an HTTP door. Doors always pass it; trusted in-process
     *  callers (the steward's record step, the permission bridge) omit it. With a verified caller the
     *  task-ownership gate applies and the recorded agent id is the caller's principal, never the body's. */
    caller?: Caller;
    /** Issue #2024: the request's declared agent id, recorded only. */
    declaredAgent?: string | null;
  },
): Promise<AgentCompleteResult> {
  const userTaskKey = input.userTaskKey.trim();
  if (!userTaskKey) return { ok: false, reason: "userTaskKey is required" };
  const verified = isAuthenticated(input.caller) ? principalOf(input.caller) : null;
  const agentId = verified ?? input.agentId.trim();
  if (!agentId) return { ok: false, reason: "agentId is required" };
  // The steward flag is an in-process authority only: an HTTP caller can never claim it.
  const stewardAssessment = input.caller === undefined && input.stewardAssessment === true && isStewardAgentId(agentId);

  // When the caller already knows the task's owning process instance (the escalation-steward record
  // worker does — it holds the claim row's `process_instance_key`), scope the resolve scan to that ONE
  // instance instead of an engine-wide `openUserTasks()` per decision. A record tick finalises MANY
  // claimed tasks in one pass, so an unfiltered global scan each is O(N²) REST load (issue #889 review);
  // the instance filter makes it O(N) and never changes the outcome (the task lives in exactly that
  // instance). A bare-key caller omits it and is scoped via the projected `user_tasks.process_key`,
  // falling back to the engine-wide scan only when the task is not projected (#1194).
  const resolved = await resolveEscalationTask(data, engine, userTaskKey, ESCALATION_TASK_ELEMENTS, input.processInstanceKey ?? undefined);
  if (!resolved.ok) return resolved;
  const gate = await taskCompletionGate(engine, input.caller, resolved);
  if (!gate.ok) return { ok: false, reason: "forbidden", forbidden: { status: 403, body: gate.body } };
  const humanOnly = await refuseAutomatedAssessment(data, userTaskKey, resolved.elementId, undefined, stewardAssessment);
  if (humanOnly) return { ok: false, reason: humanOnly };

  const invalid = validateEscalationVariables(resolved.elementId, input.variables);
  if (invalid) return { ok: false, reason: invalid };

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey, processInstanceKey: resolved.processInstanceKey, elementId: resolved.elementId, variables: input.variables },
    { kind: "agent", id: agentId, declaredAgent: input.declaredAgent ?? null },
  );
  return { ok: true, completionId, userTaskKey, elementId: resolved.elementId };
}

/** Complete an escalation user task AS A HUMAN operator (issue #210). The exact twin of
 *  `completeEscalationAsAgent`, but attributed to a human: it drives the SAME canonical
 *  `completeUserTaskAttributed` with the operator's typed form variables, so the nwf UI's answer
 *  affordance resumes the process through the one implementation a human uses from the task inbox —
 *  no parallel completion path — while recording WHO answered in the `task_completions` ledger. A
 *  human completion is the authority (not reversible). A key with no matching open escalation task is
 *  a 404-style no-op. The human surface is the wider `HUMAN_COMPLETABLE_ELEMENTS`, so it also retires a
 *  `feature-blocked` acknowledgement (issue #332 folded the bespoke `acknowledge-blocked` door here). */
export async function completeEscalationAsHuman(
  data: DataLayer,
  engine: EngineClient,
  input: { userTaskKey: string; variables: Record<string, unknown>; operatorId: string; processInstanceKey?: string; caller?: Caller; declaredAgent?: string | null },
): Promise<AgentCompleteResult> {
  const userTaskKey = input.userTaskKey.trim();
  if (!userTaskKey) return { ok: false, reason: "userTaskKey is required" };
  const operatorId = input.operatorId.trim();
  if (!operatorId) return { ok: false, reason: "operatorId is required" };
  // Issue #1189: the actor kind (and so the completion policy) derives from the VERIFIED caller — a
  // machine client is recorded as an agent and held to the agent policy, never laundered as a human.
  const actorKind = completionActorKind(input.caller);

  const resolved = await resolveEscalationTask(
    data,
    engine,
    userTaskKey,
    actorKind === "agent" ? ESCALATION_TASK_ELEMENTS : HUMAN_COMPLETABLE_ELEMENTS,
    input.processInstanceKey?.trim() || undefined,
  );
  if (!resolved.ok) return resolved;

  // Issue #1189: an escalation is owned by people — the assignee (the submitter), a member of the
  // repo's candidate group, or an operator may answer it. Anonymous (auth disabled) is unchanged.
  const gate = await taskCompletionGate(engine, input.caller, resolved);
  if (!gate.ok) return { ok: false, reason: "forbidden", forbidden: { status: 403, body: gate.body } };
  if (actorKind === "agent") {
    const humanOnly = await refuseAutomatedAssessment(data, userTaskKey, resolved.elementId);
    if (humanOnly) return { ok: false, reason: humanOnly };
  }

  const invalid = validateEscalationVariables(resolved.elementId, input.variables);
  if (invalid) return { ok: false, reason: invalid };
  if (resolved.elementId === RELEASE_APPROVAL_ELEMENT) {
    const rejected = await releaseApprovalRejection(data, resolved.processInstanceKey ?? "", input.variables);
    if (rejected) return { ok: false, reason: rejected };
  }

  const { completionId } = await completeUserTaskAttributed(
    data,
    engine,
    { userTaskKey, processInstanceKey: resolved.processInstanceKey, elementId: resolved.elementId, variables: input.variables },
    // The ledger records the VERIFIED caller when authenticated; `operatorId` is only the fallback for
    // anonymous (auth disabled) or trusted internal calls.
    { kind: actorKind, id: isAuthenticated(input.caller) ? attributionOf(input.caller) : operatorId, declaredAgent: input.declaredAgent ?? null },
  );
  return { ok: true, completionId, userTaskKey, elementId: resolved.elementId };
}

/** The authorization gate for an escalation task a door is about to act on (issue #1189), applied
 *  BEFORE any side effect: the verified caller must be the assignee, a candidate, or an operator.
 *  Anonymous (auth disabled) passes without a lookup. A task that is not open passes too — the
 *  completer itself then refuses it with its usual 404-style reason. */
export async function escalationTaskGate(
  data: DataLayer,
  engine: EngineClient,
  userTaskKey: string,
  caller: Caller | undefined,
  processInstanceKey?: string | null,
  opts: { failClosed?: boolean } = {},
): Promise<AgentCompleteResult | null> {
  if (!isAuthenticated(caller)) return null;
  const resolved = await resolveEscalationTask(data, engine, userTaskKey.trim(), HUMAN_COMPLETABLE_ELEMENTS, processInstanceKey?.trim() || undefined);
  // `failClosed`: a door whose side effect the later completion refusal cannot undo (e.g. a GitHub
  // acceptance marker) must not proceed when ownership cannot be verified on the engine task.
  if (!resolved.ok) return opts.failClosed ? { ok: false, reason: resolved.reason } : null;
  const gate = await taskCompletionGate(engine, caller, resolved);
  return gate.ok ? null : { ok: false, reason: "forbidden", forbidden: { status: 403, body: gate.body } };
}

/** AUTO-APPLY a prior durable adjudication to a re-derived escalation (issue #806). The convergence
 *  poller calls this to resume an already-answered `wait-answer` with the recorded answer instead of
 *  re-parking a human — through the SAME canonical `completeUserTaskAttributed` door, so there is no
 *  parallel completion path. Unlike `completeEscalationAsHuman` it records the completion `auto_applied`
 *  (a machine replay, distinguishable from a first-hand submission in the ledger) and PRESERVES the
 *  prior adjudicator's attribution kind (`human`/`agent`), so replaying an agent-settled decision can
 *  never launder it into an irreversible human authority (Copilot review of #806). Auto-applied
 *  completions are always recorded reversible, so a human may override the replayed answer. A key with
 *  no matching open escalation task is a 404-style no-op. Pass the poller-known `processInstanceKey` so
 *  the resolve scans that one instance instead of an engine-wide `openUserTasks()` — the resume runs
 *  once per already-adjudicated PR per poll pass, so a global scan there is O(N²) (Copilot review of #806). */
/** The most times one durable adjudication may be auto-applied in one run (process instance) before the
 *  recurring question is surfaced to a human again (issue #1860). */
export const MAX_ADJUDICATION_REPLAYS_PER_RUN = 3;

export async function completeEscalationAutoApplied(
  data: DataLayer,
  engine: EngineClient,
  input: {
    userTaskKey: string;
    variables: Record<string, unknown>;
    actor: Actor;
    adjudicationId?: number;
    processInstanceKey?: string;
    /** The task's question as the caller already derived it (the poller's pre-projection resume). */
    question?: string | null;
    /** Liveness fence: once false, no ledger row is written and the engine task is not completed. */
    live?: () => boolean;
  },
): Promise<AgentCompleteResult> {
  const userTaskKey = input.userTaskKey.trim();
  if (!userTaskKey) return { ok: false, reason: "userTaskKey is required" };
  const actorId = input.actor.id.trim();
  if (!actorId) return { ok: false, reason: "actor id is required" };

  const resolved = await resolveEscalationTask(data, engine, userTaskKey, HUMAN_COMPLETABLE_ELEMENTS, input.processInstanceKey?.trim() || undefined);
  if (!resolved.ok) return resolved;
  const humanOnly = await refuseAutomatedAssessment(data, userTaskKey, resolved.elementId, input.question);
  if (humanOnly) return { ok: false, reason: humanOnly };
  // A scope escalation re-raised after a NON-operator answer is operator-only (Copilot review of #1109):
  // the classifier rejected that answer, so replaying it would only loop. Fail open to the human.
  const replayQuestion = (await userTasks(data).get(userTaskKey))?.question ?? input.question;
  if (!mayAutoReplayAdjudication(replayQuestion, input.actor.kind)) {
    return { ok: false, reason: `${resolved.elementId}: a scope escalation answered by a non-operator is not auto-replayed` };
  }

  // Bound the replay (issue #1860): one adjudication auto-applies at most MAX_ADJUDICATION_REPLAYS_PER_RUN
  // times in one run before the question goes back to a human, so no stored answer replays without limit.
  if (input.adjudicationId != null) {
    const prior = await taskCompletions(data).find({
      source_adjudication_id: input.adjudicationId,
      process_instance_key: resolved.processInstanceKey,
      auto_applied: 1,
    });
    if (prior.length >= MAX_ADJUDICATION_REPLAYS_PER_RUN) {
      return { ok: false, reason: `adjudication ${input.adjudicationId} already replayed ${prior.length} times in this run; returning to a human` };
    }
  }

  const invalid = validateEscalationVariables(resolved.elementId, input.variables);
  if (invalid) return { ok: false, reason: invalid };

  let completionId: number;
  try {
    ({ completionId } = await completeUserTaskAttributed(
      data,
      engine,
      { userTaskKey, processInstanceKey: resolved.processInstanceKey, elementId: resolved.elementId, variables: input.variables },
      { kind: input.actor.kind, id: actorId },
      { autoApplied: true, sourceAdjudicationId: input.adjudicationId, live: input.live },
    ));
  } catch (err) {
    if (err instanceof CompletionFenceLostError) return { ok: false, reason: err.message };
    throw err;
  }
  return { ok: true, completionId, userTaskKey, elementId: resolved.elementId };
}

export interface RevertResult {
  ok: boolean;
  reason?: string;
  completionId?: number;
}

/** Revert/override an AGENT escalation completion (the reversibility guarantee of ADR 0046). A human
 *  marks a reversible, not-yet-reverted agent completion reverted, recording who did it, when, and
 *  optionally the corrective guidance that overrides the agent's answer — so the agent's answer is no
 *  longer treated as authoritative and the human correction is captured. Human completions are not
 *  reversible (they are already the authority), and a completion can only be reverted once. */
export async function revertAgentCompletion(
  data: DataLayer,
  completionId: number,
  reverter: Actor,
  note?: string,
): Promise<RevertResult> {
  const row = await taskCompletions(data).get(completionId);
  if (!row) return { ok: false, reason: "no such completion" };
  if (reverter.kind !== "human") return { ok: false, reason: "only a human may revert a completion" };
  if (!row.reversible) return { ok: false, reason: "completion is not reversible" };
  if (row.reverted) return { ok: false, reason: "completion already reverted" };
  const reverterId = reverter.id.trim();
  if (!reverterId) return { ok: false, reason: "reverter id is required" };

  const correction = typeof note === "string" ? note.trim() : "";
  // TOMBSTONE the durable adjudication(s) this completion produced AND flip the ledger `reverted` flag
  // in ONE transaction (issue #806 review — atomicity). These are two writes; committing them
  // atomically is what makes the revert safe against BOTH a crash mid-revert AND a concurrent revive:
  //   • Retry-safety: if either write throws, the whole transaction rolls back, so a retry sees an
  //     un-reverted, un-tombstoned row and re-runs cleanly — it never trips the `row.reverted` guard
  //     above with a still-live adjudication (an unrecoverable override).
  //   • Revive-race safety: `record-answer` is at-least-once, so a redelivered `record-answer` for this
  //     completion can run concurrently with this revert. Were the tombstone and the `reverted` flip
  //     SEPARATE writes, that redelivery could observe the intermediate state (`invalidated_at` set but
  //     `reverted` still 0), enter {@link reviveTombstonedDecision}, and clear the operator's tombstone —
  //     resurrecting the reverted decision. Inside a transaction the intermediate state is never visible
  //     to another connection: the concurrent revive observes EITHER neither write (adjudication live →
  //     not revivable) OR both (`reverted = 1` → its revive guard fails). Marking the ledger reverted
  //     alone would NOT stop the replay — the convergence poller matches the unchanged `pr_adjudications`
  //     row and re-applies the overridden answer on the next derived task, silently undoing this revert.
  //
  // Two disjoint links must be severed, and each no-ops when inapplicable:
  //   • auto-applied replay — this completion replayed an EXISTING decision (`auto_applied=1`,
  //     `source_adjudication_id` set); invalidate that decision by id.
  //   • first-hand agent answer — this completion is the agent's own answer to a `wait-answer`
  //     (`auto_applied=0`, no `source_adjudication_id`) that RECORDED a decision linked back by
  //     `source_completion_id`; invalidate by completion id. Without this the reverted first-hand
  //     answer stays live and the poller re-auto-applies it.
  //
  // The by-completion tombstone covers the record-THEN-revert ordering (the decision row already
  // exists, so the tombstone finds and invalidates it). The MIRROR ordering — a revert that lands
  // BEFORE the downstream `record-answer` job has inserted the row — is closed on the WRITE side:
  // `recordAdjudication`/`healBlankProvenance` fence their INSERT/UPDATE on the source completion NOT
  // being reverted ({@link notRevertedGuard}), so once we commit `reverted` below a late record-answer
  // affects zero rows and cannot create a live decision linked to this reverted completion (issue #806
  // review, Copilot). SQLite serialises the two writes, so whichever commits first the other observes.
  // The `row.reverted` guard above is a READ from before this transaction, so it cannot serialise two
  // concurrent reverts of the SAME completion: both snapshots observe `reverted = 0`, both pass the
  // guard, and a blind `update(completionId, …)` would let the SECOND commit overwrite the FIRST's
  // `reverted_by`/`reverted_note`/`reverted_at`, laundering the audit trail and violating the documented
  // "a completion can only be reverted once" invariant (issue #806 review, Copilot). Fence the ledger
  // flip on `reverted = 0` inside the transaction so exactly one revert wins: SQLite serialises the two
  // transactions, so the loser's guarded UPDATE changes ZERO rows. On that zero-row loss we throw to roll
  // back the WHOLE transaction — including this revert's tombstones — leaving the winner's revert and its
  // tombstones as the sole durable state, and report the loss as the same idempotent `already reverted`.
  const src = data.open();
  const alreadyReverted = Symbol("already-reverted");
  try {
    await serialTx(src, async (t: GatewayDataSource) => {
      if (row.auto_applied && row.source_adjudication_id != null) {
        await invalidateAdjudication(data, row.source_adjudication_id, t, completionId);
      }
      await invalidateAdjudicationByCompletion(data, completionId, t);
      const res = await t.exec(
        `UPDATE "task_completions" SET "reverted" = 1, "reverted_by" = ?, "reverted_note" = ?, "reverted_at" = ? WHERE "id" = ? AND "reverted" = 0`,
        [reverterId, correction || null, now(), completionId],
      );
      if (res.changed === 0) throw alreadyReverted;
    });
  } catch (err) {
    if (err === alreadyReverted) return { ok: false, reason: "completion already reverted" };
    throw err;
  }
  return { ok: true, completionId };
}
