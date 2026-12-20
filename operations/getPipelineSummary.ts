import { parseCapacityRange } from "../app/capacity.ts";
import { pipelineSummary } from "../app/pipeline.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getPipelineSummary", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getPipelineSummary rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseCapacityRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const body = pipelineSummary(app.data.source().db, since, Date.now());
  return { status: 200, body };
});
