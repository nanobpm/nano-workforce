// "Needs a closer look" with no open thread: ONE human assessment request per head, never an agent
// fix round (issue #1176, superseding the agent-round/re-review sequence of issue #1145).
//
// A head-current 🔵 "Needs a closer look" verdict with no open thread and no open-issue count is a
// request for a HUMAN assessment (issue #1037). No agent push can clear it — every new head gets a
// fresh review free to say the same thing — so dispatching agent rounds for it only burned turns on
// replies that changed nothing (jwulf/friction#20). This module is the ONE place that decides, per
// PR, whether the converge-gate raises the assessment escalation for a head:
//
//   - escalate          — no escalation was raised for this head yet: raise exactly one, asking for
//                         `nano-assessment: accept <sha>`, and record the head.
//   - already-escalated — this head was already escalated: do NOT re-raise and do NOT dispatch a fix
//                         round; park on the review wait until a new head/verdict or the human's
//                         acceptance moves the PR on.
//
// A clean pass of the gate clears the row, so a later, unrelated closer-look verdict is escalated again.
import type { DataLayer } from "@nanobpm/urban";
import { newerGeneration, type TxExec } from "./readinessWait.ts";

// 'escalated' — the human assessment was raised for `head` (the token is on the escalation path).
// 'awaiting'  — a later same-head pass parked the token on `gw-assessment-wait`; ONLY in this phase
//               does the poller release it on an accept comment or a new head (issue #1176).
export type CloserLookPhase = "escalated" | "awaiting";

export interface CloserLookState {
  phase: CloserLookPhase;
  head: string;
  /** The converge-gate job that entered this phase, and its result (JSON). Persisted with the phase
   *  in ONE write so a redelivery of that same job (the worker died before completion was accepted)
   *  replays the original result instead of advancing the sequence a second time. */
  jobKey?: string;
  result?: string;
  /** The run (engine process instance key) that parked an 'awaiting' row. Every read of the
   *  'awaiting' phase checks it against the PR's current run ({@link ownedAssessmentWait}); a row
   *  without an owner, or owned by another instance, is never an assessment wait. */
  owner?: string;
}

/** The converge-gate result shape a closer-look step persists and replays. */
export interface CloserLookResult {
  convergeBlocked: boolean;
  convergeBlockReason?: string;
  convergeAckOnly?: boolean;
  reviewStale?: boolean;
  reviewWaitCutoff?: string;
  operatorFeedbackBrief?: string;
  assessmentPending?: boolean;
  /** The per-wait `readiness-ready` correlation key the park armed (issue #1407). */
  readinessWaitKey?: string;
}

/** Pure: the persisted result to replay when `jobKey` is a redelivery of the job that wrote `state`
 *  (null when it is not, or the stored result is unreadable — then the sequence proceeds normally). */
export function replayCloserLook(state: CloserLookState | null, jobKey: string | undefined, owner?: string | null): CloserLookResult | null {
  if (!state?.result || !jobKey || state.jobKey !== jobKey) return null;
  // A row owned by another run is never replayed for this one (job keys are per-instance anyway).
  if (owner != null && state.owner !== undefined && state.owner !== owner) return null;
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
  const pending = bool("assessmentPending");
  if (pending !== undefined) out.assessmentPending = pending;
  const waitKey = str("readinessWaitKey");
  if (waitKey !== undefined && waitKey !== "") out.readinessWaitKey = waitKey;
  return out;
}

export type CloserLookStep = "escalate" | "already-escalated";

/** Pure: the next step for a closer-look verdict on `head`, given the PR's recorded state. */
export function nextCloserLookStep(state: CloserLookState | null, head: string): CloserLookStep {
  if (state !== null && sameHead(state.head, head)) return "already-escalated";
  return "escalate";
}

/** Same commit, tolerating an abbreviated SHA on either side; blank never matches. */
export function sameHead(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  return x !== "" && y !== "" && (x.startsWith(y) || y.startsWith(x));
}

