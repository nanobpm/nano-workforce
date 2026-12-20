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
  run_key?: string | null;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

/** A parked follow-up, as `/status` reports it. */
export interface ParkedFeature {
  subjectKey: string;
  waitsOnPr: string;
  /** The `prerequisite-wait` helper instance (lifecycle tracking only — cancelling it does NOT
   *  release the owning run). */
  processInstanceKey: string | null;
  /** The OWNING run's root process-instance key — the key to cancel the parked run with. Null when the
   *  engine did not report the helper's root. */
  runKey: string | null;
  since: string;
}

/** The case-insensitive identity of a PR key: GitHub treats `Owner/Repo#7` and `owner/repo#7` as the
 *  same PR, so every PR-key comparison here goes through this one fold. */
const prKeyIdentity = (key: string): string => key.toLowerCase();

const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);

/** Every distinct PR named in free text: a canonical PR URL or an `owner/repo#N` shorthand, plus a bare
 *  `#N` / `PR N` resolved against `repo` when given. Pure. */
export function prRefsIn(text: string, repo?: string | null): string[] {
  // Tokenise and hand every token to the ONE PR grammar (`parsePr`) — never a second shorthand regex.
  const tokens = text
    .split(/[\s()[\]{}<>,;"'`*]+/)
    .map((t) => t.replace(/[.:!?]+$/, ""))
    .filter((t) => t.length > 0);
  // GitHub owner/repo names are case-insensitive, so two spellings of one PR are ONE parent: dedupe on
  // the case-folded key, keeping the first spelling seen.
  const keys = new Map<string, string>();
  const add = (k: string) => {
    if (!keys.has(prKeyIdentity(k))) keys.set(prKeyIdentity(k), k);
  };
  for (const t of tokens) {
    const p = parsePr(t);
    if (p) add(p.prKey);
  }
  // Bare `#N` / `PR N` refs are collected ALONGSIDE qualified ones (the Set deduplicates), so a text
  // naming `o/r#7` and a bare `#8` stays ambiguous (two parents) instead of silently parking on one.
  const r = str(repo);
  if (r) {
    tokens.forEach((t, i) => {
      const prev = i > 0 ? tokens[i - 1].toLowerCase() : "";
      const num = /^#\d+$/.test(t) ? t.slice(1) : /^\d+$/.test(t) && (prev === "pr" || prev === "request") ? t : null;
      const p = num ? parsePr(`${r}#${num}`) : null;
      if (p) add(p.prKey);
    });
  }
  return [...keys.values()];
}

/** Wording that says the work is blocked on a PR that has not merged yet (the "wait or stack?" shape). */
const UNMERGED_PREREQUISITE =
  /\b(unmerged|not (?:yet )?merged|hasn'?t (?:been )?merged|has not (?:been )?merged|until .{0,80}\bmerge[sd]?\b|wait(?:ing)? (?:for|on|until) .{0,80}\bmerge|only exists? (?:on|in) .{0,80}\b(?:PR|pull request|branch))\b/i;

/** The prerequisite PR a finished implement attempt is blocked on, or null. Pure.
 *
 *  - The structured channel wins: `status: "waiting"` with a parseable `blockedOnPr`.
 *  - Otherwise an `escalated` (or `waiting` without a key) result whose question/summary names EXACTLY
 *    ONE PR and says it is unmerged. Ambiguous text (several PRs, no unmerged wording) returns null, so
 *    a genuine design question still reaches a human.
 *  - A candidate equal to the attempt's own reported `pr` is never a prerequisite (returns null). */
export function detectPrerequisite(input: {
  status?: unknown;
  blockedOnPr?: unknown;
  question?: unknown;
  summary?: unknown;
  repo?: unknown;
  /** The attempt's OWN reported PR (e.g. a preserved draft) — never its own prerequisite. */
  pr?: unknown;
}): string | null {
  const status = str(input.status)?.toLowerCase() ?? null;
  const ownPr = parsePr(str(input.pr) ?? "")?.prKey ?? null;
  // Case-insensitive: a differently-cased spelling of the attempt's own PR is still itself.
  const notSelf = (key: string | null): string | null =>
    key !== null && ownPr !== null && prKeyIdentity(key) === prKeyIdentity(ownPr) ? null : key;
  const explicit = parsePr(str(input.blockedOnPr) ?? "");
  if (explicit && (status === WAITING_STATUS || status === "escalated")) return notSelf(explicit.prKey);
  if (status !== WAITING_STATUS && status !== "escalated") return null;
  const text = [str(input.question), str(input.summary)].filter((s): s is string => s !== null).join("\n");
  if (!text || !UNMERGED_PREREQUISITE.test(text)) return null;
  const refs = prRefsIn(text, str(input.repo));
  // A self-prerequisite (the attempt's own draft PR) is rejected BEFORE parking, so its question
  // still reaches a human instead of the run waiting on its own unfinished PR.
  return refs.length === 1 ? notSelf(refs[0]) : null;
}

const table = (data: DataLayer) => data.source().db;

/** Record (or re-park) the subject → parent edge. Idempotent per `(subject, parent, owning implement-cell
 *  instance)`: several slices of one plan share a `subjectKey`, so the cell instance keeps their edges
 *  (and their settlements) apart. */
export function recordPrerequisite(
  data: DataLayer,
  e: { subjectKey: string; dependsOnKey: string; processKey: string | null; runKey?: string | null },
): PrerequisiteState {
  const ts = new Date().toISOString();
  // A settled edge is terminal: a late, boundary-interrupted probe never re-parks it.
  // A probe that could not resolve the root this time never erases a root an earlier probe recorded.
  table(data).run(
    `INSERT INTO feature_prerequisites (subject_key, depends_on_key, source, state, process_key, run_key, reason, created_at, updated_at)
     VALUES (?, ?, ?, 'parked', ?, ?, NULL, ?, ?)
     ON CONFLICT (subject_key, depends_on_key, process_key) DO UPDATE SET state = 'parked',
       run_key = COALESCE(excluded.run_key, feature_prerequisites.run_key),
       reason = NULL, updated_at = excluded.updated_at
     WHERE feature_prerequisites.state = 'parked'`,
    [e.subjectKey, e.dependsOnKey, PREREQUISITE_SOURCE, e.processKey ?? "", e.runKey ?? null, ts, ts],
  );
  // The edge's stored state AFTER the upsert: `parked`, or the terminal verdict an earlier probe
  // persisted (which the caller must replay — a redelivered probe never re-decides a settled edge).
  const row = table(data).all<{ state: string }>(
    "SELECT state FROM feature_prerequisites WHERE subject_key = ? AND depends_on_key = ? AND process_key = ?",
    [e.subjectKey, e.dependsOnKey, e.processKey ?? ""],
  )[0];
  const st = row?.state;
  return st === "merged" || st === "closed" || st === "timed_out" ? st : "parked";
}

/** The `reason` an earlier probe persisted with a settled edge's verdict — for an escalation, the
 *  exact question it raised (including "state UNKNOWN" evidence), so a redelivery replays it verbatim. */
export function readSettledReason(data: DataLayer, e: { subjectKey: string; dependsOnKey: string; processKey: string | null }): string | null {
  const row = table(data).all<{ reason: string | null }>(
    "SELECT reason FROM feature_prerequisites WHERE subject_key = ? AND depends_on_key = ? AND process_key = ? AND state <> 'parked'",
    [e.subjectKey, e.dependsOnKey, e.processKey ?? ""],
  )[0];
  return typeof row?.reason === "string" && row.reason !== "" ? row.reason : null;
}

/** Settle a parked edge once the probe has a verdict — only the edge owned by THIS cell instance.
 *  First verdict wins: an already-settled edge is never overwritten by a late stale probe. */
export function settlePrerequisite(
  data: DataLayer,
  e: {
    subjectKey: string;
    dependsOnKey: string;
    processKey: string | null;
    state: Exclude<PrerequisiteState, "parked">;
    reason?: string | null;
  },
): void {
  table(data).run(
    "UPDATE feature_prerequisites SET state = ?, reason = ?, updated_at = ? WHERE subject_key = ? AND depends_on_key = ? AND process_key = ? AND state = 'parked'",
    [e.state, e.reason ?? null, new Date().toISOString(), e.subjectKey, e.dependsOnKey, e.processKey ?? ""],
  );
}

/** Every follow-up currently parked behind an unmerged parent PR, oldest first. The owning
 *  `prerequisite-wait` instance is tracked through the manifest's `instanceTracking` binding on
 *  `feature_prerequisites.process_key`, so the framework reconciler records a TERMINATED fact in
 *  `_urban_instance_state` when the wait is cancelled (directly or with its parent run). That
 *  reconciler records terminal facts only, never ACTIVE snapshots, so a parked row is shown UNLESS its
 *  owner has a terminal fact — never "only while ACTIVE", which would hide every live wait. Best-effort:
 *  a store predating migration 179 reads as an empty queue. */
export function readParkedPrerequisites(data: DataLayer): ParkedFeature[] {
  let db: ReturnType<typeof table>;
  try {
    db = table(data);
  } catch {
    return [];
  }
  let liveFilter = "";
  try {
    db.all("SELECT 1 FROM _urban_instance_state LIMIT 0");
    liveFilter =
      " AND NOT EXISTS (SELECT 1 FROM _urban_instance_state s WHERE s.process_instance_key = p.process_key AND UPPER(s.state) IN ('TERMINATED', 'COMPLETED'))";
  } catch {
    // No lifecycle projection on this store — fall back to the stored state alone.
  }
  try {
    return db
      .all<FeaturePrerequisiteRow>(`SELECT p.* FROM feature_prerequisites p WHERE p.state = 'parked'${liveFilter} ORDER BY p.created_at, p.subject_key`)
      .map((r) => ({
        subjectKey: r.subject_key,
        waitsOnPr: r.depends_on_key,
        processInstanceKey: r.process_key ? r.process_key : null,
        runKey: r.run_key ? r.run_key : null,
        since: r.created_at,
      }));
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
export function prerequisiteQuestion(verdict: "closed" | "timed_out", parent: string, subject: string, stateUnknown = false): string {
  const url = parsePr(parent)?.url ?? parent;
  if (verdict === "timed_out" && stateUnknown)
    return `${subject} is still parked behind its prerequisite PR ${url}, and its merge could not be confirmed within the wait bound: the final GitHub read failed, so its current state is UNKNOWN (it may already have merged). Check that PR's current state before proceeding, then answer "stack" to build on its branch, give other guidance, or abandon.`;
  return verdict === "closed"
    ? `${subject} was parked behind its prerequisite PR ${url}, but that PR was CLOSED without merging, so the code this work builds on will not land. Answer with how to proceed (e.g. "stack on the closed branch", "implement it from main", or a different prerequisite), or abandon.`
    : `${subject} is still parked behind its prerequisite PR ${url}, which has not merged within the wait bound. Answer "stack" to build on that PR's branch now, give other guidance, or abandon.`;
}

/** The re-run instruction once the parent merged: start fresh from the base branch. */
export function resumeNudge(parent: string): string {
  const url = parsePr(parent)?.url ?? parent;
  return `\n\n---\n\n**Prerequisite merged.** This run was parked behind ${url}, which has now MERGED. Fetch the base branch again and build on its latest state — the code you were waiting for is there now. Do not report \`waiting\` for that PR again.`;
}
