// GET /app/api/compute/executions → operationId `listComputeExecutions` (issue #1560). The commands
// behind a compute aggregate, most expensive first, from the canonical `listComputeExecutions`
// (app/computeExecutions.ts) over the same rows as getComputeSummary; `d8ctl … compute executions`.
// Read-only. Guarded like the other compute reads.
import { decodeCursor, EXECUTION_SORTS, listComputeExecutions, MAX_EXECUTIONS_LIMIT, parseExecutionFilters, parseExecutionSort, parseExecutionsLimit } from "../app/computeExecutions.ts";
import { computeAuthorized, parseComputeRange, windowOf } from "../app/computeUsage.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("listComputeExecutions", ({ req, query }, app) => {
  if (!computeAuthorized(req)) {
    app.log.warn("listComputeExecutions rejected: missing/invalid shared secret");
    return { status: 401, body: { error: "unauthorized" } };
  }
  const since = parseComputeRange(query.since);
  if (!since) return { status: 400, body: { error: "since must be one of 24h, 7d, 30d, 90d" } };
  const sort = parseExecutionSort(query.sort);
  if (!sort) return { status: 400, body: { error: `sort must be one of ${EXECUTION_SORTS.join(", ")}` } };
  const limit = parseExecutionsLimit(query.limit);
  if (limit === null) return { status: 400, body: { error: `limit must be an integer from 1 to ${MAX_EXECUTIONS_LIMIT}` } };
  const cursor = decodeCursor(query.cursor);
  if (!cursor.ok) return { status: 400, body: { error: cursor.error } };
  // A cursor carries page 1's window; one minted for another range is a stale cursor, not a page.
  const span = windowOf(since, 0);
  if (cursor.value && cursor.value.toMs - cursor.value.fromMs !== span.toMs - span.fromMs) return { status: 400, body: { error: "cursor does not match since" } };
  if (cursor.value && cursor.value.sort !== sort) return { status: 400, body: { error: "cursor does not match sort" } };
  const filters = parseExecutionFilters(query);
  if (!filters.ok) return { status: 400, body: { error: filters.error } };
  return { status: 200, body: listComputeExecutions(app.data.source().db, { since, nowMs: Date.now(), filters: filters.value, sort, limit, cursor: cursor.value }) };
});
