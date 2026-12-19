// GET /app/api/compute/executions → operationId `listComputeExecutions` (issue #1560). The individual
// commands behind a compute aggregate, ordered by CPU, wall time or max RSS with stable keyset
// pagination, from the canonical read (`computeExecutions`, app/computeUsage.ts);
// `d8ctl … compute executions`. Identifiers, classification and counters only — never commands or
// output; each row links to the authorized agent-history read. Guarded like the other compute reads.
import { computeAuthorized, computeExecutions, parseComputeExecutionsQuery } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("listComputeExecutions", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("listComputeExecutions rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const parsed = parseComputeExecutionsQuery(query);
  if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
  return { status: 200, body: computeExecutions(app.data.source().db, { ...parsed.value, nowMs: Date.now() }) };
});
