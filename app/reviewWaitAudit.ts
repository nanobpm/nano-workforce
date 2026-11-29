// The ONE writer that closes an open merge-stage audit wait (`review-pending`/`review-requested` or
// `human-assessment`) so /status stops deriving `waiting_review(<sha7>)` /
// `waiting_human_assessment(<sha7>)` once the loop has moved past that wait. Shared by `pr.arm-merge`
// (re-arming the merge poller, issue #1034) and `pr.answer-escalation` for a merge-loop answer — an
// operator `fix:` answer routes straight into the CI-fix subprocess without passing `arm-merge`, so
// without this the fix agent would run while /status still reported the stale wait (issue #1129 review).
import type { DataLayer } from "@nanobpm/urban";
import { isReviewWaitOpen, REVIEW_WAIT_ENDED_OUTCOME } from "./reviewWait.ts";

/** Append a {@link REVIEW_WAIT_ENDED_OUTCOME} row when the newest `merges` audit row for `prKey` is an
 *  open wait; a no-op otherwise. With `guard` (a `generationGuard`), the insert is fenced on it in the
 *  same statement. With `openedAtOrBefore`, only a wait opened at/before that instant is closed. Returns whether a row was written. */
export async function endOpenMergeAuditWait(
  data: Pick<DataLayer, "table" | "open">,
  prKey: string,
  method: string,
  detail: string,
  at: string = new Date().toISOString(),
  guard?: { sql: string; params: unknown[] },
  openedAtOrBefore?: string,
): Promise<boolean> {
  const merges = data.table("merges", "id");
  const rows = await merges.find({ pr_key: prKey });
  const mapped = rows.map((r) => ({ id: typeof r.id === "number" ? r.id : Number(r.id), outcome: String(r.outcome ?? ""), at: typeof r.at === "string" ? r.at : "" }));
  const open = isReviewWaitOpen(mapped);
  if (!open) return false;
  if (openedAtOrBefore !== undefined) {
    // Cutoff (issue #1129 review): close ONLY a wait opened no later than the cutoff, so a delayed
    // redelivery of an old answer can never close a NEWER wait the same run opened since. Fails closed:
    // a wait row with no parseable `at` is not provably older, so it is left open.
    const newest = mapped.reduce((a, b) => (b.id > a.id ? b : a));
    const openedMs = Date.parse(newest.at);
    const cutoffMs = Date.parse(openedAtOrBefore);
    if (!Number.isFinite(openedMs) || !Number.isFinite(cutoffMs) || openedMs > cutoffMs) return false;
  }
  if (guard !== undefined) {
    // Generation-fenced: the insert lands only while the caller's run still owns the PR, atomically,
    // so a superseded worker can never close a replacement run's wait (issue #1129 review).
    const res = await data.open().exec(
      `INSERT INTO "merges" ("pr_key", "outcome", "method", "detail", "at") SELECT ?, ?, ?, ?, ? WHERE ${guard.sql}`,
      [prKey, REVIEW_WAIT_ENDED_OUTCOME, method, detail, at, ...guard.params],
    );
    return (res?.changed ?? 0) > 0;
  }
  await merges.insert({ pr_key: prKey, outcome: REVIEW_WAIT_ENDED_OUTCOME, method, detail, at });
  return true;
}
