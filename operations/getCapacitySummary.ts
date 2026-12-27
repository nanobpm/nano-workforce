// GET /app/api/capacity → operationId `getCapacitySummary` (issue #1262). The scriptable read of the
// worker capacity history (`d8ctl … capacity --since=24h|7d|30d|90d`): summary tiles plus an hourly
// series, from the ONE canonical `capacitySummary` (app/capacity.ts) the Velocity tab also renders.
// Read-only and advisory.
//
// The optional shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`): when
// NANO_PR_WEBHOOK_SECRET is set, callers must present it via the x-hook-secret header. Unset → open.
import { capacitySummary, parseCapacityRange } from "../app/capacity.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getCapacitySummary", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getCapacitySummary rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseCapacityRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const body = capacitySummary(app.data.source().db, {
    since,
    nowMs: Date.now(),
    jobType: query.jobType ?? null,
    host: query.host ?? null,
  });
  return { status: 200, body };
});
