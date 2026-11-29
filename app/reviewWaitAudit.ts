// The ONE writer that closes an open merge-stage audit wait (`review-pending`/`review-requested` or
// `human-assessment`) so /status stops deriving `waiting_review(<sha7>)` /
// `waiting_human_assessment(<sha7>)` once the loop has moved past that wait. Shared by `pr.arm-merge`
// (re-arming the merge poller, issue #1034) and `pr.answer-escalation` for a merge-loop answer — an
// operator `fix:` answer routes straight into the CI-fix subprocess without passing `arm-merge`, so
// without this the fix agent would run while /status still reported the stale wait (issue #1129 review).
import type { DataLayer } from "@nanobpm/urban";
import { isReviewWaitOpen, REVIEW_WAIT_ENDED_OUTCOME } from "./reviewWait.ts";

/** Append a {@link REVIEW_WAIT_ENDED_OUTCOME} row when the newest `merges` audit row for `prKey` is an
 *  open wait; a no-op otherwise. Returns whether a row was written. */
export async function endOpenMergeAuditWait(
  data: Pick<DataLayer, "table">,
  prKey: string,
  method: string,
  detail: string,
  at: string = new Date().toISOString(),
): Promise<boolean> {
  const merges = data.table("merges", "id");
  const rows = await merges.find({ pr_key: prKey });
  const open = isReviewWaitOpen(
    rows.map((r) => ({ id: typeof r.id === "number" ? r.id : Number(r.id), outcome: String(r.outcome ?? "") })),
  );
  if (!open) return false;
  await merges.insert({ pr_key: prKey, outcome: REVIEW_WAIT_ENDED_OUTCOME, method, detail, at });
  return true;
}
