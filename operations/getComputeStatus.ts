// GET /app/api/compute/status → operationId `getComputeStatus` (issue #1557). Compute-usage collection
// health (lag, truncation, errors, completeness) from the canonical `computeCollection`
// (app/computeUsage.ts); `d8ctl … compute status`. Read-only. Distinct from measurement coverage.
import { computeAuthorized, computeCollection } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeStatus", ({ req }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("getComputeStatus rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  return { status: 200, body: computeCollection(app.data.source().db) };
});
