// POST /app/api/actions/start/feature-batch → operationId `startFeatureBatch` (issue #1731).
// Start MANY single-issue feature runs in one request, with one outcome per issue.
//
// There is NO second start implementation here: every entry is dispatched through the SAME
// `startFeature` operation (its validation, admission, idempotency, in-flight coalescing and its ONE
// intake log line), sequentially, and its HTTP status + body are reported per entry. The route only
// validates the envelope; each item is shape-checked against the canonical FeatureStart schema and then by `startFeature` itself, so an invalid item is a
// per-entry 400 and never blocks its valid siblings. The batch is 200 when every entry was accepted
// (2xx), else 207 with the per-entry `results`.
//
// Operator-only: when NANO_PR_WEBHOOK_SECRET is configured, the `x-hook-secret` header must match.
// Bounded: a batch-wide deadline stops dispatching new entries; every unattempted entry is reported
// explicitly as `not-attempted` (status 503), so a caller always learns which entries took effect.

import { validateComponentShape } from "../app/deliveryGraphShape.ts";
import { envVar } from "../app/version.ts";
import { defineOperation } from "../nano-generated/operations.ts";
import startFeature, { startFeatureKey } from "./startFeature.ts";

/** Upper bound on one batch request. */
export const MAX_BATCH_STARTS = 50;
/** Batch-wide deadline: no NEW entry is dispatched after this much wall time. */
export const BATCH_DEADLINE_MS = 60_000;
let deadlineMs = BATCH_DEADLINE_MS;
/** Test seam: override the batch deadline (returns the previous value). */
export function setBatchDeadlineMsForTest(ms: number): number {
  const prev = deadlineMs;
  deadlineMs = ms;
  return prev;
}

export type BatchEntryResult = { index: number; issue: string | null; status: number; ok: boolean; body: unknown };

export default defineOperation("startFeatureBatch", async (input, app) => {
  const secret = envVar("NANO_PR_WEBHOOK_SECRET") ?? "";
  if (secret && input.req?.headers.get("x-hook-secret") !== secret) {
    app.log.warn("startFeatureBatch rejected: missing/invalid shared secret");
    return { status: 401, body: { ok: false, error: "unauthorized" } };
  }
  const starts: unknown = input.body && typeof input.body === "object" ? Reflect.get(input.body, "starts") : undefined;
  if (!Array.isArray(starts) || starts.length === 0 || starts.length > MAX_BATCH_STARTS) {
    return { status: 400, body: { ok: false, error: `starts must be a non-empty array of at most ${MAX_BATCH_STARTS}` } };
  }
  const deadline = Date.now() + deadlineMs;
  const results: BatchEntryResult[] = [];
  for (const [index, entry] of starts.entries()) {
    const issue = startFeatureKey(entry);
    if (Date.now() >= deadline) {
      results.push({ index, issue, status: 503, ok: false, body: { error: "not-attempted: batch deadline reached; retry this entry" } });
      continue;
    }
    // Each entry bypasses the typed single-start route, so apply the SAME canonical FeatureStart schema
    // the runtime enforces there; a shape failure is an indexed per-entry 400, never a lax dispatch.
    const shape = validateComponentShape("FeatureStart", entry);
    if (shape.length > 0) {
      results.push({ index, issue, status: 400, ok: false, body: { error: "invalid FeatureStart entry", errors: shape } });
      continue;
    }
    let status = 500;
    let body: unknown;
    try {
      const r = await startFeature({ ...input, body: entry }, app);
      status = r?.status ?? 500;
      body = r?.body ?? null;
    } catch (err) {
      body = { error: err instanceof Error ? err.message : String(err) };
    }
    results.push({ index, issue, status, ok: status >= 200 && status < 300, body });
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
