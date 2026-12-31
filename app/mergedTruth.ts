// nano-workforce — `merged` comes ONLY from GitHub ground truth (issue #1222).
//
// THE DEFECT. A feature run and its PR row were recorded `merged` while the PR was still OPEN (and
// CONFLICTING) on GitHub (https://github.com/nanobpm/nano-workforce/pull/1137). The merge worker's gh
// transport classified ANY `gh pr merge` exit 0 that didn't mention a merge queue as `merged` — but
// gh also exits 0 when it merely hands the PR to auto-merge / a queue — so the loop wrote the terminal
// `merges.outcome='merged'` audit row and routed to `pr.mark-merged`, which stamped the row with no
// check of its own. The `merged` audit row then pinned `derived_status = merged` even after a fresh
// convergence loop reopened the PR.
//
// THE CLASS GUARD. One predicate ({@link isMergedOnGitHub}) decides "has this PR merged", read from a
// live GitHub `PrState` (`merged` ⇐ `state = MERGED` / `merged_at` set). Every `merged` writer routes
// through it: `classifyPrLiveness` (the liveness-gated writers), `mergePr` (verifies a gh/REST success
// against a fresh read), and `pr.mark-merged` (re-verifies before stamping). Never infer `merged` from
// "accepted", "queued", "converged" or a process path. {@link retractFalseMerge} is the ONE repair for
// a row that was recorded `merged` while GitHub says the PR is still open — used by the reopen of a
// fresh loop (submitPr) and the poller's self-heal pass ({@link healFalseMerges}).

import type { DataLayer } from "@nanobpm/urban";
import { isUniqueConstraintFence } from "./dbFence.ts";
import type { PrState } from "./github.ts";
import { dueLeastRecentlyChecked } from "./pollThrottle.ts";
import { parsePr } from "./prParse.ts";
import { serialTx } from "./serialTx.ts";

/** Pure: does a live PR read CONFIRM the PR merged — `state === "MERGED"` AND a non-empty
 * `mergedAt` (issues #1221/#1222)? The ONE transport-level predicate: both `readPrState` transports
 * normalise to this shape, so every caller gets the same verdict for a partial response. */
export function isConfirmedMerged(view: { state?: string | null; mergedAt?: string | null } | null): boolean {
  if (view === null) return false;
  return String(view.state ?? "").toUpperCase() === "MERGED" && typeof view.mergedAt === "string" && view.mergedAt.trim() !== "";
}

/** Pure: is a live PR read's merge signal PARTIAL or CONTRADICTORY — a MERGED state without a
 * `mergedAt`, or a `mergedAt` on a non-MERGED PR? Such a read is neither a confirmed merge nor a
 * trustworthy open/closed verdict, so every transport must report it UNKNOWN (issue #1222). */
export function isAmbiguousMergeSignal(view: { state?: string | null; mergedAt?: string | null }): boolean {
  const state = String(view.state ?? "").toUpperCase();
  const hasMergedAt = typeof view.mergedAt === "string" && view.mergedAt.trim() !== "";
  return !isConfirmedMerged(view) && (state === "MERGED" || hasMergedAt);
}

/** Durably record that GitHub CONFIRMED this PR merged. Every confirmed-merge writer calls it (even
 * when its own audit write is a no-op), so a racing stale OPEN repair ({@link retractFalseMerge})
 * always sees the confirmation and aborts. Idempotent. */
export async function recordMergeVerified(data: DataLayer, prKey: string, at: string = new Date().toISOString()): Promise<void> {
  const verifications = data.table("pr_merge_verifications", "pr_key");
  if ((await verifications.findOne({ pr_key: prKey })) != null) return;
  try {
    await verifications.insert({ pr_key: prKey, verified_at: at });
  } catch (err) {
    // A concurrent confirmer won the race (PRIMARY KEY fence) — the verification exists either way.
    if (!isUniqueConstraintFence(err)) throw err;
  }
}

/** Has GitHub confirmed this PR merged ({@link recordMergeVerified})? A merge is final, so a verified PR
 * can no longer sit in a landing queue, whatever its `merges` trail still shows (issue #2099). */
