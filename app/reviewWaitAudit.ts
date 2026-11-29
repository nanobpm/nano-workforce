// The ONE writer that closes an open merge-stage audit wait (`review-pending`/`review-requested` or
// `human-assessment`) so /status stops deriving `waiting_review(<sha7>)` /
// `waiting_human_assessment(<sha7>)` once the loop has moved past that wait. Shared by `pr.arm-merge`
// (re-arming the merge poller, issue #1034) and `pr.answer-escalation` for a merge-loop answer — an
// operator `fix:` answer routes straight into the CI-fix subprocess without passing `arm-merge`, so
// without this the fix agent would run while /status still reported the stale wait (issue #1129 review).
import type { DataLayer, GatewayDataSource } from "@nanobpm/urban";
import { isReviewWaitOpen, REVIEW_WAIT_ENDED_OUTCOME } from "./reviewWait.ts";

/** Append a {@link REVIEW_WAIT_ENDED_OUTCOME} row when the newest `merges` audit row for `prKey` is an
 *  open wait; a no-op otherwise. With `guard` (a `generationGuard`), the insert is fenced on it in the
 *  same statement. With `openedAtOrBefore`, only a wait opened at/before that instant is closed. Returns whether a row was written. */
export async function endOpenMergeAuditWait(
  data: Pick<DataLayer, "open">,
  prKey: string,
  method: string,
  detail: string,
  at: string = new Date().toISOString(),
  guard?: { sql: string; params: unknown[] },
  openedAtOrBefore?: string,
  tx?: GatewayDataSource,
): Promise<boolean> {
  // `tx` lets a caller fold this close into ITS transaction, so the close commits or rolls back with
  // the caller's other writes (no partial write).
  const src = tx ?? data.open();
  const rows = await src.query<{ id: unknown; outcome: unknown; at: unknown }>(`SELECT "id", "outcome", "at" FROM "merges" WHERE "pr_key" = ?`, [prKey]);
  const mapped = rows.map((r) => ({ id: typeof r.id === "number" ? r.id : Number(r.id), outcome: String(r.outcome ?? ""), at: typeof r.at === "string" ? r.at : "" }));
  const open = isReviewWaitOpen(mapped);
  if (!open) return false;
  const newest = mapped.reduce((a, b) => (b.id > a.id ? b : a));
  if (openedAtOrBefore !== undefined) {
    // Cutoff (issue #1129 review): close ONLY a wait opened no later than the cutoff, so a delayed
    // redelivery of an old answer can never close a NEWER wait the same run opened since. Fails closed:
    // a wait row with no parseable `at` is not provably older, so it is left open.
    const openedMs = Date.parse(newest.at);
    const cutoffMs = Date.parse(openedAtOrBefore);
    if (!Number.isFinite(openedMs) || !Number.isFinite(cutoffMs) || openedMs > cutoffMs) return false;
  }
  // Compare-and-set on the newest audit row id (issue #1129 review — atomicity): the insert lands only
  // while the wait we OBSERVED is still the newest row, in the same statement. A concurrent writer that
  // opened a NEWER wait between our read and this write makes the CAS miss, so the newer wait is never
  // hidden by this older close. With `guard` (a `generationGuard`) the insert is also fenced on the run
  // generation, so a superseded worker can never close a replacement run's wait.
  const guardSql = guard !== undefined ? ` AND ${guard.sql}` : "";
  const res = await src.exec(
    `INSERT INTO "merges" ("pr_key", "outcome", "method", "detail", "at") SELECT ?, ?, ?, ?, ? WHERE (SELECT MAX("id") FROM "merges" WHERE "pr_key" = ?) = ?${guardSql}`,
    [prKey, REVIEW_WAIT_ENDED_OUTCOME, method, detail, at, prKey, newest.id, ...(guard?.params ?? [])],
  );
  return (res?.changed ?? 0) > 0;
}
