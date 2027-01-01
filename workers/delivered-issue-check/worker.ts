// pr.delivered-issue-check — terminal check of a single-issue feature run (issue #1511).
//
// First step of `issue-delivery-settle`, which the poller starts once a feature run reconciles to
// `merged`. When every PR the run opened has merged and its issue is still OPEN (a "Part of" body kept it
// open), it reports `issueOpenAfterDelivery` so the scope classifier judges whether to close the issue,
// and the run escalates otherwise — instead of leaving every readiness gate on that issue wedged.
import type { AppJobHandler } from "@nanobpm/urban";
import type { DeferredObserverDb } from "../../app/deferredFollowUp.ts";
import { checkDeliveredIssue, DeliveredIssueUnreadableError, ledgerFollowUpRefs, markIssueSettleDone, readableRest, recordIssueSettleInstance, SETTLE_SCOPE_REPOS_VAR, settleScopeRepos } from "../../app/deliveredIssue.ts";
import type { Rest } from "../../app/deliveryPrecheck.ts";
import { githubRest } from "../../app/github.ts";
import { classifyGithubError, retryingGithubWorker } from "../../app/githubTransient.ts";
import type { WorkerInputs, WorkerOutputs } from "../../nano-generated/worker-io.d.ts";

type In = WorkerInputs["pr.delivered-issue-check"];
type Out = WorkerOutputs["pr.delivered-issue-check"];

/** The check over an injected REST seam (unit-testable). */
export async function runDeliveredIssueCheck(rest: Rest, v: { repo?: string | null; issueNumber?: number | null; prKey?: string | null }, deferredDb?: DeferredObserverDb): Promise<Out> {
  const no: Out = { issueOpenAfterDelivery: false, deliveredPrs: "", recordedFollowUps: "" };
  if (!v.repo || !v.issueNumber || !v.prKey) return no;
  const r = await checkDeliveredIssue(readableRest(rest), v.repo, v.issueNumber, [v.prKey], deferredDb);
  if (r.state !== "open-after-delivery") return no;
  const recorded = deferredDb ? ledgerFollowUpRefs(deferredDb, r.prUrls) : [];
  return {
    issueOpenAfterDelivery: true,
    deliveredPrs: r.prUrls.join("\n"),
    recordedFollowUps: recorded.join("\n"),
    // Widens the start-time scope: a follow-up in another repo is unreadable to the classifier otherwise.
    [SETTLE_SCOPE_REPOS_VAR]: settleScopeRepos(v.repo, v.prKey, [...recorded, ...r.followUpRefs]),
  };
}

/** The repos whose issue/PR APIs the check reads: the issue's repo and the delivered PR's repo. */
function readRepos(v: { repo?: string | null; prKey?: string | null }): { issues: string[]; pulls: string[] } {
  const prRepo = (v.prKey ?? "").split("#")[0] ?? "";
  return { issues: v.repo ? [v.repo] : [], pulls: prRepo ? [prRepo] : [] };
}

/**
 * Decide how a GitHub read failure ends the check: returns the failure only when it is a VERIFIED
 * not-found (nothing to settle), and throws `err` otherwise (fail closed — retry or incident).
 * GitHub masks a denied private-resource read as 404, so a 404 counts as absence only after the SAME
 * token is shown to read the issue and pull-request list APIs of every repo the check touched (the
 * `lookupMissingPr` rule in app/service.ts); an unverifiable 404 is rethrown so settlement retries.
 */
export async function settleReadFailure(rest: Rest, v: { repo?: string | null; prKey?: string | null }, err: unknown): Promise<ReturnType<typeof classifyGithubError>> {
  if (err instanceof DeliveredIssueUnreadableError) throw err;
  const failure = classifyGithubError(err);
  if (failure.transient || failure.cause !== "not-found") throw err;
  const { issues, pulls } = readRepos(v);
  if (issues.length === 0 && pulls.length === 0) throw err;
  const probes = [...issues.map((r) => `repos/${r}/issues?state=all&per_page=1`), ...pulls.map((r) => `repos/${r}/pulls?state=all&per_page=1`)];
  for (const path of probes) {
    let list: unknown;
    try {
      list = await rest("GET", path);
    } catch {
      throw err;
    }
    if (!Array.isArray(list)) throw err;
  }
  return failure;
}

const handler: AppJobHandler<In, Out> = async (job, app) => {
  // Durably record this settle instance over its claim BEFORE it can end (a DB failure throws → retry).
  const instanceKey = job.processInstanceKey != null ? String(job.processInstanceKey) : "";
  await recordIssueSettleInstance(app.data, job.variables.featureKey ?? "", job.variables.runProcessKey ?? "", job.variables.settleClaim ?? "", instanceKey);
  const rest = githubRest("delivered-issue-check.rest", process.env.GITHUB_TOKEN ?? "");
  let out: Out;
  try {
    out = await runDeliveredIssueCheck(rest, job.variables, app.data.source().db);
  } catch (err) {
    // Fail closed: ONLY a verified not-found (a deleted issue or PR) proves there is nothing this
    // run can settle. Every other failure — transient (retry), auth/permission (401/403, incident until
    // the token is fixed), malformed or unknown — is rethrown: ending quietly would skip the
    // settlement for good, since the settle row already excludes this incarnation from future polls.
    const failure = await settleReadFailure(rest, job.variables, err);
    app.log.warn("delivered-issue-check: permanent GitHub read failure — nothing to settle", { featureKey: job.variables.featureKey, detail: failure.detail });
    out = { issueOpenAfterDelivery: false, deliveredPrs: "", recordedFollowUps: "" };
  }
  // Nothing to settle: the instance ends here, so retire it from the per-poll user-task scan.
  if (!out.issueOpenAfterDelivery) await markIssueSettleDone(app.data, instanceKey);
  app.log.info("delivered-issue-check", { featureKey: job.variables.featureKey, ...out });
  return out;
};

export default retryingGithubWorker(handler);
