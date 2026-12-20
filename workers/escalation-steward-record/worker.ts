// pr.escalation-steward-record — the steward tick's final step (issue #889). Takes the
// `senior:escalation-steward` agent's per-escalation decisions and, for each:
//   • ABSTAIN  → records an `abstained` row (the escalation is left for a human);
//   • RESOLVE  → submits the chosen variables through the ONE canonical attributed door
//     (`completeEscalationAsAgent`, app/agentCompletion.ts) — which resolves the open task against
//     `ESCALATION_TASK_ELEMENTS`, validates its real form contract, and completes it with AGENT
//     attribution (never a human decision, ADR 0046) — and records a `resolved` row.
//
// Host-side guards run BEFORE any submission, so a mis-prompted or hallucinating agent can never
// force one (fail-closed — every malformed/unsafe decision degrades to `abstained`, never throws,
// so one bad entry can never incident the record task and wedge the steward's overlap guard):
//   • the CLAIM/OWNERSHIP fence — this steward instance must hold a live claim for the key, so a
//     hallucinated key can never complete an unclaimed (or another run's) task;
//   • the destructive/irreversible-option guard (`isDestructiveOption`) — derived from the decision's
//     OWN selected value (`choice`, else the well-known form fields in `variables`), never trusted
//     from an optional auxiliary field alone; an `abandon`/`force-merge`/credential choice is recorded
//     `abstained`, never submitted;
//   • the loop guard (`loopGuardTripped`) — a subject already auto-resolved N times that escalates
//     again is recorded `abstained`;
//   • the malformed-variables guard — a `resolved` decision whose `variables` are missing/null/not a
//     plain object is converted to `abstained` BEFORE completion, so no false `resolved` record is
//     ever written for a submission that never happened.
import type { AppJobHandler } from "@nanobpm/urban";
import { getAgentJobActivation } from "../../app/agentActivationLedger.ts";
import { completeEscalationAsAgent, escalationFormSelectKeys, isEscalationTaskCanceled, isEscalationTaskCompleted, isEscalationTaskOpen, priorAgentCompletion, recompleteFromLedger, snapshotEscalationFormOptions, taskCompletions } from "../../app/agentCompletion.ts";
import {
  type CloserLookAssessment,
  closerLookMaxRounds,
  countCloserLookRounds,
  decideCloserLook,
  isCloserLookRow,
  stewardAssessmentComment,
} from "../../app/closerLookSteward.ts";
import {
  countSubjectResolutions,
  ESCALATION_STEWARD_JOB_TYPE,
  type EscalationAutoResolution,
  escalationAutoResolutions,
  isUnsafeAutoOption,
  LOOP_GUARD_MAX_RESOLUTIONS,
  loopGuardTripped,
  recordResolution,
  renewClaim,
} from "../../app/escalationSteward.ts";
import { captureFrictionFromJob, frictionGithub } from "../../app/friction.ts";
import { fetchLatestCopilotReview } from "../../app/github.ts";
import {
	classifyGithubError,
	describeGithubFailure,
	retryingGithubWorker,
} from "../../app/githubTransient.ts";
import { assessmentHeadFromQuestion } from "../../app/humanAssessment.ts";
import { parsePr } from "../../app/prParse.ts";
import { PR_WAIT_ANSWER_ELEMENT } from "../../app/userTasks.ts";

interface In extends Record<string, unknown> {
  stewardInstanceKey?: string;
  /** The agent's decisions, as a JSON string (the job envelope carries lists as serialised strings). */
  resolutions?: string;
}

/** One decision the agent returned for a claimed escalation. */
interface StewardDecision {
  userTaskKey: string;
  /** `resolved` — submit `variables`; `abstained` — leave for a human. */
  outcome: "resolved" | "abstained";
  variables?: Record<string, unknown>;
  /** The chosen option value (an auxiliary hint for the destructive-option guard). */
  choice?: string;
  rationale?: string;
  evidence?: string;
  options?: unknown[];
  /** Issue #1358: the agent's assessment of a "Needs a closer look" gate (closer-look claims only). */
  assessment?: CloserLookAssessment;
}

/** The GitHub side effect a steward closer-look ACCEPT needs (injectable for tests). */
export interface StewardRecordDeps {
  /** Post the agent-attributed acceptance comment on the PR. Throws on failure (⇒ abstain). */
  postPrComment(repo: string, number: number, body: string): Promise<void>;
  /** Issue #1523: the FULL body of the latest Copilot review on the PR plus the commit it reviewed, so
   * the host veto screens every paragraph — not only the 600-char verdict excerpt in `claim.question`.
   * `null` = unverifiable (no transport). Throws on a transport failure (⇒ abstain). */
  fetchLatestReview(repo: string, number: number): Promise<{ body: string; commitId: string | null } | null>;
  /** The closer-look round cap (default: `NANO_CLOSER_LOOK_MAX_ROUNDS`). */
  maxRounds?: number;
}

export const defaultStewardRecordDeps = (): StewardRecordDeps => ({
  postPrComment: async (repo, number, body) => {
    await frictionGithub(process.env.GITHUB_TOKEN ?? "").comment(repo, number, body);
  },
  fetchLatestReview: (repo, number) => fetchLatestCopilotReview(repo, number, process.env.GITHUB_TOKEN ?? ""),
});

