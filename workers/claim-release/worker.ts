// claim.release — on a run that ends WITHOUT closing its issue (cancelled, abandoned), remove ONLY the
// assignments nwf added for this run (the `issue_claims` ledger keyed by featureKey / prKey), and only
// as our own login — another user's assignment is never removed (issue #1349). A completed run never
// releases: the merge closes the issue and a merged PR keeps its assignee. Idempotent: an empty or
// already-released ledger is a no-op.
//
// `claimEndReason` (convergence-loop's claim-cancel edge): stamp it as the PR row's termination reason,
// so a loop that ended at the human's "cancel" is a deliberate stop, never read as `orphaned`.
import type { AppJobHandler } from "@nanobpm/urban";
import { releaseClaim } from "../../app/claim.ts";
import { recordTerminationProvenance } from "../../app/service.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["claim.release"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { featureKey, prKey, claimOwner, claimEndReason } = job.variables;
  // `claimOwner` (a literal on the release task) picks the owning run: a convergence loop started for a
  // feature carries BOTH keys in scope, and must release only its PR claim.
  const ownerKey = claimOwner === "pr" ? prKey : featureKey;
  if (!ownerKey) throw new Error("claim.release: the owning run key (featureKey / prKey per claimOwner) is required — the claim dataEnvelope has regressed");
  const released = await releaseClaim(app.data, ownerKey);
  if (claimEndReason && prKey && job.processInstanceKey != null) {
    await recordTerminationProvenance(app.data, prKey, String(job.processInstanceKey), claimEndReason);
  }
  app.log.info("claim.release", { ownerKey, released });
  return { claimReleased: released.map((n) => `#${n}`).join(", ") };
};

export default handler;
