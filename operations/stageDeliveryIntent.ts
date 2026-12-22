// POST /app/api/actions/graph-intent/stage → operationId `stageDeliveryIntent` (`nwf graph
// stage-intent`, issue #1581, part of epic #1576). Runs EXACTLY the validation + lowering of
// `planDeliveryIntent` (`previewIssueIntent`), then hands the lowered graph to the ONE shared
// compile-and-stage flow (`compileAndStageDeliveryGraph`) the raw `compileDeliveryGraph` and
// `sequenceIssues` doors use — one compiler, one staging path, content-addressed by the same digest.
// It persists a `staged` proposal ONLY and returns the digest, the navigational cockpit `reviewUrl` and
// the compact plan. Nothing in the response can start a run: dispatch stays an operator-only cockpit
// action (ADR 0005 Decision 7 / issue #460). An invalid intent is a 400 and nothing is staged.
import { compileAndStageDeliveryGraph } from "../app/deliveryGraphStage.ts";
import { previewIssueIntent } from "../app/issueIntentGraph.ts";
import { diagnoseIssueIntentErrors, projectIssueIntentPlan } from "../app/issueIntentPlan.ts";
import { resolvePublicOrigin } from "../app/resolveApiBase.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("stageDeliveryIntent", async ({ body, req }, app) => {
  const preview = await previewIssueIntent(body);
  if (!preview.ok) {
    const failure = diagnoseIssueIntentErrors(preview.errors);
    app.log.warn("graph-intent stage rejected", { errors: failure.errors.total });
    return { status: 400, body: { error: "invalid delivery intent", errors: { ...failure.errors } } };
  }
  const graph = preview.lowered.graph;
  const staged = await compileAndStageDeliveryGraph(app.data, graph, JSON.stringify(graph), resolvePublicOrigin(req));
  if (!staged.ok) {
    // The preview already ran the same compiler + authoring gate, so this is unreachable for a valid
    // intent; surface it through the same diagnostics contract rather than a 500.
    app.log.error("graph-intent stage compile failed after a clean preview", { errors: staged.body.errors.length });
    const failure = diagnoseIssueIntentErrors(
      staged.body.errors.map((e) => ({ code: "graph_invalid", path: "issues", message: e.message, graphPath: e.path })),
    );
    return { status: 400, body: { error: "generated delivery graph failed to compile", errors: { ...failure.errors } } };
  }
  const plan = projectIssueIntentPlan(preview);
  app.log.info("graph-intent staged", { digest: staged.digest, issues: plan.counts.issues });
  return { status: 200, body: { ...staged.body, plan: { ...plan } } };
});
