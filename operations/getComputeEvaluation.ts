// GET /app/api/compute/evaluation → operationId `getComputeEvaluation` (issue #1563). The operator
// report comparing baseline, control and advisory guidance cohorts on cost per successful delivery
// and quality, from the ONE canonical `computeEvaluationReport` (app/computeEvaluation.ts);
// `d8ctl … compute evaluation --since=30d`. Read-only: it enables no guidance and changes no gate.
import { parseComputeRange } from "../app/computeAttribution.ts";
import { computeEvaluationReport, DEFAULT_MIN_SAMPLE } from "../app/computeEvaluation.ts";
import { computeAuthorized } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeEvaluation", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("getComputeEvaluation rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since ?? "30d");
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  // The runtime may hand the query value over as a string; Number() normalises both forms.
  const minSample = Number(query.minSample ?? DEFAULT_MIN_SAMPLE);
  if (!Number.isInteger(minSample) || minSample < 1 || minSample > 10_000) return { status: 400, body: { error: "minSample must be an integer from 1 to 10000" } };
  return { status: 200, body: computeEvaluationReport(app.data.source().db, { since, nowMs: Date.now(), minSample }) };
});
