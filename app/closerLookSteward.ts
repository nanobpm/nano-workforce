// Steward-assessed Copilot "Needs a closer look" gates (issue #1358).
//
// A 🔵 "Needs a closer look" verdict with no open thread parks the PR on an assessment (issue #1037,
// app/humanAssessment.ts). That gate used to be human-only, and on a production engine it was ~70% of all
// human tasks, with most answers mechanical: accept with a follow-up issue, or send back with a fix.
// On OPTED-IN work the escalation steward may now assess it. This module is the ONE place that owns
// the steward's closer-look policy, shared by the collect step (what the agent is told), the record
// step (what the host enforces, fail-closed) and the gates (which acceptances count):
//
//   • ABSTAIN categories — security / credentials / secrets / auth, data loss, a breaking API or wire
//     change, a design or scope question. The steward never assesses those; a human decides.
//   • The per-PR ROUND CAP (`NANO_CLOSER_LOOK_MAX_ROUNDS`, default 3): once the steward has assessed
//     a PR's closer-look gate that many times, it ACCEPTS with deferred follow-ups by default (unless
//     an abstain category applies). One further re-escalation after that trips the loop guard.
//   • The agent-attributed ACCEPT comment — `nano-assessment: accept <sha7> — reason`, carrying the
//     `<!-- nano-agent -->` attribution AND the steward marker. An agent-attributed acceptance counts
//     ONLY when the task its steward marker names is host-granted (`loadStewardGrants`); every other agent-posted
//     acceptance is ignored, so no other agent can launder a merge through the marker.
import type { DataLayer } from "@nanobpm/urban";
import { securityTermIn } from "./autoAccept.ts";
import { readEnv } from "./contracts.ts";
import {
  assessmentHeadFromQuestion,
  assessorGrantKey,
  autoAcceptGrantKey,
  isStewardAcceptanceComment,
  isStewardAgentId,
  reviewBodyHash,
  STEWARD_ACCEPTOR,
  STEWARD_AGENT_ID_PREFIX,
  STEWARD_ASSESSMENT_MARKER,
  type StewardGrants,
  stewardAssessmentMarker,
} from "./humanAssessment.ts";
import { NANO_AGENT_COMMENT_MARKER } from "./operatorFeedback.ts";

/** Default per-PR closer-look round cap. */
export const DEFAULT_CLOSER_LOOK_MAX_ROUNDS = 3;

/** The effective round cap: `NANO_CLOSER_LOOK_MAX_ROUNDS` when it is a positive integer, else 3. */
export function closerLookMaxRounds(env: Record<string, string | undefined> = process.env): number {
  const raw = readEnv("NANO_CLOSER_LOOK_MAX_ROUNDS", env);
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CLOSER_LOOK_MAX_ROUNDS;
}

export { isStewardAcceptanceComment, isStewardAgentId, STEWARD_ACCEPTOR, STEWARD_AGENT_ID_PREFIX, STEWARD_ASSESSMENT_MARKER, stewardAssessmentMarker };

export type CloserLookAbstainCategory = "security" | "data-loss" | "breaking-change" | "design";