export async function isMergeVerified(data: DataLayer, prKey: string): Promise<boolean> {
  return (await data.table("pr_merge_verifications", "pr_key").find({ pr_key: prKey })).length > 0;
}

/** THE predicate: GitHub reports this PR as merged. `null` (unreadable) is never merged. */
export function isMergedOnGitHub(st: Pick<PrState, "merged"> | null | undefined): boolean {
  return st?.merged === true;
}

/** The audit outcome a retracted (falsely recorded) `merged` audit row is rewritten to. Kept in the
 * trail (never deleted) so the false landing stays visible to an operator. */
export const MERGE_RETRACTED_OUTCOME = "merged-retracted";

/** Retract every `merged` signal for a PR that GitHub reports OPEN: rewrite its `merges.outcome =
 * 'merged'` audit row(s) to {@link MERGE_RETRACTED_OUTCOME} and clear the row's `merged_at`, so the
 * merge-aware `derived_status` stops reading `merged`. When the base `status` is itself `merged`, it
 * is reset to `statusAfter` (the live status of a reopened loop, or `abandoned` for a row with no live
 * loop) and the operator acknowledgement is cleared. Idempotent. Returns true when anything changed.
 *
 * Every write is ONE transaction (a partial repair would clear the audit/PR signals the self-heal
 * selects on and strand the feature `merged`), and every write is a GUARDED compare-and-set on the
 * `merged` state it repairs — never a read-then-blind-update — so a feature run `startFeature` re-seeded
 * concurrently (status no longer `merged`) is never overwritten. */
