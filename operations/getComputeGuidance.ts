// GET /app/api/compute/guidance?repo=owner/repo → operationId `getComputeGuidance` (issue #1561).
// Versioned repository command cost profiles and scope comparisons from the ONE canonical
// `computeGuidance` (app/computeGuidance.ts); `d8ctl … compute guidance --repo=owner/repo`.
// Read-only and advisory: nothing here reaches an agent prompt.
import { computeGuidance, parseGuidanceRepo } from "../app/computeGuidance.ts";
import { computeAuthorized } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("getComputeGuidance", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("getComputeGuidance rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const repo = parseGuidanceRepo(query.repo);
  if (!repo) return { status: 400, body: { error: "repo must be owner/repo" } };
  return { status: 200, body: computeGuidance(app.data.source().db, { repo, nowMs: Date.now() }) };
});
