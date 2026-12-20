// POST /app/api/actions/graph-intent/plan → operationId `planDeliveryIntent` (`nwf graph plan`, issue
// #1581, part of epic #1576). The PURE planning door for an issue-dependency intent: validate, lower
// through the canonical lifecycle and the SAME delivery-graph compiler the raw doors use, and return the
// compact plan (`planIssueIntent`, app/issueIntentPlan.ts). It never persists, deploys or dispatches —
// it takes no data-layer handle at all. `stageDeliveryIntent` runs the identical validation/lowering
// and then stages.
import { planIssueIntent } from "../app/issueIntentPlan.ts";
import { defineOperation } from "../nano-generated/operations.ts";

export default defineOperation("planDeliveryIntent", async ({ body }, app) => {
  const plan = await planIssueIntent(body);
  if (!plan.ok) {
    app.log.warn("graph-intent plan rejected", { errors: plan.errors.total });
    return { status: 400, body: { error: "invalid delivery intent", errors: { ...plan.errors } } };
  }
  app.log.info("graph-intent planned (not staged)", { digest: plan.digest, issues: plan.counts.issues });
  return { status: 200, body: { ...plan } };
});