export async function retractFalseMerge(
  data: DataLayer,
  prKey: string,
  reason: string,
  statusAfter: string,
  expectedRevision?: string,
  featureLabel = "merge retracted (PR still open on GitHub)",
): Promise<boolean> {
  const ts = new Date().toISOString();
  return serialTx(data.open(), async (q) => {
    // Optimistic concurrency: the caller captured the landed-state revision BEFORE its (slow) GitHub
    // read. If anything moved since — e.g. `pr.mark-merged` confirmed and recorded a REAL merge — the
    // OPEN observation is stale, so abort the whole repair rather than erase a newer landing.
    if (expectedRevision !== undefined && (await landedRevisionOf(q, prKey)) !== expectedRevision) return false;
    // A GitHub-confirmed merge is durable truth (`pr_merge_verifications`, written by the self-heal
    // WITHOUT moving the revision): an OPEN observation racing it is stale — never retract it.
    const verified = await q.query(`SELECT 1 FROM "pr_merge_verifications" WHERE "pr_key" = ?`, [prKey]);
    if (verified.length > 0) return false;
    let changed = 0;
    changed += (
      await q.exec(
        `UPDATE "merges" SET "outcome" = ?, "detail" = substr(COALESCE("detail", '') || ' — retracted: ' || ?, 1, 1000) WHERE "pr_key" = ? AND "outcome" = 'merged'`,
        [MERGE_RETRACTED_OUTCOME, reason, prKey],
      )
    ).changed;
    changed += (
      await q.exec(
        `UPDATE "pull_requests" SET "status" = ?, "outcome" = ?, "acknowledged_at" = NULL, "merged_at" = NULL, "updated_at" = ? WHERE "pr_key" = ? AND "status" = 'merged'`,
        [statusAfter, reason, ts, prKey],
      )
    ).changed;
    changed += (
      await q.exec(`UPDATE "pull_requests" SET "merged_at" = NULL, "updated_at" = ? WHERE "pr_key" = ? AND "merged_at" IS NOT NULL`, [ts, prKey])
    ).changed;
    // Issue #1511: a settle started on the FALSE landing saw an unmerged PR and ended, but its ledger row
    // would exclude the incarnation forever (the anti-join keys on the unchanged `process_key`), so a
    // genuine merge later would never settle the issue. Release it with the landing it was keyed on.
    // Record the released instance keys first, so a delayed job of a retired instance can tell "retired"
    // from unexpected missing state and end without GitHub writes. The DELETE also drops a `pre-1511`
    // sentinel of THIS retracted incarnation (#1527 review): kept, it would exclude a later genuine merge
    // of the same incarnation from settlement forever. The `EXISTS` keeps every unrelated sentinel. A
    // sentinel names no instance, so it is never recorded as retired.
    await q.exec(
      `INSERT OR IGNORE INTO "feature_issue_settle_retirements" ("settle_key", "feature_key", "retired_at") SELECT "settle_key", "feature_key", ? FROM "feature_issue_settles" WHERE "settle_key" <> 'pre-1511' AND EXISTS (SELECT 1 FROM "feature_runs" fr WHERE fr."pr_key" = ? AND fr."status" = 'merged' AND fr."feature_key" = "feature_issue_settles"."feature_key" AND fr."process_key" = "feature_issue_settles"."run_process_key")`,
      [ts, prKey],
    );
    await q.exec(
      `DELETE FROM "feature_issue_settles" WHERE EXISTS (SELECT 1 FROM "feature_runs" fr WHERE fr."pr_key" = ? AND fr."status" = 'merged' AND fr."feature_key" = "feature_issue_settles"."feature_key" AND fr."process_key" = "feature_issue_settles"."run_process_key")`,
      [prKey],
    );
    // A feature run's `merged` is a projection of its PR's status (`deriveFeatureDelivery`); put it back
    // on the `converging` reconcile path so `pollFeatureDelivery` re-derives it from the corrected row.
    // Guarded on `status = 'merged'` AND this `pr_key` in the SAME statement: a re-seeded run is skipped.
    changed += (
      await q.exec(
        `UPDATE "feature_runs" SET "status" = 'converging', "delivery_label" = ?, "acknowledged_at" = NULL, "updated_at" = ? WHERE "pr_key" = ? AND "status" = 'merged'`,
        [featureLabel, ts, prKey],
      )
    ).changed;
    // ANY retracted landing signal (a feature-only, an audit-only or `merged_at`-only landing on a `merging`/`converging`
    // base status included) invalidates the operator's acknowledgement of that landing — otherwise a
    // terminated loop now derived `abandoned` stays hidden in History.
    // The row's `outcome` carries the correction too (issue #1235), so an audit-only retraction on a live
    // `converging`/`merging` base status is not silently invisible to the operator.
    if (changed > 0) {
      await q.exec(`UPDATE "pull_requests" SET "acknowledged_at" = NULL, "outcome" = ? WHERE "pr_key" = ?`, [reason, prKey]);
    }
    return changed > 0;
  });
}

type RevisionReader = Pick<ReturnType<DataLayer["open"]>, "query">;

async function landedRevisionOf(q: RevisionReader, prKey: string): Promise<string> {
  const pr = await q.query<Record<string, unknown>>(
    `SELECT "status", "merged_at", "updated_at" FROM "pull_requests" WHERE "pr_key" = ?`,
    [prKey],
  );
  const audit = await q.query<Record<string, unknown>>(
    `SELECT "id", "outcome", "detail", "at" FROM "merges" WHERE "pr_key" = ? ORDER BY "id"`,
    [prKey],
  );
  const features = await q.query<Record<string, unknown>>(
    `SELECT "feature_key", "status", "updated_at" FROM "feature_runs" WHERE "pr_key" = ? ORDER BY "feature_key"`,
    [prKey],
  );
  return JSON.stringify([pr[0] ?? null, audit, features]);
}

/** Snapshot of a PR's landed state (row status/merged_at/updated_at + its merge-audit trail). Capture it
 * BEFORE the GitHub liveness read and pass it to {@link retractFalseMerge}, which aborts if it changed. */
export function landedRevision(data: DataLayer, prKey: string): Promise<string> {
  return landedRevisionOf(data.open(), prKey);
}

/** The bounded GitHub liveness answer the self-heal consumes (`null` = unknown: outage/timeout). */
export type PrLanding = "merged" | "open" | "closed" | "not_found" | null;

