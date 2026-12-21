// GET /app/api/capacity/host-memory → operationId `getHostMemory` (issue #1824). The scriptable read of host
// memory pressure, sampled concurrent worker RSS and swap per worker host (`d8ctl … capacity host-memory
// --since=1h|24h|7d|30d`), from the ONE canonical `hostMemorySummary` (app/hostMemory.ts) the Velocity
// capacity section also renders. Read-only and advisory.
//
// The optional shared-secret guard (the runtime does not enforce OpenAPI `security`): when
// NANO_PR_WEBHOOK_SECRET is set, callers must present it via the x-hook-secret header. Unset → open.
import { hostMemorySummary, parseHostMemoryRange } from "../app/hostMemory.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getHostMemory", ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getHostMemory rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseHostMemoryRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 1h, 24h, 7d, 30d" } };
  return { status: 200, body: hostMemorySummary(app.data.source().db, { since, nowMs: Date.now(), host: query.host ?? null }) };
});
