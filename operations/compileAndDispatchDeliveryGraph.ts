// POST /app/api/actions/delivery-graph/compile-and-dispatch → operationId
// `compileAndDispatchDeliveryGraph` (issue #1061). The OPERATOR-ONLY one-call path: compile + stage the
// graph through the canonical `compileAndStageDeliveryGraph` (the same flow `compileDeliveryGraph`
// uses), then — only when the compile is `ready` — dispatch the staged proposal by its digest through
// the canonical `dispatchStagedProposal` (the same flow `dispatchDeliveryGraph` uses). No parallel
// implementation of either stage (AGENTS.md "no drift surfaces"). Like `dispatchDeliveryGraph`, it is
// `x-mcp`-excluded and `audience: operator`, so the agent surface still ends at stage.

import { compileAndStageDeliveryGraph } from "../app/deliveryGraphStage.ts";
import { requireOperator } from "../app/identity.ts";
import { resolvePublicOrigin } from "../app/resolveApiBase.ts";
import { defineOperation } from "../nano-generated/operations.ts";
import { dispatchStagedProposal } from "./dispatchDeliveryGraph.ts";

export default defineOperation("compileAndDispatchDeliveryGraph", async ({ body, req, caller }, app) => {
  const graph = body?.graph;
  const graphJson = JSON.stringify(graph);
  const staged = await compileAndStageDeliveryGraph(app.data, graph, graphJson, resolvePublicOrigin(req));
  if (!staged.ok) {
    app.log.warn("compile-and-dispatch-delivery-graph rejected: compile not ready", { errors: staged.body.errors.length });
    return { status: 400, body: { dispatched: false, compile: staged.body } };
  }
  // Issue #1189: dispatching a run is an operator command (auth off → the single operator). The
  // compile + stage above stays open: it only previews, like the stage-only door.
  const operator = requireOperator(caller);
  if (!operator.ok) {
    return { status: operator.status, body: { dispatched: false, compile: staged.body, dispatch: { ok: false, error: operator.body.detail } } };
  }
  const dispatch = await dispatchStagedProposal(app, { ...(body?.dispatch ?? {}), digest: staged.digest }, graphJson, caller);
  app.log.info("compile-and-dispatch-delivery-graph", { digest: staged.digest, status: dispatch.status });
  return { status: dispatch.status, body: { dispatched: dispatch.status === 202, compile: staged.body, dispatch: dispatch.body } };
});
