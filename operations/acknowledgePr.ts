// POST /app/api/actions/acknowledge-pr → operationId `acknowledgePr` (issue #641; generalised by #654).
// The nwf UI's "Dismiss" (Done ✓) affordance for a TERMINAL pull request: an operator dismisses a
// finished PR (merged / converged / abandoned / closed / failed) directly from the Overview "Active PR
// convergences" or home "Pull requests" grid so it drops out of the Active convergence list into
// History. It is the PR twin of `acknowledgeDone` / `acknowledgeDeliveryGraph` / `acknowledgeEpic` — a
// terminal PR is NOT parked at a user task, so this op completes no user task and touches no engine/
// ledger: it simply stamps `acknowledged_at` on the `pull_requests` row.
//
// This op is now a one-liner over the shared `acknowledgeVia` helper (issue #654), which gates on the
// `pull_requests_read_model` VIEW's derived `ack_open` — the SAME oracle the Dismiss button reads via
// `showWhenField` — so the affordance and the guard cannot drift. That folds in the #652 fix (a PR
// terminated out-of-band freezes base `status` non-terminal while the read model's `derived_status`
// reads `abandoned`, so the old base-`status` guard 409'd a Dismiss the UI offered) categorically: the
// guard now reads the terminal-folded `ack_open`, never the base `status`.

import { acknowledgeVia } from "../app/acknowledge.ts";
import { ACK_SURFACES } from "../app/ackSurfaces.ts";
import { pickKey } from "../app/apiShape.ts";
import { declaredAgentOf } from "../app/declaredAgent.ts";
import { requireOperator } from "../app/identity.ts";
import { defineOperation } from "../nano-generated/operations.ts";


export default defineOperation("acknowledgePr", async ({ body, caller, req }, app) => {
  // Issue #1189: an operator-only command (no-op with auth disabled — the single operator).
  const operator = requireOperator(caller);
  if (!operator.ok) return { status: operator.status, body: operator.body };

  if (!body || typeof body !== "object") {
    app.log.warn("acknowledge-pr rejected: missing request body");
    return { status: 400, body: { ok: false, error: "prKey is required" } };
  }

  // #972: the canonical Camunda/nwf name `prKey` (its legacy alias was removed).
  const prKey = pickKey(body, "prKey");
  if (!prKey) return { status: 400, body: { ok: false, error: "prKey is required" } };

  return acknowledgeVia(app, ACK_SURFACES.pr, prKey, { caller, declaredAgent: declaredAgentOf(req, app.log) });
});
