// GET /app/api/merges-per-day → operationId `getMergesPerDay` (issue #364). The Velocity line chart's
// merged-per-day series, bucketed by the VIEWER's calendar day. The browser runtime sends its IANA
// zone in `x-nano-timezone`; urban validates it (IANA names only, host zone fallback) and hands it to
// the delegate as `viewerTimeZone` (nano-ide#705). A SQLite view can only bucket by the host zone
// (`date(at,'localtime')`, 062), so the day bucketing runs in the ONE canonical derivation,
// `deriveMergesPerDay` (app/mergesPerDay.ts), over the `merges` audit rows. The zone is never
// interpolated into SQL.
import { deriveMergesPerDay, type MergeAuditRow } from "../app/mergesPerDay.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getMergesPerDay", ({ viewerTimeZone }, app) => {
  const rows: MergeAuditRow[] = app.data
    .source()
    .db.all("SELECT pr_key, outcome, at FROM merges WHERE outcome = 'merged'")
    .map((r) => ({ pr_key: String(r.pr_key), outcome: String(r.outcome), at: String(r.at) }));
  return { status: 200, body: { timeZone: viewerTimeZone, rows: deriveMergesPerDay(rows, viewerTimeZone) } };
});