/** Prefix of the poller's new-head release trigger (issue #1176). */
export const NEW_HEAD_TRIGGER = "new head ";

/** Pure: the 'awaiting' row as the assessment wait of run `owner` (the PR row's current
 *  `process_key`), or null. Fails closed: an ownerless row (pre-#1176-owner data), a row parked by
 *  another instance (a cancelled or replaced run), or an unknown current run is NOT a wait. */
export function ownedAssessmentWait(state: CloserLookState | null, owner: string | null | undefined): CloserLookState | null {
  if (state === null || state.phase !== "awaiting") return null;
  if (state.owner === undefined || owner == null || state.owner !== String(owner)) return null;
  return state;
}

/** Pure: the closer-look state to persist after the poller releases an 'awaiting' row on `trigger`.
 *  A NEW-HEAD release demotes the row to 'escalated' (KEEPING the replay fields, so a redelivery of
 *  the parking job whose completion was not yet accepted still replays `assessmentPending`): the gate on the
 *  new head may return early as reviewStale without touching the row, and a row left 'awaiting' on
 *  the old head would make every later poll pass re-release on the same "new head" — hot-looping
 *  the gate instead of waiting for a fresh review. An accept release keeps the row (the gate clears
 *  it on its clean pass). Returns null when no write is needed. */
export function afterAssessmentRelease(state: CloserLookState, trigger: string): CloserLookState | null {
  if (state.phase !== "awaiting" || !trigger.startsWith(NEW_HEAD_TRIGGER)) return null;
  return { ...state, phase: "escalated" };
}

/** Pure: the state to persist when a converge-gate pass (job `jobKey`) starts while the row may be
 *  'awaiting' — any gate entry means the assessment wait has exited, so demote it to 'escalated'
 *  (head kept, replay fields dropped). Null when no write is needed: not awaiting, or `jobKey` is a
 *  redelivery of the very job that parked (it must replay its stored result). */
export function endAssessmentWait(state: CloserLookState | null, jobKey: string | undefined): CloserLookState | null {
  if (state === null || state.phase !== "awaiting") return null;
  if (jobKey !== undefined && state.jobKey === jobKey) return null;
  // An OLDER gate delivery entering after a newer job parked this wait (#1593 review) does not own its
  // exit: engine job keys are monotonic, so a key not strictly newer than the parking job's is stale.
  if (jobKey !== undefined && state.jobKey !== undefined && !newerGeneration(jobKey, state.jobKey)) return null;
  return { phase: "escalated", head: state.head };
}

/** Pure: is `current` still the SAME assessment wait the poller sampled as `sampled` (issue #1176
 *  review)? The poller's GitHub reads are async; if the re-check timer fires meanwhile, the gate
 *  re-enters, demotes the row and may park on an ORDINARY review wait. A release computed from the
 *  stale sample must then publish nothing, or the shared `readiness-ready` would release that
 *  ordinary wait without a fresh review. Same phase 'awaiting', head and parking job ⇒ still ours. */
export function isSameAssessmentWait(sampled: CloserLookState, current: CloserLookState | null): boolean {
  return current !== null && current.phase === "awaiting" && sampled.phase === "awaiting" && current.head === sampled.head && (current.jobKey ?? null) === (sampled.jobKey ?? null) && (current.owner ?? null) === (sampled.owner ?? null);
}

/** Read the PR's closer-look state (null when absent or unreadable). */
export function readCloserLook(data: DataLayer, prKey: string): CloserLookState | null {
  try {
    const row = data
      .source()
      .db.all<{ phase: string; head_sha: string; job_key: string | null; result: string | null; process_key: string | null }>("SELECT phase, head_sha, job_key, result, process_key FROM closer_look_rounds WHERE pr_key = ?", [prKey])[0];
    if (!row) return null;
    // Rows from the retired #1145 sequence ('agent-round' / 're-review') read as absent.
    if (row.phase !== "escalated" && row.phase !== "awaiting") return null;
    const state: CloserLookState = { phase: row.phase, head: row.head_sha };
    if (row.job_key) state.jobKey = row.job_key;
    if (row.result) state.result = row.result;
    if (row.process_key) state.owner = row.process_key;
    return state;
  } catch {
    return null;
  }
}

