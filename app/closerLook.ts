// "Needs a closer look" with no open thread: agent answers first, one re-review, then a human
// (issue #1145).
//
// Issue #1037 sent every head-current 🔵 "Needs a closer look" verdict with no open thread straight to
// a human. That became the most frequent escalation. The verdict usually names a concern in the
// review body that the round agent can fix or answer with evidence. So the converge-gate now walks a
// fixed sequence per PR, and this module is the ONE place that decides the next step:
//
//   1. agent-round — first closer-look verdict: block as a recoverable (ack-only) round and inject
//      {@link CLOSER_LOOK_BRIEF} into the review-round prompt. The agent fixes the concern or posts a
//      PR comment answering it with evidence.
//   2. re-review — the agent answered without pushing (same head): re-request the Copilot review once
//      on that head and wait for the fresh verdict. (If the agent PUSHED, the new head's review is
//      already the fresh verdict, so this step is skipped.)
//   3. escalate — the fresh verdict still says "Needs a closer look": the existing single human
//      assessment (`nano-assessment: accept <sha>` stays the escape hatch).
//
// A clean pass of the gate clears the row, so a later, unrelated closer-look verdict gets the whole
// sequence again. The human escalation happens at most once per head: the escalate step only fires
// after a fresh verdict, and the human's answer is what moves the PR on.
import type { DataLayer } from "@nanobpm/urban";

export type CloserLookPhase = "agent-round" | "re-review";

export interface CloserLookState {
  phase: CloserLookPhase;
  head: string;
  /** The converge-gate job that entered this phase, and its result (JSON). Persisted with the phase
   *  in ONE write so a redelivery of that same job (the worker died before completion was accepted)
   *  replays the original result instead of advancing the sequence a second time. */
  jobKey?: string;
  result?: string;
}

/** The converge-gate result shape a closer-look step persists and replays. */
export interface CloserLookResult {
  convergeBlocked: boolean;
  convergeBlockReason?: string;
  convergeAckOnly?: boolean;
  reviewStale?: boolean;
  reviewWaitCutoff?: string;
  operatorFeedbackBrief?: string;
}

/** Pure: the persisted result to replay when `jobKey` is a redelivery of the job that wrote `state`
 *  (null when it is not, or the stored result is unreadable — then the sequence proceeds normally). */
export function replayCloserLook(state: CloserLookState | null, jobKey: string | undefined): CloserLookResult | null {
  if (!state?.result || !jobKey || state.jobKey !== jobKey) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(state.result);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = new Map(Object.entries(parsed));
  const blocked = o.get("convergeBlocked");
  if (typeof blocked !== "boolean") return null;
  const out: CloserLookResult = { convergeBlocked: blocked };
  const str = (k: string) => {
    const v = o.get(k);
    return typeof v === "string" ? v : undefined;
  };
  const bool = (k: string) => {
    const v = o.get(k);
    return typeof v === "boolean" ? v : undefined;
  };
  const reason = str("convergeBlockReason");
  if (reason !== undefined) out.convergeBlockReason = reason;
  const ackOnly = bool("convergeAckOnly");
  if (ackOnly !== undefined) out.convergeAckOnly = ackOnly;
  const stale = bool("reviewStale");
  if (stale !== undefined) out.reviewStale = stale;
  const cutoff = str("reviewWaitCutoff");
  if (cutoff !== undefined) out.reviewWaitCutoff = cutoff;
  const brief = str("operatorFeedbackBrief");
  if (brief !== undefined) out.operatorFeedbackBrief = brief;
  return out;
}

export type CloserLookStep = "agent-round" | "re-review" | "escalate";

/** Pure: the next step for a closer-look verdict on `head`, given the PR's recorded state. */
export function nextCloserLookStep(state: CloserLookState | null, head: string): CloserLookStep {
  if (state === null) return "agent-round";
  if (state.phase === "agent-round" && sameHead(state.head, head)) return "re-review";
  // agent-round + a new head: the agent pushed, and this verdict is the re-review of its push.
  // re-review: the fresh verdict on the re-requested head is still closer-look.
  return "escalate";
}

