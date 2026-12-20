// pr.record-plan-abandoned — persists a human's ABANDON of a plan whose repo-lock wait timed out (issue
// #1318). Sits on plan-fanout.bpmn's lock-drain abandon edge after the lock is released and BEFORE the
// instance completes; otherwise the taskless `planning` row is folded to `done` by
// pollTasklessPlanTermination, losing the operator's decision. Guarded on the exact incarnation.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { foldAbandonedPlan, PLAN_LOCK_ABANDONED_OUTCOME } from "../../app/plan.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.record-plan-abandoned"];

const handler: AppJobHandler<In> = async (job, app) => {
  const planKey = job.variables.planKey;
  if (!planKey) {
    throw new Error("record-plan-abandoned: planKey missing — the plan-fanout.bpmn abandon edge's dataEnvelope has regressed");
  }
  if (job.processInstanceKey == null) {
    throw new Error("record-plan-abandoned: job has no processInstanceKey — cannot guard the incarnation");
  }
  const changed = await foldAbandonedPlan(app.data, planKey, String(job.processInstanceKey), PLAN_LOCK_ABANDONED_OUTCOME);
  app.log.info("record-plan-abandoned", { planKey, changed });
  return {};
};

export default retryingGithubWorker(handler);