const UPSERT_CLOSER_LOOK_SQL =
  "INSERT INTO closer_look_rounds (pr_key, phase, head_sha, job_key, result, process_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(pr_key) DO UPDATE SET phase = excluded.phase, head_sha = excluded.head_sha, job_key = excluded.job_key, result = excluded.result, process_key = excluded.process_key, updated_at = excluded.updated_at";
const upsertParams = (prKey: string, state: CloserLookState) => [prKey, state.phase, state.head, state.jobKey ?? null, state.result ?? null, state.owner ?? null, new Date().toISOString()];

/** Record (upsert) the PR's closer-look phase. */
export function writeCloserLook(data: DataLayer, prKey: string, state: CloserLookState): void {
  data.source().db.run(UPSERT_CLOSER_LOOK_SQL, upsertParams(prKey, state));
}

/** Record (upsert) the closer-look phase INSIDE a held transaction (#1593 review), so it commits or
 * rolls back atomically with the fenced row/key transition it belongs to. */
export async function writeCloserLookIn(q: TxExec, prKey: string, state: CloserLookState): Promise<void> {
  await q.exec(UPSERT_CLOSER_LOOK_SQL, upsertParams(prKey, state));
}

/** Demote the 'awaiting' record parked by `parkedJobKey` to `state` INSIDE a held transaction (#1593
 * review) — conditional on that SAME wait still being recorded, so an exit computed from a stale read
 * can never overwrite a newer park's record. */
export async function demoteAssessmentWaitIn(q: TxExec, prKey: string, parkedJobKey: string | undefined, state: CloserLookState): Promise<void> {
  const jk = parkedJobKey ?? null;
  await q.exec(
    "UPDATE closer_look_rounds SET phase = ?, head_sha = ?, job_key = ?, result = ?, process_key = ?, updated_at = ? WHERE pr_key = ? AND phase = 'awaiting' AND ((? IS NULL AND job_key IS NULL) OR job_key = ?)",
    // Persist the replay fields `state` carries (a new-head release keeps the parking job's key,
    // result and owner for lost-ack replay); an exit that supplies none clears them (#1593 review).
    [state.phase, state.head, state.jobKey ?? null, state.result ?? null, state.owner ?? null, new Date().toISOString(), prKey, jk, jk],
  );
}

/** Retire the PR's 'awaiting' row unless it is owned by `keepOwner` (issue #1176): demote it to
 *  'escalated' (keeping the head, so the per-head escalation dedupe survives) and drop its owner.
 *  Called on cancel (`keepOwner` null: retire whatever is parked) and on resubmit (`keepOwner` = the
 *  new run). Best-effort: no table ⇒ nothing to retire. */
export function retireAssessmentWait(data: DataLayer, prKey: string, keepOwner: string | null): void {
  try {
    data
      .source()
      .db.run(
        "UPDATE closer_look_rounds SET phase = 'escalated', process_key = NULL, updated_at = ? WHERE pr_key = ? AND phase = 'awaiting' AND (? IS NULL OR process_key IS NULL OR process_key <> ?)",
        [new Date().toISOString(), prKey, keepOwner, keepOwner],
      );
  } catch {
    // No table/row: nothing to retire.
  }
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

/** The `readiness-ready` wait key the parking job recorded in its persisted result (issue #1407), or
 * `undefined` when none was armed (a pre-#1407 record, or a park without a job key). */
export function recordedReadinessWaitKey(state: CloserLookState | null): string | undefined {
  if (!state?.result) return undefined;
  try {
    const parsed: unknown = JSON.parse(state.result);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const key: unknown = Reflect.get(parsed, "readinessWaitKey");
    return typeof key === "string" && key !== "" ? key : undefined;
  } catch {
    return undefined;
  }
}
