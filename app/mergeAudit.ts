// nano-workforce — bounded writers for the `merges` audit trail (issue #1047).
//
// The merge loop can spin (a stuck loop re-runs `pr.merge` every cycle, #1045). Any per-cycle audit
// row it writes must therefore be bounded, or the table grows without limit and the read-model views
// that scan `merges` per PR row (nano-ide#625) degrade. These are the ONE canonical writers for the
// loop's repeatable outcomes:
//   • `merged` — terminal, so AT MOST ONE row per PR, fenced at the DB level by the partial UNIQUE
//     index `ux_merges_merged_pr` (migration 147).
//   • repeatable wait states (e.g. `review-pending` for the same unreviewed head) — a new row only
//     when it differs from the PR's newest row, so an identical re-park doesn't append a duplicate.
import type { DataLayer } from "@nanobpm/urban";
import { isUniqueConstraintFence } from "./dbFence.ts";
import { isMergeVerified, recordMergeVerified } from "./mergedTruth.ts";

export interface MergeAuditRow {
  pr_key: string;
  outcome: string;
  method: string;
  detail: string;
  at: string;
}

/** Record the terminal `merged` row at most once per PR. Returns true when a row was written. Callers
 * invoke it only on a GitHub-CONFIRMED merge, so it ALSO persists the durable verification first —
 * even when the audit write below is a no-op (issue #1222) — fencing out a stale OPEN repair. */
export async function recordMergedOnce(data: DataLayer, row: Omit<MergeAuditRow, "outcome">): Promise<boolean> {
  await recordMergeVerified(data, row.pr_key, row.at);
  const merges = data.table("merges", "id");
  if ((await merges.findOne({ pr_key: row.pr_key, outcome: "merged" })) != null) return false;
  try {
    await merges.insert({ ...row, outcome: "merged" });
    return true;
  } catch (err) {
    // A concurrent writer won the race; the `ux_merges_merged_pr` fence rejected the duplicate.
    if (!isUniqueConstraintFence(err)) throw err;
    return false;
  }
}

/** The audit outcomes that make up one review-wait cycle (park → ask → re-arm). */
const WAIT_CYCLE_OUTCOMES: readonly string[] = ["review-pending", "review-requested", "review-wait-ended"];

/**
 * Record a repeatable wait-state row (e.g. `review-pending` for the same unreviewed head), bounded per
 * PR/head across the WHOLE wait cycle. A same-head re-park runs `review-pending` → `review-requested`
 * (pr.request-review) → `review-wait-ended` (pr.arm-merge) → `review-pending` again, so a newest-row
 * comparison never sees the repeat. Instead scan the PR's trailing run of wait-cycle rows: when it
 * already holds an identical row, that run is a previous lap of THIS wait — collapse it (delete its
 * rows, keeping only the poller's head-marked asks, which `requestHeadReviewIfMissing` budgets per
 * head) and append the fresh row. The newest row is then the live wait, so `reviewWaitReason` still
 * reports `waiting_review(<sha7>)`, and the per-PR/head lifecycle stays bounded to one lap.
 */
export async function recordUnlessRepeat(data: DataLayer, row: MergeAuditRow): Promise<boolean> {
  const merges = data.table("merges", "id");
  const rows = [...(await merges.find({ pr_key: row.pr_key }))].sort((a, b) => Number(b.id ?? 0) - Number(a.id ?? 0));
  const run: Record<string, unknown>[] = [];
  for (const r of rows) {
    if (!WAIT_CYCLE_OUTCOMES.includes(String(r.outcome ?? ""))) break;
    run.push(r);
  }
  const same = (r: Record<string, unknown>) =>
    r.outcome === row.outcome && r.method === row.method && r.detail === row.detail;
  // Already the live wait (newest row identical) — nothing new to record.
  if (rows.length > 0 && same(rows[0])) return false;
  if (run.some(same)) {
    for (const r of run) {
      const pollerAsk = r.outcome === "review-requested" && /\[head [0-9a-fA-F]{7,64}\]/.test(String(r.detail ?? ""));
      if (!pollerAsk) await merges.delete(r.id);
    }
  }
  await merges.insert({ ...row });
  return true;
}

