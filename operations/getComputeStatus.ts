// GET /app/api/compute/status → operationId `getComputeStatus` (issue #1557). Compute collection health
// (`d8ctl nwf compute status`): lag, truncation, errors and completeness — kept apart from measurement
// coverage. From `computeCollectionStatus` (app/computeUsage.ts). Read-only and advisory.
import { computeAuthorized, computeCollectionStatus } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeStatus", ({ req }, app) => {
  if (!computeAuthorized(req.headers)) {
    app.log.warn("getComputeStatus rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  return { status: 200, body: computeCollectionStatus(app.data.source().db) };
});
