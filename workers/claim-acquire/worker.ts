// claim.acquire — the ONE claim step (issue #1349): read the issue (feature run) or the PR and its
// closing issues (convergence run), and assign the nwf login to every unassigned subject, recording each
// assignment we add in the durable `issue_claims` ledger keyed by the owning run (`claimOwnerKey`). A
// subject assigned ONLY to other logins returns `locked` (claim.bpmn escalates with the lock warning and
// creates no agent job); `claimTakeOver` (the human's "take over") adds us alongside them.
// Idempotent: a redelivered job sees our own assignment and returns `ours`.
import type { AppJobHandler } from "@nanobpm/urban";
import { acquireClaim } from "../../app/claim.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["claim.acquire"];

const handler: AppJobHandler<In> = async (job, app) => {
  const { repo, claimIssueNumber, claimPrNumber, claimTakeOver, claimOwnerKey } = job.variables;
  if (!repo || !claimOwnerKey || (!claimIssueNumber && !claimPrNumber)) {
    throw new Error("claim.acquire: repo, claimOwnerKey and an issue or PR number are required — the claim dataEnvelope has regressed");
  }
  const r = await acquireClaim(app.data, {
    ownerKey: claimOwnerKey,
    repo,
    issueNumber: claimIssueNumber,
    prNumber: claimPrNumber,
    takeOver: claimTakeOver === true,
  });
  app.log.info("claim.acquire", { repo, issue: claimIssueNumber, pr: claimPrNumber, ...r });
  return { claimOutcome: r.outcome, claimHolders: r.holders, claimSubjects: r.lockedSubjects, claimTakeOver: false };
};

export default handler;