/** Audit outcome recorded when a queued PR is CONFIRMED out of its landing queue (dequeued or
 * evicted) — the ledger counterpart of the merge worker's `queued` row. */
export const DEQUEUED_OUTCOME = "dequeued";

/** Detail prefix of the poller's own dependency withdrawal (a `dequeued` row). */
export const DEPENDENCY_WITHDRAWAL_PREFIX = "withdrawn: dependency ";

/** Pure (issue #1465 review): is the NEWEST queue lifecycle row the app's OWN dependency withdrawal,
 *  with no later enqueue, landing, other dequeue, or recorded removal? Then a confirmed queue absence
 *  is that withdrawal's unfinished wake-up (its `merge-evicted` publish failed), to be replayed —
 *  never a new external removal to classify (which would mistake our dequeue for a person's). */
export function unpublishedDependencyWithdrawal(rows: readonly { id?: unknown; outcome?: unknown; detail?: unknown }[]): boolean {
  const LIFECYCLE = new Set(["queued", "enqueue-posted", DEQUEUED_OUTCOME, "merged", "merge-group-failed"]);
  let newest: { id: number; outcome: unknown; detail: unknown } | null = null;
  for (const r of rows) {
    const id = Number(r.id);
    if (!Number.isFinite(id) || !LIFECYCLE.has(String(r.outcome ?? ""))) continue;
    if (newest === null || id > newest.id) newest = { id, outcome: r.outcome, detail: r.detail };
  }
  if (newest === null || newest.outcome !== DEQUEUED_OUTCOME || typeof newest.detail !== "string" || !newest.detail.startsWith(DEPENDENCY_WITHDRAWAL_PREFIX)) return false;
  // Generation-aware (issue #1886): a withdrawal scoped to an OLDER enqueue generation leaves a newer
  // attempt outstanding — a departure of THAT entry is a fresh removal to classify, never our replay.
  return outstandingQueueEntry(rows, Date.now(), { reclaimExpired: false }) === null;
}

/** Detail tag scoping a `dequeued` row to the enqueue GENERATION it observed (issue #1246). */
// Anchored to the END: `recordDequeued` appends the tag last, and an eviction detail can embed raw
// check names (e.g. a check literally named `build [gen 2]`) that must never be read as the generation.
const GENERATION_TAG = /\[gen (\d+)\]$/;

/** Pure: the enqueue generation a `dequeued` row is scoped to — the id of the newest attempt row
 * (`queued` / `enqueue-posted`) the withdrawal observed — or null for an untagged (legacy) row. */
export function dequeuedGeneration(detail: unknown): number | null {
  if (typeof detail !== "string") return null;
  const m = GENERATION_TAG.exec(detail);
  return m ? Number(m[1]) : null;
}

/** Record that `prKey`'s landing-queue entry is confirmed gone (PR #1137 review).
 *
 * `generation` (issue #1246) is the {@link outstandingQueueEntry} `generation` read BEFORE the
 * queue observation/removal. The record then clears ONLY attempts up to that generation: when the
 * observation is slow and a timer re-arms + re-enqueues meanwhile, the stale withdrawal lands after
 * the NEW `queued` row but cannot clear it. With no outstanding entry, pass
 * {@link queueObservationGeneration}'s empty-generation sentinel — never an unscoped row. */
export async function recordDequeued(data: DataLayer, prKey: string, detail: string, at: string, generation: number): Promise<void> {
  // ALWAYS generation-scoped (issue #1246 review): an untagged row would clear every attempt before
  // it, including a re-enqueue that raced the observation. A non-finite generation fails safe to 0
  // (clears no attempt at all) rather than to the legacy unscoped semantics.
  const gen = Number.isFinite(generation) && generation >= 0 ? Math.floor(generation) : 0;
  const tagged = `${detail} [gen ${gen}]`;
  await data.table("merges", "id").insert({ pr_key: prKey, outcome: DEQUEUED_OUTCOME, method: "queue", detail: tagged, at });
}

