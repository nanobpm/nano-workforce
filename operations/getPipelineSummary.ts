import { currentCollectorHealth } from "../app/activationCollector.ts";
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
  const body = { ...pipelineSummary(app.data.source().db, since, Date.now()), collector: collectorView() };
  return { status: 200, body };
});

/** The collector's health for the Board (issue #1717): phase, timestamps and counters only — never an
 * error message or other sensitive detail. `null` when no collector runs in this process. */
function collectorView() {
  const h = currentCollectorHealth();
  if (!h) return null;
  return {
    phase: h.phase,
    intervalMs: h.intervalMs,
    startedAt: h.startedAt,
    lastAttemptAt: h.lastAttemptAt,
    lastSuccessAt: h.lastSuccessAt,
    lastDurationMs: h.lastDurationMs,
    consecutiveFailures: h.consecutiveFailures,
    skippedTicks: h.skippedTicks,
  };
}