// Broad SENSITIVE-SURFACE nets (fail closed on paraphrase): a false abstain costs one human look, a
// false accept authorises a merge.
const ABSTAIN_RULES: readonly { category: CloserLookAbstainCategory; re: RegExp }[] = [
  {
    category: "security",
    re: /\b(?:secur\w*|vulnerab\w*|exploit\w*|inject\w*|xss|csrf|ssrf|credential\w*|secrets?|passwords?|tokens?|api[- ]?keys?|private[- ]?keys?|(?:un)?auth(?:n|z|enticat\w*|ori[sz]\w*)?|oauth\w*|oidc|openid\w*|jwts?|saml|sso|login\w*|sign[- ]?in\w*|sessions?|redirect[- ]?uris?|permission\w*|privilege\w*|access[- ]control|sandbox\w*|encrypt\w*|crypto\w*|leak\w*|sensitive)\b/i,
  },
  {
    category: "data-loss",
    re: /\b(?:data[- ]loss|lose data|loses data|losing data|data corruption|corrupt\w*|destructive|irreversibl\w*|drop(?:s|ped)? (?:the )?(?:table|column|database)|truncat\w*|wipe[sd]?|delet\w*|overwrit\w*|migration\w*)\b/i,
  },
  {
    category: "breaking-change",
    re: /\b(?:breaking(?: change)?|backwards?[- ]incompatib\w*|incompatib\w*|wire (?:format|shape|protocol|change)|public api|api (?:change|contract)|contract change|schema change)\b/i,
  },
  {
    category: "design",
    re: /\b(?:design (?:question|decision|choice|concern)|architect\w*|out of scope|scope (?:question|creep|change)|product decision|trade-?offs?)\b/i,
  },
];