/** Pure: the enqueue generation a queue OBSERVATION is scoped to (issue #1246 review) — the
 * outstanding entry's generation when there is one, else an explicit EMPTY-generation sentinel: the
 * newest ledger row id seen (0 for an empty ledger). Every attempt it could clear is already cleared,
 * so a re-enqueue recorded after the observation always stays outstanding — never `undefined`, which
 * would fall back to legacy unscoped semantics and clear that new attempt. */
export function queueObservationGeneration(
  rows: readonly { id?: unknown; outcome?: unknown; at?: unknown; detail?: unknown }[],
  nowMs: number = Date.now(),
): number {
  const entry = outstandingQueueEntry(rows, nowMs, { reclaimExpired: false });
  if (entry !== null) return entry.generation;
  let max = 0;
  for (const r of rows) {
    const id = Number(r.id);
    if (Number.isFinite(id) && id > max) max = id;
  }
  return max;
}

/** Detail prefix of the merge worker's write-ahead reservation row for a NATIVE merge attempt. */
export const NATIVE_RESERVATION_PREFIX = "native merge attempt";

/** Detail prefix a KEPT native reservation is rewritten to (queued / uncertain / threw mid-call):
 * deliberately NOT matching {@link NATIVE_RESERVATION_PREFIX}, so the lease never reclaims it — a
 * possibly-armed auto-merge stays outstanding until confirmed withdrawal or landing. */
export const NATIVE_RESERVATION_KEPT_PREFIX = "native merge kept";

/** Lease on a native merge reservation (PR #1314 review). The worker releases it in a `finally`;
 * this bounds the crash case: a holder that died between the write-ahead insert and its release
 * must not keep the entry outstanding (blocking dependent runs) forever on a repo with no native
 * merge queue to confirm absence. An expired reservation is reclaimed — treated as absent — ONLY when
 * GitHub verifiably reports no armed auto-merge and no merge-queue entry (issue #1140 operator
 * decision); while a merge is armed (or unknown) it is renewed / kept, see {@link hasOutstandingQueueEntry}. */
export const NATIVE_RESERVATION_TTL_MS = 15 * 60 * 1000;

/** Pure: whether `r` is a native merge reservation whose lease has expired (or whose time is unreadable). */
export function nativeReservationExpired(r: { outcome?: unknown; at?: unknown; detail?: unknown }, nowMs: number): boolean {
  if (r.outcome !== "enqueue-posted" || typeof r.detail !== "string" || !r.detail.startsWith(NATIVE_RESERVATION_PREFIX)) return false;
  const t = typeof r.at === "string" ? Date.parse(r.at) : Number.NaN;
  return !Number.isFinite(t) || nowMs - t >= NATIVE_RESERVATION_TTL_MS;
}

/** Pure: the external landing-queue entry an audit trail leaves OUTSTANDING, or null. The newest
 * `queued` row — or `enqueue-posted` write-ahead row (a Mergify command whose confirmation timed out
 * can still enqueue the PR; PR #1137 review) — not followed by a confirmed `dequeued` or a `merged`
 * row. Unlike the row's `status`, this survives an escalation / cancel that changes `status` without
 * withdrawing the PR from its queue, so a barrier keyed on it clears only on confirmed withdrawal or
 * landing. `since` is that attempt's time: a queue departure reported BEFORE it says nothing about
 * the entry it may have created, so the liveness check anchors on it. */