function sameHead(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x !== "" && y !== "" && (x.startsWith(y) || y.startsWith(x));
}

/** The prompt text injected into the review-round agent for the agent-round step. */
export const CLOSER_LOOK_BRIEF = [
  "",
  "",
  "---",
  "",
  '## Copilot says "Needs a closer look" — answer it (issue #1145)',
  "",
  'The latest Copilot review of the current head has the overall verdict **"Needs a closer look"**, but',
  "no open review thread. Copilot often puts its concerns in the review BODY (the overview) without inline",
  "threads, so:",
  "",
  "1. Read the latest Copilot review body in full (`gh api repos/<repo>/pulls/<n>/reviews` — the newest",
  "   review by Copilot) and list each concern it states.",
  "2. For each concern, either FIX it in code (commit with `git commit -s` and push), or post ONE PR",
  "   comment (`gh pr comment`) that answers every concern with evidence: tests you ran and their result,",
  "   your reasoning, and links to the code that handles it.",
  "3. If a concern needs a product or design decision you cannot make, say so in that comment and",
  "   finish with `status: \"needs_input\"` and the question.",
  "4. If you only answered with evidence (no push), finish with `status: \"converged\"`. If you pushed,",
  "   finish with `status: \"addressed\"`.",
  "",
  "Do NOT request a Copilot review yourself: the app re-requests it once on the current head. If the",
  "fresh verdict still says \"Needs a closer look\", the PR goes to one human assessment.",
].join("\n");

/** Read the PR's closer-look state (null when absent or unreadable). */
export function readCloserLook(data: DataLayer, prKey: string): CloserLookState | null {
  try {
    const row = data
      .source()
      .db.all<{ phase: string; head_sha: string; job_key: string | null; result: string | null }>("SELECT phase, head_sha, job_key, result FROM closer_look_rounds WHERE pr_key = ?", [prKey])[0];
    if (!row) return null;
    if (row.phase !== "agent-round" && row.phase !== "re-review") return null;
    const state: CloserLookState = { phase: row.phase, head: row.head_sha };
    if (row.job_key) state.jobKey = row.job_key;
    if (row.result) state.result = row.result;
    return state;
  } catch {
    return null;
  }
}

/** Record (upsert) the PR's closer-look phase. */
export function writeCloserLook(data: DataLayer, prKey: string, state: CloserLookState): void {
  data
    .source()
    .db.run(
      "INSERT INTO closer_look_rounds (pr_key, phase, head_sha, job_key, result, updated_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(pr_key) DO UPDATE SET phase = excluded.phase, head_sha = excluded.head_sha, job_key = excluded.job_key, result = excluded.result, updated_at = excluded.updated_at",
      [prKey, state.phase, state.head, state.jobKey ?? null, state.result ?? null, new Date().toISOString()],
    );
}

/** Forget the PR's closer-look state (the gate passed). */
export function clearCloserLook(data: DataLayer, prKey: string): void {
  data.source().db.run("DELETE FROM closer_look_rounds WHERE pr_key = ?", [prKey]);
}

/** The state store the converge-gate uses; injectable for tests. */
export interface CloserLookStore {
  read(prKey: string): CloserLookState | null;
  write(prKey: string, state: CloserLookState): void;
  clear(prKey: string): void;
}

/** The DB-backed store over the app's data layer. */
export function dbCloserLookStore(data: DataLayer): CloserLookStore {
  return {
    read: (k) => readCloserLook(data, k),
    write: (k, s) => writeCloserLook(data, k, s),
    clear: (k) => {
      try {
        clearCloserLook(data, k);
      } catch {
        // No table/row: nothing to clear.
      }
    },
  };
}
