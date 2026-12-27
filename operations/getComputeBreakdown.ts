// GET /app/api/compute/breakdown → operationId `getComputeBreakdown` (issue #1557). Compute usage
// grouped by command, kind, scope, repo, model, agent, worker, stage, status or repoSource, from the canonical
// `computeBreakdown` (app/computeUsage.ts); `d8ctl … compute breakdown`. Read-only.
import { COMPUTE_DIMENSIONS, computeAuthorized, computeBreakdown, parseComputeDimension, parseComputeFilters, parseComputeRange } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeBreakdown", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("getComputeBreakdown rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const by = parseComputeDimension(query.by);
  if (!by) return { status: 400, body: { error: `by must be one of ${COMPUTE_DIMENSIONS.join(", ")}` } };
  return { status: 200, body: computeBreakdown(app.data.source().db, { since, by, nowMs: Date.now(), filters: parseComputeFilters(query) }) };
});