export function outstandingQueueEntry(
  rows: readonly { id?: unknown; outcome?: unknown; at?: unknown; detail?: unknown }[],
  nowMs: number = Date.now(),
  opts: { reclaimExpired?: boolean } = {},
): { since?: string; generation: number } | null {
  let lastId = Number.NEGATIVE_INFINITY;
  let lastCleared = Number.NEGATIVE_INFINITY;
  if (opts.reclaimExpired !== false) rows = rows.filter((r) => !nativeReservationExpired(r, nowMs));
  for (const r of rows) {
    const id = Number(r.id);
    if (!Number.isFinite(id)) continue;
    if (r.outcome === "queued" || r.outcome === "enqueue-posted") lastId = Math.max(lastId, id);
    else if (r.outcome === "merged") lastCleared = Math.max(lastCleared, id);
    else if (r.outcome === DEQUEUED_OUTCOME) {
      // A generation-scoped withdrawal clears only the attempts it observed (issue #1246); a
      // re-enqueue recorded after that observation stays outstanding even if this row lands later.
      const gen = dequeuedGeneration(r.detail);
      lastCleared = Math.max(lastCleared, gen === null ? id : Math.min(gen, id));
    }
  }
  if (lastId <= lastCleared) return null;
  // Anchor on the LATEST attempt time across every attempt row since the last clear, not the newest
  // row's own time: the summary `queued` row carries the merge invocation's START time, which
  // precedes its write-ahead `enqueue-posted` row — a departure between the two must not count as
  // withdrawal of the new entry (PR #1137 review). An unparseable (legacy) time anchors nothing.
  let since = Number.NEGATIVE_INFINITY;
  let sinceAt: string | undefined;
  for (const r of rows) {
    const id = Number(r.id);
    if (!Number.isFinite(id) || id <= lastCleared) continue;
    if (r.outcome !== "queued" && r.outcome !== "enqueue-posted") continue;
    const t = typeof r.at === "string" ? Date.parse(r.at) : Number.NaN;
    if (Number.isFinite(t) && t > since) {
      since = t;
      sinceAt = String(r.at);
    }
  }
  return sinceAt === undefined ? { generation: lastId } : { since: sinceAt, generation: lastId };
}

/** Pure: whether {@link outstandingQueueEntry} finds an outstanding entry. */
export function queueEntryOutstanding(
  rows: readonly { id?: unknown; outcome?: unknown; at?: unknown; detail?: unknown }[],
  nowMs: number = Date.now(),
): boolean {
  return outstandingQueueEntry(rows, nowMs) !== null;
}

/** Asks GitHub whether the PR's native merge is still armed (auto-merge request or merge-queue
 * entry): `true` armed, `false` verifiably not, `null` unknown. */
export type NativeArmProbe = () => Promise<boolean | null>;

/** Whether `prKey` may still sit in its external landing queue, per the `merges` ledger. A PR GitHub
 * confirmed merged never does: `pr.mark-merged` records a queue landing as a verification, without a
 * `merged` audit row (issue #2099).
 *
 * An EXPIRED native reservation (a crashed holder's lease) is never reclaimed on time alone (issue
 * #1140 operator decision): GitHub is asked first. Armed auto-merge or a merge-queue entry RENEWS the
 * reservation (its lease restarts) and it stays outstanding; only a verified "nothing armed" reclaims
 * it. An unknown answer — or no probe — keeps it outstanding (fail closed). */
export async function hasOutstandingQueueEntry(
  data: DataLayer,
  prKey: string,
  probe?: NativeArmProbe,
  nowMs: number = Date.now(),
): Promise<{ since?: string; generation: number } | null> {
  const merges = data.table("merges", "id");
  const rows = await merges.find({ pr_key: prKey });
  if (outstandingQueueEntry(rows, nowMs, { reclaimExpired: false }) === null || (await isMergeVerified(data, prKey))) return null;
  const expired = rows.filter((r) => nativeReservationExpired(r, nowMs));
  if (expired.length === 0) return outstandingQueueEntry(rows, nowMs);
  const armed = probe ? await probe().catch(() => null) : null;
  if (armed === false) return outstandingQueueEntry(rows, nowMs);
  if (armed === true) {
    const at = new Date(nowMs).toISOString();
    for (const r of expired) await merges.update(Number(r.id), { at });
  }
  return outstandingQueueEntry(rows, nowMs, { reclaimExpired: false });
}