/** Self-heal pass (the poller's class guard): every PR recorded landed — base `status = 'merged'`,
 * `merged_at` set, or a `merges` `merged` audit row — that GitHub reports OPEN or CLOSED unmerged is retracted. Throttled
 * per PR (`recheckMs`, default 6 h) and capped per pass so a large history never floods GitHub. A
 * GitHub-confirmed merge is immutable, so it is recorded durably (`pr_merge_verifications`) and that PR
 * is never read again. Candidates are selected IN SQL excluding verified keys, so per-pass work is
 * bounded by the UNVERIFIED rows, not the whole merged history; throttled keys are skipped without
 * consuming the per-pass cap, and due keys go least recently checked first, so none starves a later one. `readState` MUST be deadline-bounded
 * (it is awaited by the poll loop); an unknown answer leaves the row alone. Returns the retracted keys. */
export async function healFalseMerges(
  data: DataLayer,
  readState: (repo: string, number: number) => Promise<PrLanding>,
  opts: { lastChecked?: Map<string, number>; nowMs?: number; recheckMs?: number; retryMs?: number; maxPerPass?: number } = {},
): Promise<string[]> {
  const lastChecked = opts.lastChecked ?? healLastChecked;
  const nowMs = opts.nowMs ?? Date.now();
  const recheckMs = opts.recheckMs ?? 6 * 60 * 60 * 1000;
  const maxPerPass = opts.maxPerPass ?? 10;
  // A failed/unknown read is retried after this short backoff, not parked for the whole recheck window
  // (issue #1235): an outage must never stop tracking a recorded landing until GitHub answers.
  const retryMs = Math.min(opts.retryMs ?? 5 * 60 * 1000, recheckMs);
  const rows = await data.open().query<{ pr_key: string }>(
    `SELECT k AS pr_key FROM (
       SELECT "pr_key" AS k FROM "pull_requests" WHERE "status" = 'merged' OR "merged_at" IS NOT NULL
       UNION SELECT "pr_key" AS k FROM "merges" WHERE "outcome" = 'merged'
       UNION SELECT "pr_key" AS k FROM "feature_runs" WHERE "status" = 'merged' AND "pr_key" IS NOT NULL
     ) WHERE k NOT IN (SELECT "pr_key" FROM "pr_merge_verifications") ORDER BY k`,
    [],
  );
  const healed: string[] = [];
  let checked = 0;
  for (const key of dueLeastRecentlyChecked(rows.map((r) => String(r.pr_key)), lastChecked, nowMs, recheckMs)) {
    if (checked >= maxPerPass) break;
    const parsed = parsePr(key);
    if (!parsed) continue;
    checked++;
    lastChecked.set(key, nowMs);
    const revision = await landedRevision(data, key);
    const st = await readState(parsed.repo, parsed.number).catch(() => null);
    if (st === "merged") {
      // Immutable ground truth: persist it so this PR is never re-read (survives a restart).
      await recordMergeVerified(data, key, new Date(nowMs).toISOString());
      lastChecked.delete(key);
      continue;
    }
    if (st === null) {
      // Unknown: back-date the stamp so the PR is re-read after `retryMs`, not after `recheckMs`.
      lastChecked.set(key, nowMs - recheckMs + retryMs);
      continue;
    }
    if (st !== "open" && st !== "closed") continue;
    // A live loop owns a non-`merged` base status (left untouched); a base status that IS the false
    // `merged` has no loop behind it, so it settles `abandoned` (OPEN — operator can re-run the PR) or
    // `closed` (GitHub closed it unmerged, issue #1235 — never left recorded `merged` forever).
    const open = st === "open";
    const reason = open
      ? "recorded merged but GitHub reports the PR OPEN (self-heal, issue #1222)"
      : "recorded merged but GitHub reports the PR CLOSED unmerged (self-heal, issue #1235)";
    const label = open ? "merge retracted (PR still open on GitHub)" : "merge retracted (PR closed unmerged on GitHub)";
    if (await retractFalseMerge(data, key, reason, open ? "abandoned" : "closed", revision, label)) {
      healed.push(key);
    }
  }
  return healed;
}

/** Per-process throttle for {@link healFalseMerges}. */
const healLastChecked = new Map<string, number>();
