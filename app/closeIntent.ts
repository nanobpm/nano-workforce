// Issue #1782: the close-intent state machine for the close+reopen fresh-head-run nudge.
//
// ONE durable record per PR (`pr_close_intents`) says nwf is closing, or has closed, the PR. It replaces
// the `reopen-pending:` / `reopen-closed:` string markers that lived in `pull_requests.fresh_head_run_head`
// next to ordinary completed heads and draft-toggle markers. Those markers were run-scoped, so every owner
// replacement, resubmission, rollback and OPEN/CLOSED observation had to move or settle them, and each
// interleaving that got it wrong erased, duplicated or stranded the only durable evidence of an in-flight
// close (PR #1770 review). The record here is keyed by PR, never by run: changing the owner does not touch
// it, so that class of defect cannot occur.
//
//   none ──request──▶ close-requested ──confirmClosed──▶ closed-observed
//     ▲                    │  (close disproven, or stale and PR open)     │ (reopen confirmed, or PR read open)
//     └────────────────────┴──────────────────── settle ◀─────────────────┘
//
// Every transition is ONE conditional statement on the expected state and head, so it is idempotent and a
// racing writer can only lose (0 rows changed), never corrupt the record. This module is the only writer.
import { randomUUID } from "node:crypto";
import type { DataLayer } from "@nanobpm/urban";
import { TERMINAL_STATUSES } from "./deliveryStatuses.ts";
import { PR_TRACKING_RELATION } from "./planRollups.ts";
import { serialSection } from "./serialTx.ts";
import { now } from "./serviceConfig.ts";

export const CLOSE_INTENT_TABLE = "pr_close_intents";
/** The durable close-attempt history (PR #1791 review): one row per request generation, in order. */
export const CLOSE_ATTEMPT_TABLE = "pr_close_attempts";

export type CloseIntentState = "close-requested" | "closed-observed";

export interface CloseIntent {
  pr_key: string;
  state: CloseIntentState;
  /** The head SHA the nudge was for. */
  head: string;
  requested_at: string;
  updated_at: string;
  /** Close evidence (PR #1780): the earliest time nwf's own close could have landed. `null` = none recorded,
   * and an evidence-less confirmed close never authorises a reopen (fail closed: the merge path escalates). */
  closed_since_ms: number | null;
  /** The id of nwf's own `closed` timeline event, when it was read. */
  closed_event_id: number | null;
  /** The unique generation of the close attempt (PR #1791 review). A head SHA alone does not identify an
   * attempt: an expired request retried for the SAME head must never be confirmed, settled or reopened by
   * the earlier attempt's late cleanup. `null` only for a row converted from a legacy marker. */
  request_id: string | null;
}

/** The close evidence a confirmed close carries; every recovery reopen is bound to it, so a later
 * same-account manual re-close is never reopened on the authority of nwf's earlier close. */
export interface CloseEvidence {
  closedSinceMs: number;
  closedEventId?: number;
  /** Issue #1865: when the confirming timeline read that found nwf's own `closed` event was taken. Unset
   * without such a read, so the close-attempt history never records an unobserved closure. */
  observedAt?: string;
}

/** The evidence-bound reopen (`reopenPullRequestWithRetry`'s shape): it re-reads the PR's last closer and
 * runs `stillOwns` immediately before `gh pr reopen`. */
export type EvidenceReopen = (repo: string, number: number, closedSinceMs: number, closedEventId?: number, stillOwns?: () => Promise<boolean>) => Promise<boolean>;

/** Which tracking view and statuses decide that the PR's owner is no longer live. */
export interface LiveOwnerCheck {
  trackingRelation: string;
  terminalStatuses: readonly string[];
}

/** How long a `close-requested` intent counts as possibly in flight. An OPEN read inside this window may
 * be taken before GitHub applies the close (PR #1770 review), so it must not settle the intent. After it,
 * an OPEN PR proves the close never landed (the request crashed or failed) and the intent is dropped. */
export const CLOSE_REQUEST_LEASE_MS = 10 * 60 * 1000;

/** Issue #1865: stamps a close attempt's timing in the history, once (the first observation wins). Only
 * called where the close-intent machine already made the deciding read, so it costs no GitHub call.
 * `first_closed_at` (a confirming CLOSED read) and `dropped_never_closed_at` (an OPEN read past the lease)
 * give the request → CLOSED latency distribution the lease is measured against. Caller holds the queue. */
// PR #1928 review: a stamp is a MEASUREMENT, never part of the correctness transition. It runs only AFTER the
// transition it measures has committed, opens no transaction (an awaiting BEGIN on the shared connection could
// roll back another handler's unqueued write), and a failure is logged and swallowed, so a timing write can
// never block a close confirmation, a recovery reopen, or a settle. A lost sample only undercounts.
async function stampAttempt(
  data: Db,
  prKey: string,
  attempt: string | null | undefined | (() => Promise<string | null | undefined>),
  column: "first_closed_at" | "dropped_never_closed_at",
  ts: string,
): Promise<void> {
  // The request id may be resolved lazily (a lookup), INSIDE the best-effort guard: a failed timing-only
  // lookup must never change the result of the transition it measures (PR #1928 review).
  let requestId: string | null | undefined;
  try {
    requestId = typeof attempt === "function" ? await attempt() : attempt;
    if (requestId === null || requestId === undefined) return;
    await data.open().exec(`UPDATE "${CLOSE_ATTEMPT_TABLE}" SET "${column}" = ? WHERE "pr_key" = ? AND "request_id" = ? AND "${column}" IS NULL`, [ts, prKey, requestId]);
  } catch (e) {
    console.warn(`[close-intent] ${prKey}: could not record ${column} for request ${requestId} (sample lost): ${e instanceof Error ? e.message : String(e)}`);
  }
}

