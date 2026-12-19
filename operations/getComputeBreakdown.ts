// GET /app/api/compute/breakdown → operationId `getComputeBreakdown` (issue #1557). Compute usage grouped
// by one dimension (`d8ctl nwf compute breakdown --by=command`), from the ONE canonical
// `computeBreakdown` (app/computeUsage.ts). Unknown values stay their own row. Read-only and advisory.
import { computeAuthorized, computeBreakdown, isComputeDimension, parseComputeFilters, parseComputeRange } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeBreakdown", ({ req, query }, app) => {
  if (!computeAuthorized(req.headers)) {
    app.log.warn("getComputeBreakdown rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const by = query.by;
  if (!isComputeDimension(by)) return { status: 400, body: { error: "by must be a compute dimension" } };
  const parsed = parseComputeFilters(query);
  if ("error" in parsed) return { status: 400, body: { error: parsed.error } };
  const limit = query.limit === undefined ? undefined : Number(query.limit);
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 500)) {
    return { status: 400, body: { error: "limit must be an integer 1-500" } };
  }
  return { status: 200, body: computeBreakdown(app.data.source().db, { since, nowMs: Date.now(), filters: parsed.filters, by, limit }) };
});
