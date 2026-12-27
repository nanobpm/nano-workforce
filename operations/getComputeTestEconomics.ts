// GET /app/api/compute/tests → operationId `getComputeTestEconomics` (issue #1707). Test economics by
// repository, runner and verification scope from the ONE canonical `computeTestEconomics`
// (app/computeTestEconomics.ts) the Velocity Compute Usage panel also renders; `d8ctl … compute tests`.
// Same range, filters and shared-secret guard as getComputeSummary. Read-only and advisory.

import { computeTestEconomics } from "../app/computeTestEconomics.ts";
import { computeAuthorized, parseComputeFilters, parseComputeRange } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeTestEconomics", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("getComputeTestEconomics rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  return { status: 200, body: computeTestEconomics(app.data.source().db, { since, nowMs: Date.now(), filters: parseComputeFilters(query) }) };
});
