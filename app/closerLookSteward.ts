// Steward-assessed Copilot "Needs a closer look" gates (issue #1358).
//
// A 🔵 "Needs a closer look" verdict with no open thread parks the PR on an assessment (issue #1037,
// app/humanAssessment.ts). That gate used to be human-only, and on agents-vm it was ~70% of all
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
//     ONLY when it carries the steward marker (`isStewardAcceptanceComment`); every other agent-posted
//     acceptance is ignored, so no other agent can launder a merge through the marker.
import type { DataLayer } from "@nanobpm/urban";
import { readEnv } from "./contracts.ts";
import {
  assessmentHeadFromQuestion,
  isStewardAcceptanceComment,
  isStewardAgentId,
  STEWARD_ACCEPTOR,
  STEWARD_AGENT_ID_PREFIX,
  STEWARD_ASSESSMENT_MARKER,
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

export { isStewardAcceptanceComment, isStewardAgentId, STEWARD_ACCEPTOR, STEWARD_AGENT_ID_PREFIX, STEWARD_ASSESSMENT_MARKER };

export type CloserLookAbstainCategory = "security" | "data-loss" | "breaking-change" | "design";

// Broad SENSITIVE-SURFACE nets (fail closed on paraphrase): a false abstain costs one human look, a
// false accept authorises a merge.
const ABSTAIN_RULES: readonly { category: CloserLookAbstainCategory; re: RegExp }[] = [
  {
    category: "security",
    re: /\b(?:secur\w*|vulnerab\w*|exploit\w*|inject\w*|xss|csrf|ssrf|credential\w*|secrets?|passwords?|tokens?|api[- ]?keys?|private[- ]?keys?|(?:un)?auth(?:n|z|enticat\w*|ori[sz]\w*)?|permission\w*|privilege\w*|access[- ]control|sandbox\w*|encrypt\w*|crypto\w*|leak\w*|sensitive)\b/i,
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
  for (const r of ABSTAIN_RULES) if (r.re.test(joined)) return r.category;
  return null;
}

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
}): CloserLookDecision {
  const { assessment, priorRounds, maxRounds } = input;
  if (priorRounds > maxRounds) {
    return {
      kind: "abstain",
      reason: `abstained: loop guard — the steward already assessed this PR's closer-look gate ${priorRounds}× (cap ${maxRounds}, incl. the default accept) and it escalated again; a human must decide`,
    };
  }
  const category = closerLookAbstainCategory([input.question, assessment?.findings, assessment?.reason, assessment?.instructions]);
  if (category !== null) {
    return { kind: "abstain", reason: `abstained: the closer-look finding touches ${category} — human-only` };
  }
  const capReached = priorRounds >= maxRounds;
  const followUps = (assessment?.followUps ?? []).filter((f) => typeof f === "string" && f.trim() !== "").map((f) => f.trim());
  if (capReached) {
    return {
      kind: "accept",
      reason: `round cap reached (${priorRounds}/${maxRounds} steward closer-look rounds) — accepting with deferred follow-ups${assessment?.reason ? `: ${assessment.reason}` : ""}`,
      followUps,
      capDefault: true,
    };
  }
  if (assessment === null) return { kind: "abstain", reason: "abstained: no closer-look assessment supplied — left for a human" };
  const reason = (assessment.reason ?? "").trim();
  if (assessment.action === "accept") {
    if (reason === "") return { kind: "abstain", reason: "abstained: accept carried no reason — left for a human" };
    return { kind: "accept", reason, followUps, capDefault: false };
  }
  if (assessment.action === "fix") {
    const instructions = (assessment.instructions ?? "").trim();
    if (instructions === "") return { kind: "abstain", reason: "abstained: send-back carried no concrete instructions — left for a human" };
    return { kind: "fix", answer: `fix: ${instructions}` };
  }
  return { kind: "abstain", reason: "abstained: unknown closer-look action — left for a human" };
}

/** Pure: the agent-attributed acceptance comment. Line 1 is the canonical marker
 *  `nano-assessment: accept <sha7> — reason`; it carries both the agent and the steward markers. */
export function stewardAssessmentComment(args: { head: string; reason: string; followUps: readonly string[] }): string {
  const sha7 = args.head.slice(0, 7);
  const reason = args.reason.replace(/\s+/g, " ").trim();
  const lines = [`nano-assessment: accept ${sha7} — ${reason}`, ""];
  lines.push("Assessed by the escalation steward (agent) on opted-in work — not a human decision.");
  if (args.followUps.length > 0) {
    lines.push("", "Residual findings deferred to:");
    for (const f of args.followUps) lines.push(`- ${f}`);
  }
  lines.push("", STEWARD_ASSESSMENT_MARKER, NANO_AGENT_COMMENT_MARKER);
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
