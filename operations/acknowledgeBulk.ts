// POST /app/api/actions/acknowledge-bulk → operationId `acknowledgeBulk` (issue #1151).
// The Overview page's "Dismiss selected" affordance: an operator ticks several finished rows of ONE
// section (PR convergences / Epics / Features / Delivery Graphs) and dismisses them at once.
//
// There is NO parallel dismiss path here: the op iterates the selected keys over the SAME canonical
// per-row `acknowledgeVia` helper with the SAME `ACK_SURFACES` entry the per-row Dismiss op uses, so
// every key gets exactly the per-row semantics (404 unknown / 409 not dismissable / idempotent 200).
// The op reports a per-key outcome and succeeds (200) only when every key was acknowledged; otherwise
// it returns 207 so the UI can surface the rows that were not dismissed.

import { acknowledgeVia } from "../app/acknowledge.ts";
import { ACK_KINDS, ACK_SURFACES, isAckKind } from "../app/ackSurfaces.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { requireOperator } from "../app/identity.ts";
import { defineOperation } from "../nano-generated/operations.ts";

/** Upper bound on one bulk request — a page-sized selection, not an unbounded sweep. */
export const MAX_BULK_KEYS = 200;

export default defineOperation("acknowledgeBulk", async ({ body, caller, req }, app) => {
  // Issue #1189: an operator-only command (no-op with auth disabled — the single operator).
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };

  if (!body || typeof body !== "object") {
    return { status: 400, body: { ok: false, error: "kind and keys are required" } };
  }
  const kind: unknown = Reflect.get(body, "kind");
  const keys: unknown = Reflect.get(body, "keys");
  if (!isAckKind(kind)) {
    return { status: 400, body: { ok: false, error: `kind must be one of ${ACK_KINDS.join(", ")}` } };
  }
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_BULK_KEYS) {
    return { status: 400, body: { ok: false, error: `keys must be a non-empty array of at most ${MAX_BULK_KEYS}` } };
  }
  const unique = [...new Set(keys.filter((k): k is string => typeof k === "string" && k.trim() !== ""))];
  if (unique.length !== keys.length) {
    return { status: 400, body: { ok: false, error: "keys must be distinct non-blank strings" } };
  }

  const results: { key: string; status: number; ok: boolean; error?: string }[] = [];
  const by = { caller, declaredAgent: declaredAgentOf(req, app.log) };
  for (const key of unique) {
    const r = await acknowledgeVia(app, ACK_SURFACES[kind], key, by);
    results.push({ key, status: r.status, ok: r.body.ok, ...(r.body.error ? { error: r.body.error } : {}) });
  }
  const acknowledged = results.filter((r) => r.ok).length;
  const allOk = acknowledged === results.length;
  app.log.info("operator bulk-acknowledged", { kind, requested: results.length, acknowledged });
  return {
    status: allOk ? 200 : 207,
    body: {
      ok: allOk,
      message: `acknowledged ${acknowledged} of ${results.length}`,
      ...(allOk ? {} : { error: `${results.length - acknowledged} of ${results.length} could not be dismissed` }),
      results,
    },
  };
});
