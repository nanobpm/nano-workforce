// pr.record-feature-abandoned — persists a human's ABANDON of a stalled readiness preflight (issue
// #1244, PR #1304 review). The `readiness-preflight` abandon arm raises `Error_readinessAbandoned`,
// caught by `be_readiness_abandoned` in feature.bpmn; this task sits on that edge BEFORE the instance
// completes. Without it the instance would end COMPLETED with the row still `running` and no PR, so the
// poller's completion edge (`deriveFeatureCompletion`) would fold it to `skipped` / "nothing to do",
// silently losing the human's abandon outcome.
//
// The write is the same guarded CAS the poller uses (`foldCompletedFeatureRun`): it flips only the exact
// incarnation this instance owns (feature_key + process_key + status=running), so a concurrent resubmit
// is never clobbered, a plan slice without a `feature_runs` row is a no-op, and a retried job is
// idempotent (the second write matches zero rows).
import type { AppJobHandler } from "@nanobpm/urban";
import { foldCompletedFeatureRun } from "../../app/feature.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.record-feature-abandoned"];

/** The `delivery_label` an abandoned-readiness run carries. */
export const READINESS_ABANDONED_LABEL = "upstream never ready (abandoned)";

const handler: AppJobHandler<In> = async (job, app) => {
  const featureKey = job.variables.featureKey;
  if (!featureKey) {
    throw new Error("record-feature-abandoned: featureKey missing — the feature.bpmn abandon edge's dataEnvelope has regressed");
  }
  if (job.processInstanceKey == null) {
    throw new Error("record-feature-abandoned: job has no processInstanceKey — cannot guard the incarnation");
  }
  const changed = await foldCompletedFeatureRun(app.data, featureKey, String(job.processInstanceKey), "abandoned", READINESS_ABANDONED_LABEL);
  app.log.info("record-feature-abandoned", { featureKey, changed });
  return {};
};

export default handler;