/** Pure: the full review body to screen iff it was submitted against the claimed `head` (SHA prefix
 * match either way, ≥7 chars); `null` when the review is missing or for another head (unverifiable). */
export function headReviewBody(review: { body: string; commitId: string | null } | null, head: string): string | null {
  if (review == null || review.commitId == null || review.body.trim() === "") return null;
  const a = review.commitId.trim().toLowerCase();
  const b = head.trim().toLowerCase();
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a)) ? review.body : null;
}

/** Pure: narrow the agent's optional `assessment` field (a type guard, never an `as` cast). */
function readAssessment(v: unknown): CloserLookAssessment | null {
  if (!isPlainObject(v)) return null;
  const action = v.action;
  if (action !== "accept" && action !== "fix") return null;
  // Fail closed (review): a supplied prose/follow-up field of the wrong type is REJECTED (⇒ abstain),
  // never silently dropped — dropping `findings: ["<secret leak>"]` would bypass the abstain categories.
  const optStr = (x: unknown) => x === undefined || x === null || typeof x === "string";
  if (!optStr(v.reason) || !optStr(v.instructions) || !optStr(v.findings)) return null;
  const fu = v.followUps;
  if (fu !== undefined && fu !== null && !(Array.isArray(fu) && fu.every((f) => typeof f === "string"))) return null;
  const str = (x: unknown) => (typeof x === "string" ? x : undefined);
  const followUps = Array.isArray(fu) ? fu.filter((f): f is string => typeof f === "string") : undefined;
  return { action, reason: str(v.reason), instructions: str(v.instructions), findings: str(v.findings), followUps };
}

/** True only for a non-null, non-array plain object — the shape `variables`/`decisions` entries must
 *  have. Anything else (`null`, an array, a scalar) is malformed and must never be dereferenced. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The well-known escalation-form SELECT field keys whose value carries the chosen option. This set
 *  MUST cover every `select`/`radio` key across `resources/forms/*.form`, so a destructive choice can
 *  never slip through on a key the guard doesn't read — the missing-key class is what let a
 *  `{directive:"abandon"}` (plan-review / empty-plan) or a `{mergeDecision:"force-merge"}`
 *  (merge-approval) submit unguarded and record `selected_option=NULL` (issue #889 review). The
 *  canonical keys today are `decision` (delivery), `directive` (plan-review / empty-plan),
 *  `resolution` (feature / readiness), `mergeDecision` (merge-approval) and `action` (trial-merge);
 *  `choice` is the auxiliary hint.
 *
 *  A FREE-TEXT field (`answer`, see {@link FREE_TEXT_VALUE_KEYS}) is deliberately NOT here: it carries
 *  prose, not a discrete selection, so it must never participate in the selection-CONFLICT fence nor
 *  shadow/override a real select. Including `answer` here was the bug class the reviewer cited — a valid
 *  feature/readiness answer-path payload (`{ resolution: "answer", answer: "corrective guidance" }`,
 *  where the free-text `answer` accompanies the `resolution` SELECT) presents two distinct "selection"
 *  values and is always force-abstained as an ambiguous conflict, blocking a supported escalation path
 *  (issue #889 review). Two drift tests (`worker.test.ts`) key this both ways: every `.form` select key
 *  is present, and NO key that is free-text in EVERY form (never a `select`/`radio` anywhere) leaks in —
 *  so neither a new select key silently falls out of the guard nor a free-text field silently falls into
 *  the conflict fence. */
export const SELECTED_VALUE_KEYS = [
  "choice",
  "resolution",
  "action",
  "decision",
  "directive",
  "mergeDecision",
  "reviewDecision",
  "releaseDecision",
] as const;

/** Escalation-form FREE-TEXT field keys (`textarea`/`textfield`) whose value is prose, not a discrete
 *  selection. These are read ONLY as the last-resort submitted value for a free-text-only form (e.g.
 *  `pr-escalation`'s `answer`, which has no select at all) so the record still persists what was
 *  submitted as `selected_option`. They are NEVER fed to the selection-conflict fence or the
 *  destructive-option guard — prose is not an option choice, and treating it as one false-abstains the
 *  answer path (issue #889 review). `answer` is the only such accompaniment today. */
export const FREE_TEXT_VALUE_KEYS = ["answer"] as const;

