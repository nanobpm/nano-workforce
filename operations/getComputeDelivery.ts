// GET /app/api/compute/delivery?id=… → operationId `getComputeDelivery` (issue #1558). One delivery's
// compute breakdown (`d8ctl … compute delivery --id=feature:owner/repo#12`), from the ONE canonical
// `computeDeliveryReport` (app/computeAttribution.ts). Read-only and advisory.
import { computeDeliveryReport } from "../app/computeAttribution.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getComputeDelivery", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getComputeDelivery rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const id = (query.id ?? "").trim();
  if (!id) return { status: 400, body: { error: "id is required" } };
  const report = computeDeliveryReport(app.data.source().db, id);
  if (!report) return { status: 404, body: { error: `unknown delivery ${id}` } };
  return { status: 200, body: report };
});
