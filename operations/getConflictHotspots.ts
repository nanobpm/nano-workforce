// GET /app/api/conflict-hotspots → operationId `getConflictHotspots` (issue #1498), `nwf hotspots`. The
// scriptable read of the merge-conflict hot-spot list, from the ONE canonical `rankHotspots`
// (app/conflictHotspots.ts) the Velocity page's grid view mirrors. Read-only.
//
// The optional shared-secret guard stays HERE (the runtime does not enforce OpenAPI `security`): when
// NANO_PR_WEBHOOK_SECRET is set, callers must present it via the x-hook-secret header. Unset → open.
import { HOTSPOT_WINDOW_DAYS, hotspotThreshold, rankHotspots } from "../app/conflictHotspots.ts";
import { serialSync } from "../app/serialTx.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";

const SECRET = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";

export default defineOperation("getConflictHotspots", async ({ req, query }, app) => {
  if (SECRET && req.headers.get("x-hook-secret") !== SECRET) {
    app.log.warn("getConflictHotspots rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const repo = query.repo ?? null;
  if (repo !== null && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return { status: 400, body: { error: "repo must be owner/name" } };
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return { status: 400, body: { error: "limit must be 1..500" } };
  // Queue behind the shared transaction chain so a concurrent recordConflictObservation (which awaits
  // per-file inserts on the same connection) is never seen half-written or before a rollback.
  const hotspots = await serialSync(() => rankHotspots(app.data, { nowMs: Date.now(), repo, limit }));
  return { status: 200, body: { windowDays: HOTSPOT_WINDOW_DAYS, threshold: hotspotThreshold(), hotspots } };
});
