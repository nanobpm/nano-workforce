// pr.delivery-precheck — cheap pre-dispatch check before the implement cell (issue #1254).
//
// A claimed single-issue run whose issue is already closed, already delivered by a merged PR (including
// one merged from this run's own, since-deleted `feat/<task.id>` branch), or split into an epic with
// sub-issues must not spend a full implement job only to end as an escalated `skipped`. This worker
// reads GitHub (app/deliveryPrecheck.ts), and on a non-`none` verdict settles the run here: one
// evidence comment on the issue (closing it when merged-PR evidence delivers an open issue), the
// `feature_runs` row completed as `skipped` with an `already delivered` / `superseded by epic` label,
// and `deliveryVerdict` routes the token straight to End (feature.bpmn `gw-delivered`). Every read
// fails OPEN: an unreadable fact dispatches exactly as before.
import type { AppJobHandler } from "@nanobpm/urban";
import { deferredRevision, noteDeferredClosed } from "../../app/deferredFollowUp.ts";
import { ALREADY_DELIVERED_LABEL, type DeliveryVerdict, precheckIssueDelivery, SUPERSEDED_LABEL, settleIssueWithEvidence } from "../../app/deliveryPrecheck.ts";
import { settlePrecheckedFeatureRun } from "../../app/feature.ts";
import { githubRest } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { sliceBranchCreate } from "../../app/repoEnvelope.ts";
import { serialSync } from "../../app/serialTx.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.delivery-precheck"];
interface Out extends Record<string, unknown> {
  deliveryVerdict: DeliveryVerdict;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const { featureKey, repo, issueNumber } = job.variables;
  // Only a CLAIMED single-issue run implements and closes its own issue; anything else dispatches.
  if (job.variables.claimIssue !== true || !repo || !issueNumber) return { deliveryVerdict: "none" };
  const rest = githubRest("delivery-precheck.rest", process.env.GITHUB_TOKEN ?? "");
  const taskId = job.variables.task?.id;
  const branch = sliceBranchCreate(taskId) ?? undefined;
  const db = app.data.source().db;
  // Snapshot before the reads: the precheck makes several, so its "closed" may be older than a refresh.
  const deferredRev = await serialSync(() => deferredRevision(db));
  const d = await precheckIssueDelivery(rest, repo, issueNumber, branch, job.variables.baseBranch || undefined);
  app.log.info("delivery-precheck", { featureKey, verdict: d.verdict, close: d.close });
  if (d.verdict === "none") return { deliveryVerdict: "none" };
  // Issue #2028: read as already closed, so its Deferred row (if any) closes now — before the best-effort
  // evidence comment, whose failure must not leave the row open.
  if (d.observedClosed) await noteDeferredClosed(db, repo, issueNumber, deferredRev);
  try {
    await settleIssueWithEvidence(rest, repo, issueNumber, d.verdict, d.evidence, d.close, d.reopenedAt, db);
  } catch (e) {
    // An open issue we meant to CLOSE must not be left open with no owner (#1243): propagate so the
    // durable task retries / incidents instead of reporting a settled delivery.
    if (d.close) throw e;
    // Best-effort: the verdict stands (the facts were read); a failed comment/close never dispatches.
    app.log.warn("delivery-precheck: evidence comment/close failed", { featureKey, error: String(e) });
  }
  // Incarnation guard (#1254 review): `startFeature` reuses `feature_key`, so a cancelled job whose
  // GitHub reads were still pending must not mark a REPLACEMENT run skipped. Only the row whose
  // `process_key` is this job's instance is settled; a null key (a replacement still in its launch
  // window) or a different key matches zero rows. The key predicate is IN the UPDATE (atomic CAS), so a
  // re-seed between the GitHub reads and this write can never be clobbered.
  const pik = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
  const settled = await settlePrecheckedFeatureRun(app.data, featureKey, pik, d.evidence, d.verdict === "superseded" ? SUPERSEDED_LABEL : ALREADY_DELIVERED_LABEL);
  // Launch-window race (PR #1258 review): the precheck can finish before `startFeature` publishes the
  // key. Routing to End then would let completion reconciliation record a bare `skipped`, losing the
  // evidence/label. Throw so the durable task retries once the key lands (the evidence comment is
  // marker-idempotent); a genuinely different incarnation (`stale`) still routes to End untouched.
  if (settled === "pending-key") throw new Error(`delivery-precheck: ${featureKey} process_key not yet published; retrying settlement`);
  return { deliveryVerdict: d.verdict };
};

export default retryingGithubWorker(handler);
