// GET /app/api/compute/summary → operationId `getComputeSummary` (issue #1557). The scriptable read of
// foreground Bash compute usage (`d8ctl nwf compute summary --since=24h|7d|30d|90d`), from the ONE
// canonical `computeSummary` (app/computeUsage.ts) the Velocity Compute Usage panel also renders.
// Reads the compute projection only — no engine scan, no transcript fields. Read-only and advisory.
import { computeAuthorized, computeSummary, parseComputeFilters, parseComputeRange } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeSummary", ({ req, query }, app) => {
  if (!computeAuthorized(req.headers)) {
    app.log.warn("getComputeSummary rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const parsed = parseComputeFilters(query);
  if ("error" in parsed) return { status: 400, body: { error: parsed.error } };
  return { status: 200, body: computeSummary(app.data.source().db, { since, nowMs: Date.now(), filters: parsed.filters }) };
});
