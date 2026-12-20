// POST /app/api/actions/start/feature-batch → operationId `startFeatureBatch` (issue #1731).
// Start MANY single-issue feature runs in one request, with one outcome per issue.
//
// There is NO second start implementation here: every entry is dispatched through the SAME
// `startFeature` operation (its validation, admission, idempotency, in-flight coalescing and its ONE
// intake log line), sequentially, and its HTTP status + body are reported per entry. The batch is 200
// when every entry was accepted (2xx), else 207 with the per-entry `results`.

import { defineOperation } from "../nano-generated/operations.ts";
import startFeature, { startTarget } from "./startFeature.ts";

/** Upper bound on one batch request. */
export const MAX_BATCH_STARTS = 50;

export default defineOperation("startFeatureBatch", async (input, app) => {
  const starts: unknown = input.body && typeof input.body === "object" ? Reflect.get(input.body, "starts") : undefined;
  if (!Array.isArray(starts) || starts.length === 0 || starts.length > MAX_BATCH_STARTS) {
    return { status: 400, body: { ok: false, error: `starts must be a non-empty array of at most ${MAX_BATCH_STARTS}` } };
  }
  const results: { index: number; issue: string | null; status: number; ok: boolean; body: unknown }[] = [];
  for (const [index, entry] of starts.entries()) {
    let status = 500;
    let body: unknown;
    try {
      const r = await startFeature({ ...input, body: entry }, app);
      status = r?.status ?? 500;
      body = r?.body ?? null;
    } catch (err) {
      body = { error: err instanceof Error ? err.message : String(err) };
    }
    results.push({ index, issue: startTarget(entry), status, ok: status >= 200 && status < 300, body });
  }
  const accepted = results.filter((r) => r.ok).length;
  const allOk = accepted === results.length;
  app.log.info("feature batch start", { requested: results.length, accepted });
  return {
    status: allOk ? 200 : 207,
    body: {
      ok: allOk,
      message: `started ${accepted} of ${results.length}`,
      ...(allOk ? {} : { error: `${results.length - accepted} of ${results.length} could not be started` }),
      results,
    },
  };
});
