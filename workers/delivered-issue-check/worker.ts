// pr.delivered-issue-check — terminal check of a single-issue feature run (issue #1511).
//
// First step of `issue-delivery-settle`, which the poller starts once a feature run reconciles to
// `merged`. When every PR the run opened has merged and its issue is still OPEN (a "Part of" body kept it
// open), it reports `issueOpenAfterDelivery` so the scope classifier judges whether to close the issue,
// and the run escalates otherwise — instead of leaving every readiness gate on that issue wedged.
import type { AppJobHandler } from "@nanobpm/urban";
import { checkDeliveredIssue, DeliveredIssueUnreadableError } from "../../app/deliveredIssue.ts";
import type { Rest } from "../../app/deliveryPrecheck.ts";
import { githubRest } from "../../app/github.ts";
import { classifyGithubError } from "../../app/githubTransient.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.delivered-issue-check"];
type Out = WorkerOutputs["pr.delivered-issue-check"];

/** The check over an injected REST seam (unit-testable). */
export async function runDeliveredIssueCheck(rest: Rest, v: { repo?: string | null; issueNumber?: number | null; prKey?: string | null }): Promise<Out> {
  const no: Out = { issueOpenAfterDelivery: false, deliveredPrs: "" };
  if (!v.repo || !v.issueNumber || !v.prKey) return no;
  const r = await checkDeliveredIssue(rest, v.repo, v.issueNumber, [v.prKey]);
  return r.state === "open-after-delivery" ? { issueOpenAfterDelivery: true, deliveredPrs: r.prUrls.join("\n") } : no;
}

/**
 * Decide how a GitHub read failure ends the check: returns the failure when it is a definitive
 * not-found (nothing to settle), and throws `err` otherwise (fail closed — retry or incident).
 */
export function settleReadFailure(err: unknown): ReturnType<typeof classifyGithubError> {
  if (err instanceof DeliveredIssueUnreadableError) throw err;
  const failure = classifyGithubError(err);
  if (failure.transient || failure.cause !== "not-found") throw err;
  return failure;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  const rest = githubRest("delivered-issue-check.rest", process.env.GITHUB_TOKEN ?? "");
  let out: Out;
  try {
    out = await runDeliveredIssueCheck(rest, job.variables);
  } catch (err) {
    // Fail closed: ONLY a definitive not-found (a deleted issue or PR) proves there is nothing this
    // run can settle. Every other failure — transient (retry), auth/permission (401/403, incident until
    // the token is fixed), malformed or unknown — is rethrown: ending quietly would skip the
    // settlement for good, since the settle row already excludes this incarnation from future polls.
    const failure = settleReadFailure(err);
    app.log.warn("delivered-issue-check: permanent GitHub read failure — nothing to settle", { featureKey: job.variables.featureKey, detail: failure.detail });
    out = { issueOpenAfterDelivery: false, deliveredPrs: "" };
  }
  app.log.info("delivered-issue-check", { featureKey: job.variables.featureKey, ...out });
  return out;
};

export default handler;