/** Derive the option value a decision actually selected — scoped to the SELECT field(s) of the CLAIMED
 *  task's ACTUAL form (`elementId`), never a first-nonblank sweep across every recognized key. The
 *  destructive guard tests this, so it must reflect what the completion really submits for THIS task:
 *  a `trial-merge-decision` (whose form's select is `action`) carrying `{ resolution: "rebase",
 *  action: "abandon" }` must be judged on the destructive `action`, never waved through by the benign
 *  foreign `resolution` (issue #889 review — the first-nonblank sweep let a safe foreign key shadow a
 *  destructive own-form key).
 *
 *  Selection order:
 *   1. The task's OWN form select keys (from the canonical form contract via
 *      {@link escalationFormSelectKeys}) — the value the completion would genuinely submit.
 *   2. CONFLICT fence (fail-closed): if variables carry MORE THAN ONE distinct nonblank recognized
 *      selection value (across the full {@link SELECTED_VALUE_KEYS} set), the decision is ambiguous —
 *      an agent stuffing a benign key beside a destructive one. Returns `null` so the caller abstains.
 *   3. Fallback when no recognized SELECT value is present: the auxiliary `choice` hint, else the
 *      single free-text value (`answer`, {@link FREE_TEXT_VALUE_KEYS}) a select-less form (e.g.
 *      `pr-escalation`) submits — so the record still captures what was submitted. Free-text is read
 *      ONLY here, never in the conflict fence above (prose is not a selection, so a `resolution`-SELECT
 *      answer path carrying free-text `answer` is not a conflict — issue #889 review).
 *
 *  Returns `{ value, conflict }`: `conflict` true means the decision is ambiguous and must be abstained
 *  regardless of any single value's safety. */
function selectedOption(d: StewardDecision, elementId: string | null): { value: string | null; conflict: boolean } {
  if (!isPlainObject(d.variables)) {
    return { value: typeof d.choice === "string" && d.choice.trim() !== "" ? d.choice : null, conflict: false };
  }
  const vars = d.variables;
  // Collect every nonblank recognized SELECT value present, keyed by field. Free-text fields
  // (FREE_TEXT_VALUE_KEYS) are deliberately excluded here — prose is not a selection, so it must never
  // enter the conflict fence nor shadow a real select (issue #889 review).
  const present = new Map<string, string>();
  for (const k of SELECTED_VALUE_KEYS) {
    const v = vars[k];
    if (typeof v === "string" && v.trim() !== "") present.set(k, v.trim());
  }
  // Conflict fence: two or more DISTINCT recognized SELECT values is an ambiguous decision — never
  // guess which the agent meant; abstain. (The same value repeated under two keys is not a conflict.)
  const distinctValues = new Set(present.values());
  if (distinctValues.size > 1) {
    return { value: null, conflict: true };
  }
  // Scope to the task's OWN form select keys first — the value the completion actually submits.
  const ownKeys = elementId != null ? escalationFormSelectKeys(elementId) : null;
  if (ownKeys != null) {
    for (const k of ownKeys) {
      const v = present.get(k);
      if (v != null) return { value: v, conflict: false };
    }
    // The form has select keys but none is set: no recognized selection on the real form. Fall through
    // to any single recognized value, then the choice hint, then the free-text submitted value.
  }
  // Single recognized SELECT value (no conflict) — use it.
  if (present.size === 1) {
    const only = present.values().next().value;
    if (only != null) return { value: only, conflict: false };
  }
  // Fall back to the auxiliary hint.
  if (typeof d.choice === "string" && d.choice.trim() !== "") return { value: d.choice, conflict: false };
  // Last resort: the free-text submitted value a select-less form (e.g. `pr-escalation`'s `answer`)
  // carries — captured so the record is honest, but never fed to the conflict fence / destructive guard.
  for (const k of FREE_TEXT_VALUE_KEYS) {
    const v = vars[k];
    if (typeof v === "string" && v.trim() !== "") return { value: v.trim(), conflict: false };
  }
  return { value: null, conflict: false };
}

/** Narrow a parsed JSON entry to a {@link StewardDecision}: only a non-null plain object qualifies
 *  (anything else — `null`, an array, a scalar — is malformed and skipped by the caller). A type
 *  predicate, not an `as` cast, so the narrowing is a real runtime guard. */
function isDecision(v: unknown): v is StewardDecision {
  return isPlainObject(v);
}

/** The REAL form choices for a claimed task, from the snapshot taken host-side at CLAIM time (parsed
 *  from the claim row's `options` JSON). The claim snapshot already resolves a delivery-graph human
 *  task's dynamic form via its engine `form_key` — which `snapshotEscalationFormOptions(element_id)`
 *  cannot, since that task's element id has no static form linkage (issue #889 review). Fall back to the
 *  element's static form only when the claim carried no snapshot (a legacy/pre-snapshot claim row), and
 *  never throw on malformed stored JSON (degrade to the fallback / null). */
function claimOptions(claim: EscalationAutoResolution): string[] | null {
  if (claim.options != null) {
    try {
      const parsed: unknown = JSON.parse(claim.options);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === "string");
    } catch {
      // Malformed stored JSON — fall through to re-deriving from the element's static form.
    }
  }
  return claim.element_id != null ? snapshotEscalationFormOptions(claim.element_id) : null;
}