/** Pure: the first abstain category any of the texts touches, or null. */
export function closerLookAbstainCategory(texts: readonly (string | null | undefined)[]): CloserLookAbstainCategory | null {
  const joined = texts.filter((t): t is string => typeof t === "string" && t.trim() !== "").join("\n");
  if (joined === "") return null;
  // Identifier spellings (`client_secret`, `access.token`, `apiKey`, `drop_table`) must not slip past the
  // word-boundary rules: `_` is a word character and camelCase has no boundary. Test the raw text AND a
  // copy with identifier separators/camelCase humps split into spaces (review r4961018283).
  // Wrapped or Markdown-formatted prose (`API\nkey`, `data **loss**`) must not slip past the multi-word
  // rules either: strip emphasis/code markup and collapse all whitespace in BOTH variants (r4962125810).
  const prose = (t: string): string => t.replace(/[*`~]+|<\/?[a-z]+>/gi, "").replace(/\s+/g, " ");
  const plain = prose(joined);
  const split = prose(joined.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_.$/:-]+/g, " "));
  // The canonical auto-accept security screen is shared here too (one net, no drift): anything it
  // catches (e.g. "remote code execution", "another tenant's records") is security as well.
  if (securityTermIn(plain) !== null || securityTermIn(split) !== null) return "security";
  for (const r of ABSTAIN_RULES) if (r.re.test(plain) || r.re.test(split)) return r.category;
  return null;
}

/** Self-reported uncertainty in the agent's own decision texts. */
const UNDECIDED_RE = /\b(?:undecided|uncertain(?:ty)?|unsure|not (?:sure|certain|confident)|can ?not (?:decide|determine|tell|judge|assess)|can't (?:decide|determine|tell|judge|assess)|unable to (?:decide|determine|tell|judge|assess)|no confidence)\b/i;

/** The agent's assessment of one closer-look escalation. */
export interface CloserLookAssessment {
  action: "accept" | "fix";
  reason?: string;
  /** For `fix`: what to change, plus a test. */
  instructions?: string;
  /** For `accept`: the follow-up issue URLs/refs filed per residual finding. */
  followUps?: string[];
  /** The residual findings the agent read (scanned for abstain categories). */
  findings?: string;
}

export type CloserLookDecision =
  | { kind: "accept"; reason: string; followUps: string[]; capDefault: boolean }
  | { kind: "fix"; answer: string }
  | { kind: "abstain"; reason: string };

/** Pure: the ONE closer-look policy decision the record step enforces host-side.
 *  Order: loop guard → abstain categories → cap default accept → the agent's own assessment. */
export function decideCloserLook(input: {
  head: string;
  question: string | null;
  assessment: CloserLookAssessment | null;
  priorRounds: number;
  maxRounds: number;
  /** Every other free-text field of the decision (evidence, rationale) — scanned for abstain
   *  categories too, so a finding reported anywhere in the decision reaches the policy. */
  decisionTexts?: readonly (string | null | undefined)[];
  /** Reviewer-authored prose (e.g. the full head Copilot review, issue #1523): scanned for abstain
   *  categories ONLY — never for the agent's own uncertainty, since a reviewer may voice doubt. */
  reviewTexts?: readonly (string | null | undefined)[];
}): CloserLookDecision {
  const { assessment, priorRounds, maxRounds } = input;
  if (priorRounds > maxRounds) {
    return {
      kind: "abstain",
      reason: `abstained: loop guard — the steward already assessed this PR's closer-look gate ${priorRounds}× (cap ${maxRounds}, incl. the default accept) and it escalated again; a human must decide`,
    };
  }
  const category = closerLookAbstainCategory([input.question, assessment?.findings, assessment?.reason, assessment?.instructions, ...(input.decisionTexts ?? []), ...(input.reviewTexts ?? [])]);
  if (category !== null) {
    return { kind: "abstain", reason: `abstained: the closer-look finding touches ${category} — human-only` };
  }
  // No (or an unrecognised) assessment is an UNDECIDED agent: abstain, even at the round cap — the cap
  // default only overrides a decision the agent actually made, never the absence of one.
  if (assessment === null) return { kind: "abstain", reason: "abstained: no closer-look assessment supplied — left for a human" };
  // An agent that EXPLICITLY reports it is undecided is undecided too, whatever action it names: the
  // action (or the round cap) must never override its own abstention (review r4964586839). Only the
  // agent's own words are scanned — not the question or the quoted reviewer findings, which may describe uncertainty.
  if (UNDECIDED_RE.test([assessment.reason, assessment.instructions, ...(input.decisionTexts ?? [])].filter((t): t is string => typeof t === "string").join("\n").replace(/\s+/g, " "))) {
    return { kind: "abstain", reason: "abstained: the agent reported it is undecided — left for a human" };
  }
  const capReached = priorRounds >= maxRounds;
  const followUps = (assessment.followUps ?? []).map(sanitizeFollowUp).filter((f): f is string => f !== null);
  // Every acceptance — including the cap's default — defers the residual finding to at least one
  // valid, tracked follow-up. With none, the finding would be accepted untracked: abstain instead
  // (review r4958641092).
  const untracked = followUps.length === 0;
  if (capReached) {
    if (untracked) return { kind: "abstain", reason: "abstained: round cap reached but no valid follow-up issue was filed for the residual finding — left for a human" };
    return {
      kind: "accept",
      reason: `round cap reached (${priorRounds}/${maxRounds} steward closer-look rounds) — accepting with deferred follow-ups${assessment.reason ? `: ${assessment.reason}` : ""}`,
      followUps,
      capDefault: true,
    };
  }
  const reason = (assessment.reason ?? "").trim();
  if (assessment.action === "accept") {
    if (reason === "") return { kind: "abstain", reason: "abstained: accept carried no reason — left for a human" };
    if (untracked) return { kind: "abstain", reason: "abstained: accept carried no valid follow-up issue for the residual finding — left for a human" };
    return { kind: "accept", reason, followUps, capDefault: false };
  }
  if (assessment.action === "fix") {
    const instructions = (assessment.instructions ?? "").trim();
    if (instructions === "") return { kind: "abstain", reason: "abstained: send-back carried no concrete instructions — left for a human" };
    return { kind: "fix", answer: `fix: ${instructions}` };
  }
  return { kind: "abstain", reason: "abstained: unknown closer-look action — left for a human" };
}