type Db = Pick<DataLayer, "open" | "table">;

/** A process-wide count of close-intent write attempts (PR #1791 review). Every writer in this module bumps
 * it BEFORE its statement, so a reader that samples it, awaits something slow (a GitHub re-read) and
 * samples it again knows whether ANY transition — even a full request → close → reopen → settle cycle
 * that leaves no row behind — could have landed in between. This module is the only writer, so the
 * epoch is a complete fence for in-process transitions. */
let closeIntentEpoch = 0;
function bumpEpoch(): void {
  closeIntentEpoch++;
}
/** The current transition epoch (for fencing; see {@link closedPrIsGone}). */
export function closeIntentTransitionEpoch(): number {
  return closeIntentEpoch;
}

function isState(v: unknown): v is CloseIntentState {
  return v === "close-requested" || v === "closed-observed";
}

/** Reads the PR's close intent, `null` when there is none. Reads through the table gateway (writes go
 * through the conditional statements below). */
export async function readCloseIntent(data: Pick<DataLayer, "table">, prKey: string): Promise<CloseIntent | null> {
  const r = await data.table<Record<string, unknown>>(CLOSE_INTENT_TABLE, "pr_key").get(prKey);
  if (!r || !isState(r.state)) return null;
  return {
    pr_key: String(r.pr_key),
    state: r.state,
    head: String(r.head),
    requested_at: String(r.requested_at),
    updated_at: String(r.updated_at),
    closed_since_ms: evidenceNumber(r.closed_since_ms),
    closed_event_id: evidenceNumber(r.closed_event_id),
    request_id: typeof r.request_id === "string" && r.request_id !== "" ? r.request_id : null,
  };
}

