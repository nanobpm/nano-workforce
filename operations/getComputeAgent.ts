// GET /app/api/compute/agent?key=… → operationId `getComputeAgent` (issue #1558). One agent instance's
// compute breakdown (`d8ctl … compute agent --key=…`), from the ONE canonical `computeAgentReport`
// (app/computeAttribution.ts). Read-only and advisory.
import { computeAgentReport } from "../app/computeAttribution.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getComputeAgent", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getComputeAgent rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const key = (query.key ?? "").trim();
  if (!key) return { status: 400, body: { error: "key is required" } };
  const report = computeAgentReport(app.data.source().db, key);
  if (!report) return { status: 404, body: { error: `no compute recorded for agent instance ${key}` } };
  return { status: 200, body: report };
});