export function createRecordHandler(deps: StewardRecordDeps = defaultStewardRecordDeps()): AppJobHandler<In, Record<string, never>> {
  return async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  const raw = typeof job.variables.resolutions === "string" ? job.variables.resolutions : "";
  const decisions: StewardDecision[] = [];
  if (raw.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(raw);
      // Validate EACH entry as a non-null plain object before it is ever dereferenced — valid JSON such
      // as `[null]` must never reach the loop and throw on `d.userTaskKey` (which would incident the
      // record task and, because the steward process then stays ACTIVE, wedge the overlap guard).
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (isDecision(entry)) decisions.push(entry);
          else app.log.warn("escalation-steward record: skipping a malformed (non-object) decision entry");
        }
      }
    } catch (err) {
      app.log.error("escalation-steward record: unparseable resolutions", { error: err instanceof Error ? err.message : String(err) });
    }
  }
  // This steward instance's key — the claim/ownership fence matches it against the claim row's
  // `claimed_by`, so the record step only ever finalises tasks THIS run claimed.
  const stewardKey = job.processInstanceKey != null ? String(job.processInstanceKey) : `steward-${Date.now()}`;
  const agentId = `escalation-steward:${job.processInstanceKey != null ? String(job.processInstanceKey) : "unknown"}`;
  // Provenance (issue #889 review): `job.jobKey` here is the `pr.escalation-steward-record` SERVICE
  // job, NOT the preceding `senior:escalation-steward` AGENT job that actually made the decisions.
  // Persisting the record key as `agent_job_key` would give the audit record the wrong provenance, so
  // read the agent's activation key from the durable activation ledger (keyed by this SAME steward
  // process instance + the agent job type) — the poller records it while the agent job is live. When
  // the ledger has no row (the best-effort activation poll missed a fast agent job, or engine REST is
  // not configured), preserve NULL rather than store the record task's own key — a key known to
  // identify a DIFFERENT job is a confidently-wrong provenance, worse than an honest "unknown".
  const agentActivation =
    job.processInstanceKey != null
      ? await getAgentJobActivation(app.data, String(job.processInstanceKey), ESCALATION_STEWARD_JOB_TYPE).catch(() => undefined)
      : undefined;
  const agentJobKey = agentActivation?.job_key ?? null;

  for (const d of decisions) {
    const key = typeof d.userTaskKey === "string" ? d.userTaskKey.trim() : "";
    if (!key) continue;
    // Re-acquire (renew) THIS run's own claim lease BEFORE the ownership fence + finalise (issue #889
    // review). The claim lease is a short crash-recovery TTL, but the `senior:escalation-steward`
    // agent has no bounded runtime, so a long agent run can let the lease lapse before this record
    // step runs. Without renewal the owner+lease CAS in `recordResolution` would REJECT the expired
    // claim and DISCARD the agent's valid decision, and the next tick would repeat the work. The
    // renew is owner-fenced (matched to THIS run), so a claim another run reclaimed — or a
    // released/finalised row — renews nothing and is skipped, preserving the no-double-answer fence.
    // The steward's overlap guard guarantees no OTHER tick touches claims while this run is ACTIVE, so
    // matching `claimed_by` alone is a sufficient exclusivity fence for the renewal.
    const renewed = await renewClaim(app.data, key, stewardKey);
    if (!renewed) {
      app.log.warn("escalation-steward record: claim no longer owned by this run (reclaimed/released), skipping decision", { userTaskKey: key });
      continue;
    }
    // Claim/ownership fence (fail-closed, applied to EVERY decision — not only `resolved`). This
    // steward instance must hold a LIVE claim for the key. Without it a hallucinated key could
    // complete an unclaimed — or a non-opted-in, or another run's — task. Crucially the fence is a
    // SKIP, not a downgrade-to-abstain: `recordResolution` finalises the claim row, so recording ANY
    // decision (even an `abstained`) for a key this run does not own would finalise ANOTHER run's live
    // claim. Skip every decision not owned by this run instead. This read is a fast pre-filter only —
    // the ATOMIC guard is the owner+lease-scoped CAS in `recordResolution` below, which closes the
    // read→finalise race (an overlapping tick reclaiming the task after this read). The lease is
    // UNEXPIRED here because the renew above just extended it for this owned claim.
    const claimRows = await escalationAutoResolutions(app.data).find({ user_task_key: key });
    const claim = claimRows.find((r) => r.outcome === "claimed");
    const fenceNow = new Date().toISOString();
    const ownedByThisRun = claim != null && claim.claimed_by === stewardKey && claim.claimed_until != null && claim.claimed_until >= fenceNow;
    if (!ownedByThisRun) {
      app.log.warn("escalation-steward record: no owned live claim for key, skipping decision (leaving the claim untouched)", { userTaskKey: key });
      continue;
    }

    // Default to abstain on any malformed/unsafe decision — never submit on ambiguity.
    let outcome: "resolved" | "abstained" = d.outcome === "resolved" ? "resolved" : "abstained";
    let rationale = typeof d.rationale === "string" ? d.rationale : null;
    // The option value the decision actually selected, derived host-side from its OWN form variables
    // scoped to the CLAIMED task's ACTUAL form (never the agent's optional `choice` hint alone, and never
    // a first-nonblank sweep across every recognized key — a foreign safe key must not shadow a
    // destructive own-form key). Computed ONCE here so the destructive guard and the persisted
    // `selected_option` review column read the SAME value (issue #889 review).
    let sel = selectedOption(d, claim.element_id ?? null);

    // CLOSER-LOOK ASSESSMENT (issue #1358): a "Needs a closer look" gate on opted-in work. The host
    // owns the variables (never the agent's) and enforces the ONE closer-look policy — loop guard,
    // abstain categories, round cap (default accept) — before anything is posted or completed. An
    // accept posts the agent-attributed `nano-assessment: accept` comment after every other guard and
    // just before the completion (a failed post ⇒ abstain), so the gate the resumed token re-checks sees
    // it; the gate honours it only against this completion's ledger row (`loadStewardGrants`).
    const closerLook = isCloserLookRow(claim);
    let stewardAssessment = false;
    let pendingAccept: { repo: string; number: number; body: string } | null = null;
    if (closerLook && outcome === "resolved") {
      const head = assessmentHeadFromQuestion(claim.question) ?? "";
      const pr = claim.subject_type === "pr" ? parsePr(claim.subject_key) : null;
      if (!pr || head === "") {
        outcome = "abstained";
        rationale = "abstained: closer-look claim has no PR subject/head — left for a human";
      } else if (d.rationale != null && typeof d.rationale !== "string") {
        // A malformed rationale may carry sensitive findings; never drop it and accept (review r4963916151).
        outcome = "abstained";
        rationale = "abstained: closer-look assessment carried a non-string rationale — left for a human";
      } else if (typeof d.evidence !== "string" || d.evidence.trim() === "") {
        // Checked BEFORE anything is posted, so an unauditable decision never leaves an acceptance behind.
        outcome = "abstained";
        rationale = "abstained: closer-look assessment carried no evidence — left for a human";
      } else {
        // Issue #1523: the question carries only a 600-char verdict excerpt, so screen the FULL head
        // review too — a sensitive finding later in the review must still trip the abstain veto. Abstain
        // (fail closed) when the full review for the claimed head cannot be fetched/verified. Only a
        // retry whose earlier completion the ENGINE confirms landed (task COMPLETED) skips the guard: that
        // decision was screened when made and must reach the prior-completion recovery (with its
        // competing-actor checks) below (review r4987041152). A ledger row alone proves nothing — it is
        // written BEFORE the engine completion — so a row for a not-yet-completed task is screened like a
        // fresh decision before any replay (review r4987108007).
        const priorRow = await priorAgentCompletion(app.data, key, agentId);
        const landed = priorRow !== undefined && (await isEscalationTaskCompleted(app.engine, key, claim.process_instance_key ?? null));
        // An unlanded prior row must have a RESOLVED lifecycle before it may be abstained over or
        // deleted: "not COMPLETED" is inconclusive while the task projection lags, and the completion may
        // in fact have landed. Positively CANCELED ⇒ safe to abstain and drop the row; positively still
        // OPEN ⇒ screen it like a fresh decision; NEITHER ⇒ keep the row and retry (review r4987204937).
        const pik = claim.process_instance_key ?? null;
        const priorCanceled = priorRow !== undefined && !landed && (await isEscalationTaskCanceled(app.engine, key, pik));
        const priorOpen = priorRow !== undefined && !landed && !priorCanceled && (await isEscalationTaskOpen(app.data, app.engine, key, pik));
        if (priorRow !== undefined && !landed && !priorCanceled && !priorOpen) {
          throw new Error(`escalation-steward record: lifecycle of ${key} is unresolved (projection lag: neither COMPLETED, CANCELED nor open) — keeping its ledger row and retrying`);
        }
        let reviewReadFailure = "";
        const fullReview = landed ? "" : headReviewBody(
              await deps.fetchLatestReview(pr.repo, pr.number).catch((err: unknown) => {
                reviewReadFailure = describeGithubFailure(classifyGithubError(err));
                return null;
              }),
              head,
            );
        // A positively CANCELED task is never replayed, so it needs no verified review: let it abstain
        // and drop its stale row instead of retrying forever (review r4987204946).
        if (fullReview === null && priorRow !== undefined && !priorCanceled) {
          // Unverifiable review with an unconfirmed prior row: retain the row and retry the job rather
          // than abstain (which would strand the row) or replay it unscreened.
          throw new Error(`escalation-steward record: cannot verify the full review for ${pr.repo}#${pr.number} before replaying the prior completion of ${key}${reviewReadFailure ? ` (${reviewReadFailure})` : ""} — retrying`);
        }
        if (fullReview === null) {
          outcome = "abstained";
          rationale = "abstained: could not verify the full Copilot review for the claimed head — left for a human";
        }
        const priorRounds = await countCloserLookRounds(app.data, `${pr.repo}#${pr.number}`);
        const decision = decideCloserLook({
          head,
          question: claim.question,
          assessment: readAssessment(d.assessment),
          priorRounds,
          maxRounds: deps.maxRounds ?? closerLookMaxRounds(),
          // ALL decision prose reaches the sensitive-surface check (review r4961732964).
          decisionTexts: [d.evidence, typeof d.rationale === "string" ? d.rationale : null],
          // Reviewer prose: category screen ONLY, never the agent-uncertainty veto (review r4987041180).
          reviewTexts: [fullReview],
        });
        if (fullReview === null) {
          // already abstained above
        } else if (decision.kind === "abstain") {
          outcome = "abstained";
          rationale = decision.reason;
        } else if (decision.kind === "fix") {
          d.variables = { answer: decision.answer };
          rationale = rationale?.trim() ? rationale : decision.answer;
          stewardAssessment = true;
        } else {
          // Do NOT post yet: every remaining host guard runs first, and the comment is posted only just
          // before the completion (below). Even then it grants nothing on its own — the gates honour it
          // only against the steward's completed, unreverted ledger row (`loadStewardGrants`).
          d.variables = claim.element_id === PR_WAIT_ANSWER_ELEMENT ? { answer: "accept", assessmentResume: true } : { answer: "accept" };
          rationale = decision.capDefault ? decision.reason : rationale?.trim() ? rationale : decision.reason;
          stewardAssessment = true;
          pendingAccept = { repo: pr.repo, number: pr.number, body: stewardAssessmentComment({ head, reason: decision.reason, followUps: decision.followUps, taskKey: key }) };
        }
        // The host rewrote `variables` from its own decision (e.g. the cap turned a send-back into
        // `accept`), so the agent's optional `choice` hint no longer describes what is submitted: drop
        // it and derive the recorded selection from the host-generated variables (review r4958641321).
        sel = selectedOption({ ...d, choice: undefined }, claim.element_id ?? null);
        if (outcome === "abstained" && priorRow !== undefined && !landed) {
          // The screen vetoes a decision whose earlier attempt left a ledger row. Only a POSITIVELY
          // CANCELED task proves the completion never applied: drop that row so it can never be replayed
          // or honoured as a grant (review r4987108007). An OPEN read is not authoritative — the task
          // projection can lag a landed completion — so neither delete the (possibly winning) row nor
          // record the applied decision as abstained: keep both and retry until the engine reports a
          // terminal lifecycle (review r4987262738).
          if (!priorCanceled) {
            throw new Error(`escalation-steward record: screening vetoes the prior completion of ${key} but its non-application is not authoritatively established (task reads OPEN, not CANCELED) — keeping its ledger row and retrying`);
          }
          await taskCompletions(app.data).delete(priorRow.id);
        }
      }
    }
    const selected = sel.value;

    // Conflicting-selection fence (fail-closed): the decision carries TWO OR MORE DISTINCT recognized
    // selection values (e.g. `{ resolution: "rebase", action: "abandon" }`) — an ambiguous, possibly
    // adversarial payload the guard cannot attribute to a single safe choice. Abstain rather than guess.
    if (outcome === "resolved" && sel.conflict) {
      outcome = "abstained";
      rationale = "abstained: decision carried conflicting selection fields (more than one distinct recognized option value) — ambiguous; left for a human";
    }

    // Destructive/irreversible-option guard (host-side, fail-closed, ELEMENT-AWARE). Derive the
    // selected value from the decision's own variables FIRST (not only the optional `choice`), so a
    // `choice`-less `abandon` — or a benign `choice` paired with a destructive `variables` value — is
    // caught. `isUnsafeAutoOption` also refuses an element-specific RED-GATE OVERRIDE: on
    // `trial-merge-decision` a `proceed` overrides a `suite-failed` D3 trial merge (SPEC.md §13.2), so
    // only the non-override `rebase` path is steward-safe there (issue #889 review).
    if (outcome === "resolved") {
      if (selected != null && isUnsafeAutoOption(claim.element_id ?? null, selected)) {
        outcome = "abstained";
        rationale = `abstained: '${selected}' is a destructive/irreversible or red-gate-override option on ${claim.element_id ?? "this element"} — left for a human`;
      }
    }

    if (outcome === "resolved" && !closerLook) {
      // Loop guard (closer-look gates use their own round-cap loop guard above): look up the subject from the OWNED claim row and refuse to keep re-answering a
      // subject that has already been auto-resolved LOOP_GUARD_MAX_RESOLUTIONS times. Count by BOTH
      // `subject_type` AND `subject_key` (issue #889 review): a bare `subject_key` collides across
      // subject types (a plan `o/r#1` and a PR `o/r#1` share the key), so an unscoped count would let
      // one subject's resolutions force an UNRELATED subject to abstain on its first escalation. Use
      // the owned claim's own subject identity, not `claimRows[0]` (which may be a foreign run's row).
      const subjectType = claim.subject_type ?? null;
      const subjectKey = claim.subject_key ?? null;
      if (subjectKey) {
        const prior = await countSubjectResolutions(app.data, subjectType, subjectKey);
        if (loopGuardTripped(prior, LOOP_GUARD_MAX_RESOLUTIONS)) {
          outcome = "abstained";
          rationale = `abstained: subject ${subjectType ?? "?"}:${subjectKey} already auto-resolved ${prior}× and escalated again — the automatic answer isn't working; a human must decide`;
        }
      }
    }

    // Malformed-variables guard (fail-closed): a `resolved` decision needs a plain-object `variables`.
    // Missing/null/array-valued variables would otherwise skip completion yet still record a false
    // `resolved`; convert to `abstained` BEFORE the completion branch so the record stays honest. Bind
    // the narrowed value once so the completion + record share it without a re-assertion.
    const vars = isPlainObject(d.variables) ? d.variables : null;
    if (outcome === "resolved" && vars === null) {
      outcome = "abstained";
      rationale = "abstained: `resolved` decision carried no valid `variables` object — left for a human";
    }

    // Evidence-before-choosing guard (fail-closed, issue #889 review): the PR's promise is that every
    // automatic resolution carries a reviewable audit record — a non-blank rationale AND the evidence
    // the agent checked. A `resolved` decision that omits either would auto-complete an escalation
    // with no reviewable basis, so convert it to `abstained` (left for a human) exactly as malformed
    // variables are. Read the agent's evidence once so the guard and the record agree.
    const evidence = typeof d.evidence === "string" && d.evidence.trim() !== "" ? d.evidence : null;
    if (outcome === "resolved" && (rationale == null || rationale.trim() === "" || evidence === null)) {
      outcome = "abstained";
      rationale = "abstained: `resolved` decision carried no rationale/evidence — the audit record would be incomplete; left for a human";
    }

    let submitted: Record<string, unknown> | null = null;
    // A retried record job whose completion already landed (the finalise failed) must recover THAT
    // decision BEFORE any further GitHub write: re-posting could fail and wrongly abstain an applied one.
    // Both closer-look outcomes (accept AND fix) get the same engine-completion + competing-actor proof:
    // a crashed `fix` attempt on a since-canceled run must not be recorded `resolved` (review r4961413914).
    let priorDone = outcome === "resolved" && vars !== null && stewardAssessment ? await priorAgentCompletion(app.data, key, agentId) : undefined;
    // A ledger read failure PROPAGATES (the job retries): treating it as "no prior completion" would
    // bypass the stale-row cleanup below and leave a second unreverted accept row (review r4960667352).
    // The ledger row is written BEFORE the engine completion (completeUserTaskAttributed), so a crash
    // between the two leaves a row for a STILL-OPEN task. Trust the row only once the engine confirms
    // the task is no longer open; otherwise drop the stale row and retry the completion — without
    // re-posting the acceptance comment the earlier attempt already posted (review r4959332433).
    // An unreadable engine or a failed row deletion PROPAGATES (the job retries): treating a read
    // failure as "open" would delete a valid completion row, and a failed delete followed by a fresh
    // completion would leave two unreverted accept grants (review r4960106882 / r4960106995).
    // Task reads are EVENTUALLY CONSISTENT (zero-wait search), so "still open" / "not COMPLETED" may be
    // projection lag after a completion that DID land. Never delete the ledger row on such an inconclusive
    // read (review r4962125974): an open read re-drives the engine completion FROM the existing row (the
    // engine command is authoritative — it throws if the task already completed, and the job retries);
    // only a positive CANCELED read drops the row; neither terminal state propagates for a retry.
    if (priorDone) {
      const stillOpen = await isEscalationTaskOpen(app.data, app.engine, key, claim.process_instance_key ?? null);
      if (stillOpen) {
        app.log.warn("escalation-steward record: a prior steward completion row exists but the task reads open — re-driving the completion from that row", { userTaskKey: key, completionId: priorDone.id });
        await recompleteFromLedger(app.engine, priorDone);
      } else if (!(await isEscalationTaskCompleted(app.engine, key, claim.process_instance_key ?? null))) {
        if (!(await isEscalationTaskCanceled(app.engine, key, claim.process_instance_key ?? null))) {
          throw new Error(`escalation-steward record: task ${key} is neither open, COMPLETED nor CANCELED yet (projection lag) — retrying`);
        }
        // Positively CANCELED (the run was torn down after a crash between the ledger write and the
        // engine completion): the acceptance was never applied, so it must never become a grant.
        await taskCompletions(app.data).delete(priorDone.id);
        priorDone = undefined;
        outcome = "abstained";
        rationale = "abstained: the task closed without the steward's completion being applied (canceled) — no closer-look decision recorded";
      } else {
        // The task is closed, but our row only proves the steward TRIED. If any other actor's live
        // completion row exists for this task (e.g. a human answered after a crash), the steward's
        // completion did not win: revert our stale row and abstain (review r4960667234).
        const rows = await taskCompletions(app.data).find({ user_task_key: key });
        if (rows.some((r) => r.id !== priorDone?.id && r.reverted !== 1 && !(r.actor_kind === "agent" && r.actor_id === agentId))) {
          await taskCompletions(app.data).delete(priorDone.id);
          priorDone = undefined;
          outcome = "abstained";
          rationale = "abstained: the task was completed by another actor after an interrupted steward attempt — the steward's completion did not win";
        }
      }
    }
    if (outcome === "resolved" && vars !== null && pendingAccept !== null && !priorDone) {
      try {
        await deps.postPrComment(pendingAccept.repo, pendingAccept.number, pendingAccept.body);
      } catch (err) {
        outcome = "abstained";
        rationale = `abstained: could not post the steward acceptance comment (${err instanceof Error ? err.message : String(err)}) — left for a human`;
      }
    }
    if (outcome === "resolved" && vars !== null && priorDone) {
      let recovered: Record<string, unknown> | null = null;
      try {
        const parsedVars: unknown = JSON.parse(priorDone.variables_json);
        if (isPlainObject(parsedVars)) recovered = parsedVars;
      } catch {
        // Malformed stored variables_json — fall back to this attempt's variables.
      }
      submitted = recovered ?? vars;
      app.log.info("escalation-steward record: recovered a prior steward completion on retry — finalising it without re-posting", { userTaskKey: key, completionId: priorDone.id });
    } else if (outcome === "resolved" && vars !== null) {
      try {
        // The ONE canonical attributed door: resolves the open task against ESCALATION_TASK_ELEMENTS,
        // validates its real form contract, and completes with AGENT attribution (ADR 0046). Pass the
        // claim row's `process_instance_key` so the resolve scans that ONE instance, not an engine-wide
        // `openUserTasks()` per decision — a record tick finalises many claimed tasks in one pass, so an
        // unfiltered global scan each is O(N²) REST load (issue #889 review).
        const result = await completeEscalationAsAgent(app.data, app.engine, {
          userTaskKey: key,
          variables: vars,
          agentId,
          processInstanceKey: claim.process_instance_key ?? null,
          stewardAssessment,
        });
        if (result.ok) {
          submitted = vars;
        } else {
          // Idempotent-retry recovery (issue #889 review): the completion→record pair is NOT atomic.
          // The engine completion lands first; the claim-row finalise below is a SEPARATE write. If
          // that finalise failed transiently on a prior attempt, this service job is retried with the
          // user task ALREADY COMPLETED — the door then reports "no open completable task". That must
          // NOT degrade the already-applied decision to a false `abstained` (which would lose the
          // submitted variables and mis-audit an applied automatic decision as a human hand-off).
          // Detect the prior agent-attributed completion and finalise the SAME decision idempotently.
          const prior = await priorAgentCompletion(app.data, key, agentId).catch(() => undefined);
          if (prior) {
            let recovered: Record<string, unknown> | null = null;
            try {
              const parsedVars: unknown = JSON.parse(prior.variables_json);
              if (isPlainObject(parsedVars)) recovered = parsedVars;
            } catch {
              // Malformed stored variables_json — fall back to this attempt's variables below.
            }
            submitted = recovered ?? vars;
            app.log.info("escalation-steward record: recovered a prior agent completion on retry — finalising the original decision idempotently", { userTaskKey: key, completionId: prior.id });
          } else {
            outcome = "abstained";
            rationale = `abstained: completion refused (${result.reason ?? "unknown"}) — left for a human`;
            app.log.warn("escalation-steward record: completion refused, recorded abstained", { userTaskKey: key, reason: result.reason });
          }
        }
      } catch (err) {
        // A failed completion (task already answered by a human, or gone) degrades to abstain — the
        // escalation is simply left for a human. Never fail the whole tick on one task.
        outcome = "abstained";
        rationale = `abstained: completion failed (${err instanceof Error ? err.message : String(err)}) — left for a human`;
        app.log.warn("escalation-steward record: completion failed, recorded abstained", { userTaskKey: key });
      }
    }

    // ATOMIC owner+lease CAS (issue #889 review): the completion above already landed, but the
    // finalise is fenced on THIS run still holding an UNEXPIRED claim. If an overlapping tick released
    // a lapsed lease and reclaimed the task between the read fence and now, this CAS changes ZERO rows
    // and reports `false` — we then SKIP, leaving the real claim holder's row untouched rather than
    // finalising it (the no-double-answer fence the reviewer cited).
    const finalised = await recordResolution(
      app.data,
      key,
      {
        outcome,
        submittedVariables: submitted,
        // `selected_option` is the option the steward ACTUALLY submitted — so it is only meaningful on a
        // `resolved` record. On an `abstained` record the steward submitted NOTHING, so persist NULL, not
        // the derived (and possibly rejected/destructive) value: recording `abandon` on an abstention would
        // tell the review surface the steward "chose abandon" when it in fact declined to choose (issue
        // #889 review), contradicting the OpenAPI contract ("Null when abstained").
        selectedOption: outcome === "resolved" ? selected : null,
        rationale,
        evidence,
        // Carry through the REAL form choices snapshotted host-side at CLAIM time (from the task's
        // engine-resolved `form_key`, issue #889 review) — never the deciding agent's self-reported
        // `options`, which it may omit or misstate. The claim snapshot already resolves a delivery-graph
        // human task's dynamic form (which `snapshotEscalationFormOptions(element_id)` alone cannot); fall
        // back to the element's static form only when the claim carried no snapshot.
        options: claimOptions(claim),
        agentJobKey,
        // Persist the leasing worker's provenance (issue #889 review): the activation ledger already
        // captured WHICH worker picked up this exact agent job, and the Auto-resolutions grid's Worker
        // column reads this field — leaving it null blanked a provenance the API/UI promise. NULL only
        // when the ledger has no row (a fast job the best-effort activation poll missed), matching the
        // `agentJobKey` null-when-unknown contract above. `model` has no ledger source, so it stays NULL.
        worker: agentActivation?.worker ?? null,
        model: null,
      },
      stewardKey,
    );
    if (!finalised) {
      app.log.warn("escalation-steward record: lost the owner+lease finalise CAS — an overlapping run reclaimed the task; leaving its claim untouched", { userTaskKey: key });
    }
  }
  app.log.info("escalation-steward record", { processed: decisions.length });
  return {};
  };
}

export default retryingGithubWorker(createRecordHandler());