// A follow-up reference the steward may cite: an http(s) issue/PR URL or an `owner/repo#N` / `#N` ref.
const FOLLOW_UP_RE = /^(?:https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+|(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)$/;

/** Pure: a follow-up as ONE validated reference, or null. Agent-supplied text is rendered into a
 *  host-posted comment, so anything that is not a single issue URL/ref (a newline, a second command,
 *  markdown) is dropped — it can never smuggle another `nano-assessment:` line into the body. */
export function sanitizeFollowUp(f: unknown): string | null {
  if (typeof f !== "string") return null;
  const t = f.trim();
  return FOLLOW_UP_RE.test(t) ? t : null;
}

/** Pure: the agent-attributed acceptance comment. Line 1 is the canonical marker
 *  `nano-assessment: accept <sha7> — reason`; it carries the agent marker and the steward marker naming
 *  the user task whose completion grants it (`taskKey`). Every agent-supplied value is single-lined. */
export function stewardAssessmentComment(args: { head: string; reason: string; followUps: readonly string[]; taskKey: string }): string {
  const sha7 = args.head.slice(0, 7);
  const reason = args.reason.replace(/\s+/g, " ").trim();
  const lines = [`nano-assessment: accept ${sha7} — ${reason}`, ""];
  lines.push("Assessed by the escalation steward (agent) on opted-in work — not a human decision.");
  if (args.followUps.length > 0) {
    lines.push("", "Residual findings deferred to:");
    for (const f of args.followUps) {
      const safe = sanitizeFollowUp(f);
      if (safe !== null) lines.push(`- ${safe}`);
    }
  }
  lines.push("", stewardAssessmentMarker(args.taskKey), NANO_AGENT_COMMENT_MARKER);
  return lines.join("\n");
}

/** Pure: is this auto-resolution row a closer-look assessment? */
export function isCloserLookRow(row: { question: string | null }): boolean {
  return assessmentHeadFromQuestion(row.question) !== null;
}

/** How many closer-look gates the steward has already RESOLVED for this PR (the round count). */
export async function countCloserLookRounds(data: DataLayer, prKey: string): Promise<number> {
  // Read the table directly (not via escalationSteward.ts, which imports this module's policy).
  const rows = await data
    .table<{ id: number; subject_key: string | null; subject_type: string | null; question: string | null; outcome: string }>("escalation_auto_resolutions", "id")
    .find({ subject_key: prKey, outcome: "resolved" });
  return rows.filter((r) => r.subject_type === "pr" && isCloserLookRow(r)).length;
}

function isAcceptJson(json: string | null | undefined): boolean {
  if (typeof json !== "string") return false;
  try {
    const v: unknown = JSON.parse(json);
    return v !== null && typeof v === "object" && "answer" in v && v.answer === "accept";
  } catch {
    return false;
  }
}

/** The HOST-VERIFIED steward acceptance grants for a PR (issue #1358 review). A steward acceptance
 *  comment's marker is public text any agent could copy, so it counts only when the user task it names
 *  (a) was claimed by the steward for THIS PR as a closer-look gate on a named head, and (b) carries a
 *  first-hand (not auto-applied), unreverted steward-agent completion in the `task_completions` ledger
 *  whose answer is `accept`. The ledger row is written immediately before the engine completion and
 *  rolled back if it fails, so a posted comment whose completion was refused, failed or never ran
 *  authorises nothing. Any read failure yields no grants (fail closed).
 *  ASSESSOR and AUTO-ACCEPT grants bind to a review body (issues #1994, #2045): `current` names the head being gated and its
 *  current Copilot review, and an acceptance of that head grants only when the host recorded it for that
 *  exact body. Without `current` neither is issued (fail closed). */
export async function loadStewardGrants(
  data: DataLayer,
  prKey: string,
  current: { head: string; reviewBody: string } | null = null,
): Promise<StewardGrants> {
  const grants = new Map<string, string>();
  try {
    const claims = await data
      .table<{
        id: number;
        user_task_key: string;
        subject_key: string | null;
        subject_type: string | null;
        question: string | null;
        outcome?: string | null;
        submitted_variables?: string | null;
      }>("escalation_auto_resolutions", "id")
      .find({ subject_key: prKey });
    const completions = data.table<{
      id: number;
      user_task_key: string;
      actor_kind: string;
      actor_id: string;
      auto_applied: number | null;
      reverted: number;
      variables_json: string;
    }>("task_completions", "id");
    for (const c of claims) {
      if (c.subject_type !== "pr") continue;
      const head = assessmentHeadFromQuestion(c.question);
      const key = String(c.user_task_key ?? "").trim();
      if (head === null || key === "" || grants.has(key)) continue;
      // Durable proof the steward's completion WON: the claim row is finalised `resolved` with an
      // `accept` submission only AFTER the engine completion succeeded (or was verified on retry). A
      // prewritten ledger row whose completion failed, or whose rollback failed, leaves the claim
      // `abstained`/pending and so grants nothing (review r4960667234).
      if (c.outcome !== "resolved" || !isAcceptJson(c.submitted_variables)) continue;
      const rows = await completions.find({ user_task_key: key });
      // Any non-steward completion of the same task (e.g. a human `fix:` answer that won the race)
      // means the steward's row is not the winning completion: grant nothing.
      if (rows.some((r) => Number(r.reverted) === 0 && !(r.actor_kind === "agent" && isStewardAgentId(r.actor_id)))) continue;
      // Bind the grant to the EXACT winning completion. Row ids say nothing about which attempt won
      // (overlapping deliveries can leave a newer failed attempt's row behind a lower-id winner), so
      // grant only when the ledger is UNAMBIGUOUS: exactly one row for the task, a live first-hand
      // steward accept. Any multiplicity (a stale leftover, a revoked winner, a retry residue) fails
      // closed to the human assessment gate (PR #1370 review r4963466542).
      const winner = rows.length === 1 ? rows[0] : undefined;
      const ok = (() => {
        const r = winner;
        if (r === undefined) return false;
        if (r.actor_kind !== "agent" || !isStewardAgentId(r.actor_id)) return false;
        if (Number(r.auto_applied ?? 0) !== 0 || Number(r.reverted) !== 0) return false;
        try {
          const v: unknown = JSON.parse(r.variables_json);
          return v !== null && typeof v === "object" && "answer" in v && v.answer === "accept";
        } catch {
          return false;
        }
      })();
      if (ok) grants.set(key, head);
    }
  } catch {
    return new Map();
  }
  // Host-recorded review-bound acceptances: the row, not the public comment text, is the grant.
  if (current === null) return grants;
  const currentHead = current.head.trim().toLowerCase();
  const currentHash = reviewBodyHash(current.reviewBody);
  // A read failure grants nothing for that source but keeps the others (fail closed per source).
  const grantReviewBound = (sql: string, keyOf: (prKey: string, head: string) => string): void => {
    try {
      for (const a of data.source().db.all<{ head_sha: string; review_hash: string | null }>(sql, [prKey])) {
        // Acceptances of OTHER heads only feed the diff-identity carry, which has its own checks.
        if (a.head_sha.trim().toLowerCase() === currentHead && a.review_hash !== currentHash) continue;
        grants.set(keyOf(prKey, a.head_sha), a.head_sha);
      }
    } catch {
      // no grants from this source
    }
  };
  // app/closerLookAssessor.ts writes a pending accept row BEFORE it files the follow-up and posts the
  // acceptance comment, so only a FINISHED row (follow-up recorded + comment finalized) grants (#1524).
  grantReviewBound(
    "SELECT head_sha, review_hash FROM closer_look_assessments WHERE pr_key = ? AND decision = 'accept' AND followup_url IS NOT NULL AND followup_url <> '' AND comment_posted = 1",
    assessorGrantKey,
  );
  // The auto-accept row does not need `comment_posted`: a comment that landed with its response lost must
  // still count, so the gate can reconcile the row (`reconcileAcceptCommentPosted`).
  grantReviewBound(
    "SELECT head_sha, review_hash FROM auto_accept_decisions WHERE pr_key = ? AND decision = 'accept' AND followup_url IS NOT NULL AND followup_url <> ''",
    autoAcceptGrantKey,
  );
  return grants;
}