function evidenceNumber(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function cleanEvidence(e: CloseEvidence | undefined): { since: number | null; id: number | null } {
  if (e === undefined) return { since: null, id: null };
  const since = Number.isFinite(e.closedSinceMs) && e.closedSinceMs >= 0 ? Math.trunc(e.closedSinceMs) : null;
  const id = e.closedEventId !== undefined && Number.isSafeInteger(e.closedEventId) && e.closedEventId >= 0 ? e.closedEventId : null;
  return { since, id: since === null ? null : id };
}

/** none → close-requested. Written BEFORE the close. `owner` (when given) must still own the PR row, so a
 * run replaced since its verdict does not start a close. Refused (returns `false`) when an intent already
 * exists, or when `ownerLive` is given and the PR's owner is no longer live (checked in the SAME statement
 * against the tracking view, so a run cancelled since the caller's check cannot close a PR no live job
 * would then reopen). An existing intent always vetoes: the caller reconciles it before nudging again. */
export async function requestClose(
  data: Db,
  prKey: string,
  head: string,
  opts: { owner?: string | number | null; requireLiveOwner?: { trackingRelation: string; terminalStatuses: readonly string[] }; requestId?: string } = {},
): Promise<boolean> {
  const requestId = opts.requestId ?? newCloseRequestId();
  const ts = now();
  const live = opts.requireLiveOwner;
  const liveSql = live
    ? ` AND NOT EXISTS (SELECT 1 FROM "${live.trackingRelation}" t WHERE t."pr_key" = ? AND t."derived_status" IN (${live.terminalStatuses.map(() => "?").join(", ")}))`
    : "";
  const ownerSql = opts.owner !== undefined ? ` AND EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ? AND p."process_key" IS ?)` : "";
  // Through the process-wide queue (PR #1791 review): every `data.open()` shares ONE SQLite connection, so
  // an autocommitted insert issued while another handler's `serialTx` is open would JOIN that transaction
  // and vanish with its rollback, after `onClosing` had already authorised the GitHub close. Queued, the
  // intent is committed before this returns, so a close is never in flight without its recovery evidence.
  bumpEpoch();
  return await serialSection(async () => {
    // Bumped AGAIN at the write (PR #1791 review): a transition queued before a reader sampled the epoch
    // must still fence that reader when it executes during the reader's await.
    bumpEpoch();
    const res = await data
      .open()
      .exec(
        `INSERT INTO "${CLOSE_INTENT_TABLE}" ("pr_key", "state", "head", "requested_at", "updated_at", "request_id") SELECT ?, 'close-requested', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM "${CLOSE_INTENT_TABLE}" WHERE "pr_key" = ?) AND NOT EXISTS (SELECT 1 FROM "pull_requests" p JOIN "${CLOSE_ATTEMPT_TABLE}" x ON x."pr_key" = p."pr_key" AND x."request_id" = ${TERMINAL_CLAIM_ID} WHERE p."pr_key" = ?)${ownerSql}${liveSql}`,
        [prKey, head, ts, ts, requestId, prKey, prKey, ...(opts.owner !== undefined ? [prKey, opts.owner] : []), ...(live ? [prKey, ...live.terminalStatuses] : [])],
      );
    if ((res?.changed ?? 0) === 0) return false;
    // Record the attempt's generation in the durable history, in the same queued section, so a delayed
    // confirmation of an older attempt can tell it was superseded after this intent is settled.
    await data.open().exec(`INSERT OR IGNORE INTO "${CLOSE_ATTEMPT_TABLE}" ("pr_key", "request_id", "requested_at") VALUES (?, ?, ?)`, [prKey, requestId, ts]);
    return true;
  });
}

/** close-requested(head) → closed-observed. Written once the close is confirmed, with the close `evidence`
 * (PR #1780) when it was read. Idempotent: an intent already `closed-observed` for the head returns `true`
 * (and gains the evidence if it had none; recorded evidence is never replaced). A confirmed close with NO intent row (it was
 * dropped while the close was in flight) is recorded too: the PR is closed by nwf and must never read as
 * a person's close. A confirmed close takes over another attempt's unconfirmed `close-requested` row (see
 * the body). Returns `false` only when another attempt's CONFIRMED close holds the PR. */
export async function confirmClosed(data: Db, prKey: string, head: string, evidence?: CloseEvidence, requestId?: string): Promise<boolean> {
  const ev = cleanEvidence(evidence);
  const gen = generationClause(requestId);
  // A confirmed close whose intent row is gone is ALWAYS recorded, even for a superseded attempt (PR #1791
  // interleaving test): if attempt A's close lands after A's request was settled and a newer nudge
  // completed, the PR is closed by nwf and this confirmation is the only evidence that it owes a reopen.
  // Dropping it strands the PR closed and lets `closedPrIsGone` abandon the run. Recording it is safe for
  // the newer nudge's head: the row keeps A's generation, and `recordNudgedHeadUnqueued` refuses to record
  // a head whose attempt predates a newer completed nudge, so the recovery reopen settles A without
  // overwriting the newer head.
  // A confirmed close also TAKES OVER another attempt's unconfirmed `close-requested` row (PR #1791
  // interleaving test): if attempt A's close lands late, after its request was dropped and attempt B
  // requested, the PR is closed by A. Refusing A's confirmation there left B's request as the only record,
  // which B then settles when its own close is refused (already closed), stranding the PR closed with no
  // recovery evidence. The row takes A's head, generation and evidence, so only A's recovery acts on it;
  // B's request is parked in the `pending_*` columns, and settling A's row restores it (B's close may
  // still land after A's reopen). A `closed-observed` row is never taken over: its own confirmed close
  // already carries the recovery evidence.
  // Queued for the same reason as {@link requestClose}: the confirmed close is the only evidence nwf owes a
  // reopen, so it must never ride (and roll back with) another handler's open transaction.
  bumpEpoch();
  return await serialSection(async () => {
    bumpEpoch();
    const ts = now();
    const up = await data
      .open()
      .exec(
        `UPDATE "${CLOSE_INTENT_TABLE}" SET ${TAKEOVER_SQL}, "state" = 'closed-observed', "head" = ?, "request_id" = COALESCE(?, "request_id"), "closed_since_ms" = ?, "closed_event_id" = ?, "updated_at" = ? WHERE "pr_key" = ? AND ("state" = 'close-requested' OR ("head" = ?${gen.sql} AND "state" = 'closed-observed' AND "closed_since_ms" IS NULL AND ? IS NOT NULL))`,
        [...takeoverParams(head, requestId), head, requestId ?? null, ev.since, ev.id, ts, prKey, head, ...gen.params, ev.since],
      );
    if ((up?.changed ?? 0) > 0) {
      if (evidence?.observedAt) await stampAttempt(data, prKey, requestId ?? (async () => (await readCloseIntent(data, prKey))?.request_id), "first_closed_at", evidence.observedAt);
      return true;
    }
    // The confirming attempt may be the request PARKED by a takeover (PR #1791 review): its close landed
    // while the takeover's reopen was still in flight. Record the confirmation and evidence WITH the parked
    // request, so settling the takeover restores it as `closed-observed` and its recovery reopen is
    // authorised; rejecting it would restore an evidence-less request that strands the app-closed PR.
    const parked = await data
      .open()
      .exec(
        `UPDATE "${CLOSE_INTENT_TABLE}" SET "pending_confirmed" = 1, "pending_closed_since_ms" = CASE WHEN "pending_confirmed" = 1 AND "pending_closed_since_ms" IS NOT NULL THEN "pending_closed_since_ms" ELSE ? END, "pending_closed_event_id" = CASE WHEN "pending_confirmed" = 1 AND "pending_closed_since_ms" IS NOT NULL THEN "pending_closed_event_id" ELSE ? END, "updated_at" = ? WHERE "pr_key" = ? AND "pending_head" = ?${requestId === undefined ? "" : ` AND "pending_request_id" = ?`}`,
        [ev.since, ev.id, ts, prKey, head, ...gen.params],
      );
    if ((parked?.changed ?? 0) > 0) {
      if (evidence?.observedAt) await stampAttempt(data, prKey, requestId, "first_closed_at", evidence.observedAt);
      return true;
    }
    await data
      .open()
      .exec(
        `INSERT INTO "${CLOSE_INTENT_TABLE}" ("pr_key", "state", "head", "requested_at", "updated_at", "closed_since_ms", "closed_event_id", "request_id") SELECT ?, 'closed-observed', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM "${CLOSE_INTENT_TABLE}" WHERE "pr_key" = ?)`,
        [prKey, head, ts, ts, ev.since, ev.id, requestId ?? newCloseRequestId(), prKey],
      );
    const cur = await readCloseIntent(data, prKey);
    const ok = cur !== null && cur.state === "closed-observed" && cur.head === head && (requestId === undefined || cur.request_id === requestId);
    if (ok && evidence?.observedAt) await stampAttempt(data, prKey, cur?.request_id, "first_closed_at", evidence.observedAt);
    return ok;
  });
}

/** Any state → none, only while the record still matches `head` and one of `states`. Returns whether this
 * call removed it (`false` = already settled or replaced by another nudge — idempotent). */
export async function settleCloseIntent(data: Db, prKey: string, head: string, states: readonly CloseIntentState[], requestId?: string): Promise<boolean> {
  if (states.length === 0) return false;
  const gen = generationClause(requestId);
  bumpEpoch();
  return await serialSection(async () => {
    bumpEpoch();
    const where = `"pr_key" = ? AND "head" = ?${gen.sql} AND "state" IN (${states.map(() => "?").join(", ")})`;
    if (await settleRow(data, where, [prKey, head, ...gen.params, ...states])) return true;
    if (!states.includes("close-requested")) return false;
    // A request parked by a takeover (see confirmClosed) is settled by dropping it from the parking slot.
    const parked = await data
      .open()
      .exec(`UPDATE "${CLOSE_INTENT_TABLE}" SET ${CLEAR_PENDING_SQL} WHERE "pr_key" = ? AND "pending_head" = ?${requestId === undefined ? "" : ` AND "pending_request_id" = ?`} AND "pending_confirmed" IS NULL`, [prKey, head, ...gen.params]);
    return (parked?.changed ?? 0) > 0;
  });
}

/** Saves the row's own unconfirmed request into the `pending_*` slot when a DIFFERENT attempt's confirmed
 * close takes it over (params: {@link takeoverParams}). SQLite evaluates every SET expression against the
 * pre-update row. */
const TAKEOVER_SQL = [
  ...["head", "request_id", "requested_at"].map((c) => `"pending_${c}" = CASE WHEN "state" = 'close-requested' AND NOT ("head" = ? AND (? IS NULL OR "request_id" IS ?)) THEN "${c}" ELSE "pending_${c}" END`),
  // A freshly parked request is unconfirmed: it was `close-requested` when taken over.
  ...["confirmed", "closed_since_ms", "closed_event_id"].map((c) => `"pending_${c}" = CASE WHEN "state" = 'close-requested' AND NOT ("head" = ? AND (? IS NULL OR "request_id" IS ?)) THEN NULL ELSE "pending_${c}" END`),
].join(", ");

/** Empties the parking slot (the parked request and any confirmation recorded for it). */
const CLEAR_PENDING_SQL = ["head", "request_id", "requested_at", "confirmed", "closed_since_ms", "closed_event_id"].map((c) => `"pending_${c}" = NULL`).join(", ");
function takeoverParams(head: string, requestId: string | undefined): (string | null)[] {
  const r = requestId ?? null;
  return Array.from({ length: 6 }, () => [head, r, r]).flat();
}

/** Settles the intent row(s) matching `where`: a row holding a request parked by a takeover is turned back
 * into that request's `close-requested` intent; any other row is deleted. Caller holds the queue. */
async function settleRow(data: Db, where: string, params: unknown[]): Promise<boolean> {
  // Delete FIRST: a restored row could itself match `where` (same head, no generation bound) and must survive.
  const deleted = await data.open().exec(`DELETE FROM "${CLOSE_INTENT_TABLE}" WHERE ${where} AND "pending_request_id" IS NULL`, params);
  const restored = await data
    .open()
    .exec(
      `UPDATE "${CLOSE_INTENT_TABLE}" SET "state" = CASE WHEN "pending_confirmed" = 1 THEN 'closed-observed' ELSE 'close-requested' END, "head" = "pending_head", "request_id" = "pending_request_id", "requested_at" = "pending_requested_at", "updated_at" = ?, "closed_since_ms" = CASE WHEN "pending_confirmed" = 1 THEN "pending_closed_since_ms" END, "closed_event_id" = CASE WHEN "pending_confirmed" = 1 THEN "pending_closed_event_id" END, ${CLEAR_PENDING_SQL} WHERE ${where} AND "pending_request_id" IS NOT NULL`,
      [now(), ...params],
    );
  return (restored?.changed ?? 0) + (deleted?.changed ?? 0) > 0;
}

/** History rows written by a COMPLETED nudge. Only these supersede an older attempt (PR #1791 review): a
 * newer request that was refused or settled as a no-op never nudged, so it must not discard an older
 * attempt's confirmed-close evidence or completed head. */
const NUDGE_PREFIX = "nudge:";

/** Matches a completed-nudge row `n` other than the bound attempt's own (params: its request id). */
const COMPLETED_NUDGE_SQL = `n."request_id" LIKE '${NUDGE_PREFIX}%' AND n."request_id" <> '${NUDGE_PREFIX}' || ?`;

/** The ORDER of a completed-nudge row `n` (PR #1791 review): a close completion (`nudge:<requestId>`) is
 * ordered by its ORIGINATING request's sequence, not by when it completed — a superseded attempt A whose
 * late confirmation completes after attempt B requested is still OLDER than B. A standalone toggle/ready
 * nudge has no originating request and is ordered by its own (completion) sequence. A recorded attempt
 * whose own request row is missing is ordered before every completed nudge (fail closed: never overwrite). */
const NUDGE_ORDER_SQL = `COALESCE((SELECT o."seq" FROM "${CLOSE_ATTEMPT_TABLE}" o WHERE o."pr_key" = n."pr_key" AND o."request_id" = substr(n."request_id", ${NUDGE_PREFIX.length + 1})), n."seq")`;

/** A fresh, unique close-attempt generation. */
export function newCloseRequestId(): string {
  return randomUUID();
}

/** Binds a statement to one attempt's generation when it is known (`undefined` = any generation). */
function generationClause(requestId: string | undefined): { sql: string; params: string[] } {
  return requestId === undefined ? { sql: "", params: [] } : { sql: ` AND "request_id" = ?`, params: [requestId] };
}

/** The COMPLETED nudge (PR #1791 review): records `head` as nudged and settles the matching intent in ONE
 * queued section, recording FIRST. A crash or failed write between the two therefore leaves the head
 * recorded with the intent still present (the next OPEN pass settles it idempotently), never an intent
 * deleted with the head unrecorded (which would close/reopen the same SHA again). A failed record throws
 * before anything is settled. Returns whether this call settled the intent. */
export async function completeNudge(data: Db, prKey: string, head: string, states: readonly CloseIntentState[], requestId?: string): Promise<boolean> {
  if (states.length === 0) return false;
  const gen = generationClause(requestId);
  return await serialSection(async () => {
    // Validate the matching intent FIRST (PR #1791 review): a delayed completion whose intent was already
    // settled or replaced must record nothing, or it would overwrite a newer completed head.
    const match = await data
      .open()
      .query(`SELECT 1 FROM "${CLOSE_INTENT_TABLE}" WHERE "pr_key" = ? AND "head" = ?${gen.sql} AND "state" IN (${states.map(() => "?").join(", ")})`, [prKey, head, ...gen.params, ...states]);
    if (match.length === 0) return false;
    bumpEpoch();
    await recordNudgedHeadUnqueued(data, prKey, head, requestId);
    return await settleRow(data, `"pr_key" = ? AND "head" = ?${gen.sql} AND "state" IN (${states.map(() => "?").join(", ")})`, [prKey, head, ...gen.params, ...states]);
  });
}

/** What an OPEN read of the PR means for its intent. Pure. */
export type OpenObservation =
  /** No intent: nothing to reconcile. */
  | { kind: "none" }
  /** The close may still be in flight: keep the intent, take no action on the PR this pass. */
  | { kind: "in-flight"; intent: CloseIntent }
  /** The nudge ran (closed, then reopened): settle and record `head` as nudged. */
  | { kind: "nudged"; intent: CloseIntent }
  /** The close never landed: settle and let the nudge be retried. */
  | { kind: "never-closed"; intent: CloseIntent };

export function classifyOpenObservation(intent: CloseIntent | null, nowMs: number, leaseMs: number = CLOSE_REQUEST_LEASE_MS): OpenObservation {
  if (intent === null) return { kind: "none" };
  if (intent.state === "closed-observed") return { kind: "nudged", intent };
  const requested = Date.parse(intent.requested_at);
  if (Number.isFinite(requested) && nowMs - requested < leaseMs) return { kind: "in-flight", intent };
  return { kind: "never-closed", intent };
}

/** Reconciles the intent against an OPEN read of the PR, from any stage (merge wait, review wait,
 * incident). Settles a `closed-observed` intent (the nudge ran) and a stale `close-requested` one (the
 * close never landed); keeps an in-flight request. Returns the observation acted on.
 *
 * The caller's OPEN read may PREDATE the intent it would settle (PR #1791 review): a concurrent nudge can
 * close the PR and reach `closed-observed` between that read and this one. So the intent is sampled FIRST,
 * OPEN is then re-confirmed by `confirmOpen` (a fresh GitHub read taken after the sample), and the settle
 * is bound to the sampled version (state, head, timestamps). A fresh read that is not OPEN, or an intent
 * that changed since the sample, settles nothing: the evidence is kept for the next pass. */
export async function observeOpen(data: Db, prKey: string, confirmOpen: () => Promise<boolean>, nowMs: number = Date.now()): Promise<OpenObservation> {
  const obs = classifyOpenObservation(await readCloseIntent(data, prKey), nowMs);
  if (obs.kind === "none") {
    await revokeStaleTerminalClaim(data, prKey, confirmOpen, nowMs);
    return obs;
  }
  if (obs.kind !== "nudged" && obs.kind !== "never-closed") return obs;
  if (!(await confirmOpen().catch(() => false))) return { kind: "in-flight", intent: obs.intent };
  const i = obs.intent;
  // A completed nudge records its head BEFORE the intent is deleted, in the same queued section (PR #1791
  // review): a failure between them leaves the intent for the next pass, never an unrecorded head.
  // Bound to the sampled version (state, head, timestamps AND generation): validated inside the queued
  // section BEFORE anything is recorded (PR #1791 review), so a changed intent records no head.
  const where = `"pr_key" = ? AND "head" = ? AND "state" = ? AND "requested_at" = ? AND "updated_at" = ? AND "request_id" IS ?`;
  const params = [prKey, i.head, i.state, i.requested_at, i.updated_at, i.request_id];
  const res = await serialSection(async () => {
    const match = await data.open().query(`SELECT 1 FROM "${CLOSE_INTENT_TABLE}" WHERE ${where}`, params);
    if (match.length === 0) return false;
    bumpEpoch();
    if (obs.kind === "nudged") await recordNudgedHeadUnqueued(data, prKey, i.head, i.request_id ?? undefined);
    const settled = await settleRow(data, where, params);
    // Issue #1865: stamped only AFTER the settle committed, so no drop is recorded for a still-live request.
    if (settled && obs.kind === "never-closed") await stampAttempt(data, prKey, i.request_id, "dropped_never_closed_at", now());
    return settled;
  });
  return res ? obs : { kind: "in-flight", intent: i };
}

/** Revokes the CURRENT owner's terminal claim when its retirement evidently never finished (PR #1791
 * review): the PR is confirmed OPEN again, the owner is still live, and the claim is older than the close
 * lease. A caller that committed the claim but crashed before retiring the run would otherwise leave that
 * live owner with a permanent veto on `requestClose`. The lease keeps an in-flight retirement (seconds
 * after its claim) from racing a new close; the delete is re-checked in the serialized transition queue. */
async function revokeStaleTerminalClaim(data: Db, prKey: string, confirmOpen: () => Promise<boolean>, nowMs: number): Promise<void> {
  const cutoff = new Date(nowMs - CLOSE_REQUEST_LEASE_MS).toISOString();
  const live = LIVE_OWNER;
  const where = `"pr_key" = ? AND "requested_at" <= ? AND "request_id" = (SELECT ${TERMINAL_CLAIM_ID} FROM "pull_requests" p WHERE p."pr_key" = ?) AND NOT EXISTS (SELECT 1 FROM "${live.trackingRelation}" t WHERE t."pr_key" = ? AND t."derived_status" IN (${live.terminalStatuses.map(() => "?").join(", ")}))`;
  const params = [prKey, cutoff, prKey, prKey, ...live.terminalStatuses];
  const stale = await data.open().query(`SELECT 1 FROM "${CLOSE_ATTEMPT_TABLE}" WHERE ${where}`, params);
  if (stale.length === 0) return;
  if (!(await confirmOpen().catch(() => false))) return;
  await serialSection(async () => {
    bumpEpoch();
    if ((await readCloseIntent(data, prKey)) !== null) return;
    await data.open().exec(`DELETE FROM "${CLOSE_ATTEMPT_TABLE}" WHERE ${where}`, params);
  });
}

/** What a CLOSED read of the PR means. `reopen`: nwf closed it and owes a reopen. `unknown`: nwf asked to
 * close it but never confirmed the close, so it may be a person's close (never reopen, never abandon:
 * escalate). `none`: no intent, an ordinary close. Pure. */
export function classifyClosedObservation(intent: CloseIntent | null): "reopen" | "unknown" | "none" {
  if (intent === null) return "none";
  return intent.state === "closed-observed" ? "reopen" : "unknown";
}

/** THE gate every path that would treat a CLOSED read as terminal (abandon the run, end the loop, release
 * a wave) must pass (PR #1791 review). The PR is gone only when a SUCCESSFUL intent read finds no intent
 * AND a fresh GitHub read taken AFTER that read still says CLOSED: recovery can reopen the PR and settle
 * its intent between the caller's CLOSED read and the intent lookup. A failed intent read or re-read
 * propagates (never authorises abandonment); an open/ambiguous re-read returns `false`.
 *
 * The decision is FENCED against transitions during the re-read (PR #1791 review): a close intent
 * committed while `reconfirmClosed` is awaited makes its CLOSED answer nwf's own close, not a terminal
 * one. The transition epoch is sampled before the intent read and re-checked after the re-read, and the
 * intent is read again: any intervening write (including a full close/reopen/settle cycle that leaves no
 * row) means `false` — not gone this pass; the next pass decides on settled state. */
export async function closedPrIsGone(data: Db, prKey: string, reconfirmClosed: () => Promise<boolean>, expectedOwner?: string | null): Promise<boolean> {
  const epoch = closeIntentEpoch;
  if ((await readCloseIntent(data, prKey)) !== null) return false;
  if (!(await reconfirmClosed())) return false;
  // Await the final read FIRST, then check the epoch with no await after it (PR #1791 review): a close
  // starting while that read's continuation is queued has already bumped the epoch, so it still fences.
  const finalIntent = await readCloseIntent(data, prKey);
  if (finalIntent !== null || closeIntentEpoch !== epoch) return false;
  // CLAIM the terminal decision in the shared serialized transition (PR #1791 review): the caller acts on
  // `true` only after further awaits, so a bare boolean would leave a window in which `requestClose` commits
  // for the still-live owner and the abandonment then strands that app-closed PR. The tombstone, written in
  // the same queue as every intent write and re-checked against the epoch there, makes the terminal claim
  // and a close request for the SAME owner mutually exclusive: whichever lands first wins.
  return await serialSection(async () => {
    if (closeIntentEpoch !== epoch) return false;
    if ((await readCloseIntent(data, prKey)) !== null) return false;
    // Re-check AFTER the awaited lookup (PR #1791 review): a transition that ran during it (e.g. a late
    // confirmation) must fence the claim, or its evidence would be discarded as superseded.
    if (closeIntentEpoch !== epoch) return false;
    // OWNER-bound (PR #1791 review): a caller acting for a specific run tombstones only while that run still
    // owns the row, so an old run's liveness check never blocks a replacement's close requests. The old run
    // may still end its OWN loop (its terminal bookkeeping already skips a row it no longer owns).
    const owner = expectedOwner === undefined ? "" : ` AND CAST(p."process_key" AS TEXT) IS ?`; // null-safe: `null` = expected no owner
    const ownerParams = expectedOwner === undefined ? [] : [expectedOwner];
    await data
      .open()
      .exec(
        `INSERT OR IGNORE INTO "${CLOSE_ATTEMPT_TABLE}" ("pr_key", "request_id", "requested_at") SELECT ?, ${TERMINAL_CLAIM_ID}, ? FROM "pull_requests" p WHERE p."pr_key" = ?${owner} AND NOT EXISTS (SELECT 1 FROM "${CLOSE_ATTEMPT_TABLE}" x WHERE x."pr_key" = ? AND x."request_id" = ${TERMINAL_CLAIM_ID})`,
        [prKey, now(), prKey, ...ownerParams, prKey],
      );
    // RENEW an existing same-owner claim (PR #1791 review): reusing an expired tombstone with its old
    // `requested_at` would let OPEN reconciliation revoke it at once while this retirement is still running.
    await data
      .open()
      .exec(
        `UPDATE "${CLOSE_ATTEMPT_TABLE}" SET "requested_at" = ? WHERE "pr_key" = ? AND "request_id" = (SELECT ${TERMINAL_CLAIM_ID} FROM "pull_requests" p WHERE p."pr_key" = ?${owner})`,
        [now(), prKey, prKey, ...ownerParams],
      );
    // Re-check after the awaited claim writes (PR #1791 review): a transition that ran during them fences
    // the claim on EVERY successful return, owner-bound or not.
    if (closeIntentEpoch !== epoch) return false;
    if (expectedOwner === undefined) return true;
    // A superseded observation is NOT a terminal decision (PR #1791 review): when resubmission replaced the
    // sampled owner, the owner-conditional claim inserts nothing, and the replacement holds no claim that
    // blocks its close requests — so authorising the caller's abandonment would strand it. Only a claim held
    // for the sampled owner (just written, or already present) authorises `true`; otherwise stay pending.
    const held = await data
      .open()
      .query(
        `SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = ? AND CAST(p."process_key" AS TEXT) IS ? AND EXISTS (SELECT 1 FROM "${CLOSE_ATTEMPT_TABLE}" x WHERE x."pr_key" = p."pr_key" AND x."request_id" = ${TERMINAL_CLAIM_ID})`,
        [prKey, expectedOwner],
      );
    return held.length > 0 && closeIntentEpoch === epoch;
  });
}

/** The terminal-claim tombstone's generation id for the PR's CURRENT owner (`p` = its `pull_requests` row):
 * scoped to the owner, so a replacement run (a new `process_key`) may nudge again. */
const TERMINAL_CLAIM_ID = `'terminal:' || p."pr_key" || '#' || COALESCE(p."process_key", '')`;

/** The ONE liveness rule for close-intent writes and recovery reopens: the PR's tracked run is not terminal. */
export const LIVE_OWNER: LiveOwnerCheck = { trackingRelation: PR_TRACKING_RELATION, terminalStatuses: TERMINAL_STATUSES };

/** The merge stage's liveness rule: it legitimately runs on a `converged` row, so only a cancelled
 * (`abandoned`) or `merged` run counts as gone there. */
export const MERGE_STAGE_LIVE_OWNER: LiveOwnerCheck = { trackingRelation: PR_TRACKING_RELATION, terminalStatuses: ["abandoned", "merged"] };

/** The guard every reopen re-runs immediately before `gh pr reopen` (PR #1780): this PR still holds an
 * intent for `head` in one of `states`, and its owner is still live. An intent settled, or a run
 * cancelled, while the closer evidence was being read therefore never reopens the PR. */
export function closeIntentGuard(
  data: Pick<DataLayer, "open">,
  prKey: string,
  head: string,
  states: readonly CloseIntentState[],
  live: LiveOwnerCheck,
  requestId?: string | (() => string | undefined),
): () => Promise<boolean> {
  return async () => {
    if (states.length === 0) return false;
    const gen = generationClause(typeof requestId === "function" ? requestId() : requestId);
    const rows = await data
      .open()
      .query(
        `SELECT 1 FROM "${CLOSE_INTENT_TABLE}" WHERE "pr_key" = ? AND "head" = ?${gen.sql} AND "state" IN (${states.map(() => "?").join(", ")}) AND NOT EXISTS (SELECT 1 FROM "${live.trackingRelation}" t WHERE t."pr_key" = ? AND t."derived_status" IN (${live.terminalStatuses.map(() => "?").join(", ")}))`,
        [prKey, head, ...gen.params, ...states, prKey, ...live.terminalStatuses],
      );
    return rows.length > 0;
  };
}

/** THE recovery reopen of a PR nwf closed (every path — poller, review wait, merge worker — goes through
 * here). Only a `closed-observed` intent WITH close evidence authorises it: the reopen is bound to that
 * evidence and to {@link closeIntentGuard}. On success the intent is settled and the head recorded.
 * Returns whether the PR was reopened; `false` (no evidence, refused, failed) leaves the intent for the
 * merge path to escalate on. */
export async function reopenNwfClosed(data: Db, intent: CloseIntent, reopen: EvidenceReopen, repo: string, number: number, live: LiveOwnerCheck): Promise<boolean> {
  if (classifyClosedObservation(intent) !== "reopen" || intent.closed_since_ms === null) return false;
  const gen = intent.request_id ?? undefined;
  const guard = closeIntentGuard(data, intent.pr_key, intent.head, ["closed-observed"], live, gen);
  const reopened = await reopen(repo, number, intent.closed_since_ms, intent.closed_event_id ?? undefined, guard).catch(() => false);
  if (reopened) {
    await completeNudge(data, intent.pr_key, intent.head, ["closed-observed"], gen).catch(() => false);
    return true;
  }
  return await reopenParkedConfirmed(data, intent, reopen, repo, number, live);
}

/** Recovery for a CONFIRMED request parked under the takeover row (PR #1791 review). If the takeover's
 * reopen landed but its completion was lost (a restart), and the parked attempt then closed and confirmed,
 * the PR's last close is the PARKED attempt's: the takeover's evidence is refused forever. So the reopen is
 * retried bound to the parked attempt's own evidence, guarded on the row still holding exactly that pair.
 * On success both settle in order — the takeover (its reopen evidently landed before the parked close),
 * which restores the parked attempt, then the parked attempt, so the newer head is recorded last. An
 * unconfirmed or evidence-less parked request never authorises a reopen. */
async function reopenParkedConfirmed(data: Db, intent: CloseIntent, reopen: EvidenceReopen, repo: string, number: number, live: LiveOwnerCheck): Promise<boolean> {
  const bound = `"pr_key" = ? AND "head" = ? AND "request_id" IS ? AND "state" = 'closed-observed' AND "pending_confirmed" = 1`;
  const rows = await data
    .open()
    .query<Record<string, unknown>>(`SELECT "pending_head", "pending_request_id", "pending_closed_since_ms", "pending_closed_event_id" FROM "${CLOSE_INTENT_TABLE}" WHERE ${bound}`, [intent.pr_key, intent.head, intent.request_id]);
  const p = rows[0];
  if (p === undefined) return false;
  const since = evidenceNumber(p.pending_closed_since_ms);
  const pHead = typeof p.pending_head === "string" ? p.pending_head : null;
  const pId = typeof p.pending_request_id === "string" && p.pending_request_id !== "" ? p.pending_request_id : null;
  if (since === null || pHead === null || pId === null) return false;
  const guard = async (): Promise<boolean> => {
    const still = await data
      .open()
      .query(
        `SELECT 1 FROM "${CLOSE_INTENT_TABLE}" WHERE ${bound} AND "pending_head" = ? AND "pending_request_id" = ? AND NOT EXISTS (SELECT 1 FROM "${live.trackingRelation}" t WHERE t."pr_key" = ? AND t."derived_status" IN (${live.terminalStatuses.map(() => "?").join(", ")}))`,
        [intent.pr_key, intent.head, intent.request_id, pHead, pId, intent.pr_key, ...live.terminalStatuses],
      );
    return still.length > 0;
  };
  const reopened = await reopen(repo, number, since, evidenceNumber(p.pending_closed_event_id) ?? undefined, guard).catch(() => false);
  if (!reopened) return false;
  await completeNudge(data, intent.pr_key, intent.head, ["closed-observed"], intent.request_id ?? undefined).catch(() => false);
  await completeNudge(data, intent.pr_key, pHead, ["closed-observed"], pId).catch(() => false);
  return true;
}

/** Draft-toggle markers that share `fresh_head_run_head` with the nudged head (they are recovery evidence
 * of their own, so recording a head never overwrites one). */
export const TOGGLE_MARKER_LIKE: readonly string[] = ["toggle-pending:%", "toggle-converted:%"];

/** Records `head` as the head the fresh-head-run nudge ran for, unless the row holds a draft-toggle marker.
 * Run-independent on purpose: the nudge belongs to the PR, whichever run owns it now.
 *
 * Exception (PR #1791 review): an intent-only `toggle-pending:<head>@…` marker for the SAME head is the
 * refused toggle whose `ready-or-reopen` fallback this nudge was; the completed nudge supersedes it, so it
 * is replaced. Left behind, the next OPEN pass would read the unchanged transition count, clear it and
 * nudge the same head again. A `toggle-converted:` marker (a convert that may strand a draft) and any
 * marker for another head are never overwritten. */
export async function recordNudgedHead(data: Db, prKey: string, head: string): Promise<void> {
  await serialSection(() => recordNudgedHeadUnqueued(data, prKey, head));
}

/** THE completion record of a toggle/ready nudge (PR #1791 review): supersedes every earlier close attempt
 * AND records `head` in ONE queued section. Split in two, a close attempt's completion could land between
 * them and its head be overwritten by this one, or a crash between them could leave older attempts
 * superseded with the head unrecorded. Unlike {@link recordNudgedHead} it replaces a draft-toggle marker:
 * the toggle it records is the one that marker tracked. */
export async function recordCompletedToggleNudge(data: Db, prKey: string, head: string): Promise<void> {
  bumpEpoch();
  await serialSection(async () => {
    bumpEpoch();
    const ts = now();
    await data.open().exec(`INSERT INTO "${CLOSE_ATTEMPT_TABLE}" ("pr_key", "request_id", "requested_at") VALUES (?, ?, ?)`, [prKey, `${NUDGE_PREFIX}${newCloseRequestId()}`, ts]);
    await data.open().exec(`UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ?`, [head, ts, prKey]);
  });
}

/** {@link recordNudgedHead}'s statement, for callers already holding the queue. */
async function recordNudgedHeadUnqueued(data: Db, prKey: string, head: string, requestId?: string): Promise<void> {
  const own = `toggle-pending:${head}@`;
  // Fenced against NEWER generations (PR #1791 review): when the nudge being recorded belongs to attempt
  // `requestId` and a later COMPLETED nudge (a newer close's completion, or a toggle/ready nudge) is in
  // the durable history, that later nudge's head is the newer one, so this older head is NOT recorded. The
  // caller still settles its intent (the PR is open again, so no reopen evidence is lost).
  if (requestId !== undefined) {
    const newer = await data
      .open()
      .query(
        `SELECT 1 FROM "${CLOSE_ATTEMPT_TABLE}" n WHERE n."pr_key" = ? AND ${COMPLETED_NUDGE_SQL} AND ${NUDGE_ORDER_SQL} > COALESCE((SELECT a."seq" FROM "${CLOSE_ATTEMPT_TABLE}" a WHERE a."request_id" = ? AND a."pr_key" = ?), -1)`,
        [prKey, requestId, requestId, prKey],
      );
    if (newer.length > 0) return;
    // This attempt's nudge COMPLETED: record it in the history so it supersedes every older attempt.
    await data.open().exec(`INSERT OR IGNORE INTO "${CLOSE_ATTEMPT_TABLE}" ("pr_key", "request_id", "requested_at") VALUES (?, ?, ?)`, [prKey, `${NUDGE_PREFIX}${requestId}`, now()]);
  }
  await data
    .open()
    .exec(
      `UPDATE "pull_requests" SET "fresh_head_run_head" = ?, "updated_at" = ? WHERE "pr_key" = ? AND ("fresh_head_run_head" IS NULL OR substr("fresh_head_run_head", 1, ?) = ? OR (${TOGGLE_MARKER_LIKE.map(() => `"fresh_head_run_head" NOT LIKE ?`).join(" AND ")}))`,
      [head, now(), prKey, own.length, own, ...TOGGLE_MARKER_LIKE],
    );
}
