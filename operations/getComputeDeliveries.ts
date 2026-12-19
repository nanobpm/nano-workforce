// GET /app/api/compute/deliveries → operationId `getComputeDeliveries` (issue #1558). The scriptable
// per-delivery compute list (`d8ctl … compute deliveries --since=7d`) with the per-merged-PR and
// per-completed-feature cohorts, from the ONE canonical `computeDeliveriesReport`
// (app/computeAttribution.ts) the Velocity compute panel also renders. Read-only and advisory.
//
// The optional shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`).
import { computeDeliveriesReport, parseComputeRange } from "../app/computeAttribution.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getComputeDeliveries", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getComputeDeliveries rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  return { status: 200, body: computeDeliveriesReport(app.data.source().db, { since, nowMs: Date.now() }) };
});
