// pr.converge-feature — hand a single-issue run's opened PR to the convergence loop (issue #172).
//
// Reached only via the `converge?` gateway's true branch (converge requested AND the agent opened a
// keyed PR). Reuses `submitPr` — the SAME enrollment the epic waves and the standalone
// `startConvergenceLoop` action use — so a feature run's PR gets identical review-round + merge
// behaviour with no duplicated machinery. The run's positive `autoMerge` is threaded to `submitPr`
// as-is (issue #916): auto-merge → drive the merge-loop; otherwise stop at `converged`.
//
// The feature-run's OWN process ends here; the PR's live convergence/merge state lives on the
// `pull_requests` row keyed by `pr_key`, which the feature page links to. We therefore leave the
// `feature_runs` row in the terminal `converging` status (NOT an active status), so the
// instanceTracking reconciler does not mark it `abandoned` when feature.bpmn completes.
import type { AppJobHandler } from "@nanobpm/urban";
import { failUnauthorizedFeatureEnrollment, featureRuns } from "../../app/feature.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { EnrollmentUnauthorizedError, recordedOwnership } from "../../app/identity.ts";
import { parsePr } from "../../app/prParse.ts";
import { submitPr } from "../../app/prSubmit.ts";
import { awaitsResubmit } from "../../app/restoreCatchUp.ts";
import { MAX_ROUNDS } from "../../app/serviceConfig.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`ConvergeFeatureIn` in feature.bpmn) — ADR 0040.
type In = WorkerInputs["pr.converge-feature"];

const handler: AppJobHandler<In, Record<string, never>> = async (job, app) => {
  const featureKey = job.variables.featureKey;
  const prKey = typeof job.variables.prKey === "string" ? job.variables.prKey.trim() : "";
  const autoMerge = job.variables.autoMerge === true;
  const humanApproval = job.variables.humanApproval === true;
  const parsed = prKey ? parsePr(prKey) : null;
  if (!parsed) {
    // Should not happen — the gateway only routes here when record-feature emitted a parseable
    // prKey — but never enroll a phantom PR. Leave the row `opened` and end.
    app.log.warn("converge-feature: no parseable PR key, skipping hand-off", { featureKey, prKey });
    await featureRuns(app.data).update(featureKey, { status: "opened", updated_at: new Date().toISOString() });
    return {};
  }
  // The PR's own run was lost in a restore, with the dependencies it had (issue #2041). Fail before anything is
  // written: the incident stays until the operator has submitted the PR, and a retry then adopts that run.
  if (await awaitsResubmit(app.data, parsed.prKey)) {
    throw new Error(`converge-feature: the run of ${parsed.prKey} was lost in a restore; check the PR, submit it again, then retry this incident`);
  }
  // Write `converging` BEFORE enrolling the PR (issue #808 / PR #809 review). The old order —
  // `submitPr` then the status write — left an `opened` + `converge=1` + `pr_key` window spanning an
  // ALREADY-SUBMITTED, live PR: a terminate/crash in that gap stranded a row whose PR was live while
  // `pollFeatureDelivery`'s handoff edge (edge 3) read the FEATURE instance state alone and wrongly
  // folded it to `abandoned`. Flipping to `converging` first shrinks the interrupted-handoff window to
  // the (now converging-owned) gap BEFORE `submitPr`, which `pollFeatureDelivery`'s converging edge
  // (edge 1) heals by re-enrolling when the PR row is still missing (idempotent, mirroring the
  // promotion-PR re-enroll in `pollPromotion`). The reorder is safe: `submitPr` is idempotent on the PR
  // key (it early-returns `alreadyRunning` for a non-terminal PR), and a `converging` row is owned by
  // edge (1), never by the handoff edge.
  //
  // `autoMerge` is the canonical positive merge intent (issue #916): converge-only stops at
  // `converged`; auto-merge lets the merge-loop drive the merge.
  await featureRuns(app.data).update(featureKey, {
    status: "converging",
    pr_key: parsed.prKey,
    updated_at: new Date().toISOString(),
  });
  // Propagate the feature run's escalation-steward opt-in (issue #889) to the convergence loop:
  // read the durable flag off the `feature_runs` row (the source of truth) and hand it to `submitPr`.
  const featureRow = await featureRuns(app.data).get(featureKey);
  const autoResolve = featureRow?.auto_resolve_escalations === 1;
  // Propagate the run's operator custom instructions (issue #956) the same way. Read the DURABLE
  // text off the `feature_runs` row — persisted by `startFeature` before the instance/handoff
  // existed (issue #956 review) — NOT the job variable: the worker publishes `converging` BEFORE
  // enrolling, so `pollFeatureDelivery`'s re-enroll edge can win the race (or recover an
  // interrupted handoff) with no job variables at all. Both paths now read this one durable source,
  // so the steering survives the worker/poller interleaving.
  const rowInstructions = featureRow?.custom_instructions;
  const customInstructions = typeof rowInstructions === "string" && rowInstructions.trim() !== "" ? rowInstructions : null;
  // Issue #1189 review: the convergence loop continues the feature's submission — carry its recorded
  // submitter/team ownership onto the enrolled PR (unrecorded → unassigned, the repo's group).
  const ownership = recordedOwnership(app.data, { kind: "feature", subjectKey: featureKey }, parsed.repo);
  try {
    await submitPr(app.data, app.engine, parsed, [], MAX_ROUNDS, false, featureKey, humanApproval, autoResolve, autoMerge, null, null, customInstructions, null, false, true, ownership);
  } catch (err) {
    // Issue #1940: a repository-authorization refusal is permanent — fail the run, never retry it.
    if (!(err instanceof EnrollmentUnauthorizedError)) throw err;
    // Guarded on THIS feature instance, so a delayed refusal never fails a replacement run.
    const originKey = job.processInstanceKey != null ? String(job.processInstanceKey) : (featureRow?.process_key ?? null);
    await failUnauthorizedFeatureEnrollment(app.data, featureKey, originKey, parsed.prKey, err.message);
    app.log.warn("converge-feature: PR enrollment refused by repository authorization", { featureKey, prKey: parsed.prKey });
    return {};
  }
  app.log.info("converge-feature: enrolled PR into convergence loop", {
    featureKey,
    prKey: parsed.prKey,
    autoMerge,
    humanApproval,
    autoResolveEscalations: autoResolve,
    hasCustomInstructions: customInstructions != null,
  });
  return {};
};

export default retryingGithubWorker(handler);
