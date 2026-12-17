// Issue #1384 — park a follow-up behind its unmerged parent PR, resume it when the parent merges.
//
// When an implement agent finds that its subject code exists only on an UNMERGED pull request, it used
// to escalate "wait or stack?". Answering "wait" ended the run with no work done and the next dispatch
// escalated again, so the operator kept a manual re-dispatch list. Instead, the implement cell now:
//
//   1. detects the prerequisite (`detectPrerequisite`): the agent's structured `status: "waiting"` +
//      `blockedOnPr: owner/repo#N`, or — for an agent that still escalates — a question that names
//      exactly one PR as the unmerged prerequisite;
//   2. records the edge in `feature_prerequisites` (source `prerequisite`, state `parked`) and parks on a
//      bounded probe loop (`pr.prerequisite-probe`, modelled in implement-cell.bpmn);
//   3. resumes from the base branch when the parent MERGES, escalates ONCE when it is CLOSED unmerged,
//      and escalates when it stays open past the wait bound (the last-attempt probe).
//
// `readParkedPrerequisites` is the ONE projection `/status` (`nwf status`) reads to show the queue.
import type { DataLayer } from "@nanobpm/urban";
import { parsePr } from "./prParse.ts";

export const PREREQUISITE_SOURCE = "prerequisite";

/** The agent result status that means "my subject exists only on an unmerged PR — park me". */
export const WAITING_STATUS = "waiting";

export type PrerequisiteState = "parked" | "merged" | "closed" | "timed_out";

