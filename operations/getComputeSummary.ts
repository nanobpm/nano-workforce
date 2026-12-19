// GET /app/api/compute → operationId `getComputeSummary` (issue #1557). Compute-usage totals and an
// hourly series from the ONE canonical read (`computeSummary`, app/computeUsage.ts) Velocity also
// renders; `d8ctl … compute summary`. Read-only. Guarded like the other velocity reads.
import { computeAuthorized, computeSummary, parseComputeFilters, parseComputeRange } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeSummary", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("getComputeSummary rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  return { status: 200, body: computeSummary(app.data.source().db, { since, nowMs: Date.now(), filters: parseComputeFilters(query) }) };
});