export interface FeaturePrerequisiteRow {
  subject_key: string;
  depends_on_key: string;
  source: string;
  state: string;
  process_key: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

/** A parked follow-up, as `/status` reports it. */
export interface ParkedFeature {
  subjectKey: string;
  waitsOnPr: string;
  processInstanceKey: string | null;
  since: string;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);

/** Every distinct PR named in free text: a canonical PR URL or an `owner/repo#N` shorthand, plus a bare
 *  `#N` / `PR N` resolved against `repo` when given. Pure. */
export function prRefsIn(text: string, repo?: string | null): string[] {
  // Tokenise and hand every token to the ONE PR grammar (`parsePr`) — never a second shorthand regex.
  const tokens = text
    .split(/[\s()[\]{}<>,;"'`*]+/)
    .map((t) => t.replace(/[.:!?]+$/, ""))
    .filter((t) => t.length > 0);
  const keys = new Set<string>();
  for (const t of tokens) {
    const p = parsePr(t);
    if (p) keys.add(p.prKey);
  }
  const r = str(repo);
  if (r && keys.size === 0) {
    tokens.forEach((t, i) => {
      const prev = i > 0 ? tokens[i - 1].toLowerCase() : "";
      const num = /^#\d+$/.test(t) ? t.slice(1) : /^\d+$/.test(t) && (prev === "pr" || prev === "request") ? t : null;
      const p = num ? parsePr(`${r}#${num}`) : null;
      if (p) keys.add(p.prKey);
    });
  }
  return [...keys];
}

/** Wording that says the work is blocked on a PR that has not merged yet (the "wait or stack?" shape). */
const UNMERGED_PREREQUISITE =
  /\b(unmerged|not (?:yet )?merged|hasn'?t (?:been )?merged|has not (?:been )?merged|until .{0,80}\bmerge[sd]?\b|wait(?:ing)? (?:for|on|until) .{0,80}\bmerge|only exists? (?:on|in) .{0,80}\b(?:PR|pull request|branch)|stack(?:ed)? on)\b/i;

/** The prerequisite PR a finished implement attempt is blocked on, or null. Pure.
 *
 *  - The structured channel wins: `status: "waiting"` with a parseable `blockedOnPr`.
 *  - Otherwise an `escalated` (or `waiting` without a key) result whose question/summary names EXACTLY
 *    ONE PR and says it is unmerged. Ambiguous text (several PRs, no unmerged wording) returns null, so
 *    a genuine design question still reaches a human. */
export function detectPrerequisite(input: {
  status?: unknown;
  blockedOnPr?: unknown;
  question?: unknown;
  summary?: unknown;
  repo?: unknown;
}): string | null {
  const status = str(input.status)?.toLowerCase() ?? null;
  const explicit = parsePr(str(input.blockedOnPr) ?? "");
  if (explicit && (status === WAITING_STATUS || status === "escalated")) return explicit.prKey;
  if (status !== WAITING_STATUS && status !== "escalated") return null;
  const text = [str(input.question), str(input.summary)].filter((s): s is string => s !== null).join("\n");
  if (!text || !UNMERGED_PREREQUISITE.test(text)) return null;
  const refs = prRefsIn(text, str(input.repo));
  return refs.length === 1 ? refs[0] : null;
}

const table = (data: DataLayer) => data.source().db;

/** Record (or re-park) the subject → parent edge. Idempotent per `(subject, parent)`. */
export function recordPrerequisite(
  data: DataLayer,
  e: { subjectKey: string; dependsOnKey: string; processKey: string | null },
): void {
  const ts = new Date().toISOString();
  table(data).run(
    `INSERT INTO feature_prerequisites (subject_key, depends_on_key, source, state, process_key, reason, created_at, updated_at)
     VALUES (?, ?, ?, 'parked', ?, NULL, ?, ?)
     ON CONFLICT (subject_key, depends_on_key) DO UPDATE SET state = 'parked', process_key = excluded.process_key,
       reason = NULL, updated_at = excluded.updated_at`,
    [e.subjectKey, e.dependsOnKey, PREREQUISITE_SOURCE, e.processKey, ts, ts],
  );
}

/** Settle a parked edge once the probe has a verdict. */
export function settlePrerequisite(
  data: DataLayer,
  e: { subjectKey: string; dependsOnKey: string; state: Exclude<PrerequisiteState, "parked">; reason?: string | null },
): void {
  table(data).run(
    "UPDATE feature_prerequisites SET state = ?, reason = ?, updated_at = ? WHERE subject_key = ? AND depends_on_key = ?",
    [e.state, e.reason ?? null, new Date().toISOString(), e.subjectKey, e.dependsOnKey],
  );
}

/** Every follow-up currently parked behind an unmerged parent PR, oldest first. Best-effort: a store
 *  predating migration 178 reads as an empty queue. */
export function readParkedPrerequisites(data: DataLayer): ParkedFeature[] {
  try {
    return table(data)
      .all<FeaturePrerequisiteRow>("SELECT * FROM feature_prerequisites WHERE state = 'parked' ORDER BY created_at, subject_key")
      .map((r) => ({ subjectKey: r.subject_key, waitsOnPr: r.depends_on_key, processInstanceKey: r.process_key, since: r.created_at }));
  } catch {
    return [];
  }
}

/** The probe's routing verdict. `open` loops (or, on the last attempt, escalates as `timed_out`). */
export type ProbeVerdict = "merged" | "closed" | "open" | "timed_out";

/** Classify the parent PR's GitHub state. Pure. An unreadable PR (`null`) reads `open` — keep waiting;
 *  the wait is bounded by the cell's boundary timer, so a persistent read failure still escalates. */
export function classifyParent(st: { merged: boolean; state: string } | null, lastAttempt: boolean): ProbeVerdict {
  if (st?.merged) return "merged";
  if (st && st.state.toLowerCase() === "closed") return "closed";
  return lastAttempt ? "timed_out" : "open";
}

/** The escalation question for a parent that will not merge (closed) or has not merged in time. */
export function prerequisiteQuestion(verdict: "closed" | "timed_out", parent: string, subject: string): string {
  const url = parsePr(parent)?.url ?? parent;
  return verdict === "closed"
    ? `${subject} was parked behind its prerequisite PR ${url}, but that PR was CLOSED without merging, so the code this work builds on will not land. Answer with how to proceed (e.g. "stack on the closed branch", "implement it from main", or a different prerequisite), or abandon.`
    : `${subject} is still parked behind its prerequisite PR ${url}, which has not merged within the wait bound. Answer "stack" to build on that PR's branch now, give other guidance, or abandon.`;
}

/** The re-run instruction once the parent merged: start fresh from the base branch. */
export function resumeNudge(parent: string): string {
  const url = parsePr(parent)?.url ?? parent;
  return `\n\n---\n\n**Prerequisite merged.** This run was parked behind ${url}, which has now MERGED. Fetch the base branch again and build on its latest state — the code you were waiting for is there now. Do not report \`waiting\` for that PR again.`;
}
