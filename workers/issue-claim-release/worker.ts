// pr.issue-claim-release — drop the cross-instance issue claim when a run ends WITHOUT closing its issue
// (issue #1349): cancelled, abandoned, or failed terminally. Removes ONLY our assignment, and only if
// this run added it (`issueClaimedByUs`); another user's assignment is never touched. A completed run
// does not pass through here — the merge closes the issue and the assignment stays as the record.
// Non-blocking: a failed removal never fails the job; it is recorded `release_pending` in the durable
// ledger and retried by the poller (`pollIssueClaims`) until GitHub confirms it.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { type ClaimIo, type ClaimLedger, githubClaimIo, releaseIssueClaim } from "../../app/issueClaim.ts";
import { dbClaimLedger } from "../../app/issueClaimStore.ts";
import { lockRunKeyOf } from "../../app/repoLockStore.ts";
import { ancestorInstanceOf, callerDepthOf, engineParentOf } from "../issue-claim/worker.ts";

interface In {
  repo?: unknown;
  issueNumber?: unknown;
  issueClaimedByUs?: unknown;
  featureKey?: unknown;
  /** A plan-fanout release (issue #1668) has no `featureKey` in scope: its run key derives from the
   *  seeded `planKey` via the ONE canonical `lockRunKeyOf` (PR #1792 review) — a task-local ioMapping
   *  synthesising `featureKey` arrives blank, so the ledger would never settle. */
  planKey?: unknown;
  /** Release on behalf of the run `claimCallerDepth` instances above this job's own (issue #1795): an
   *  implement-cell slice releases its adopted sub-issue claim, which is bound to the PLAN instance. */
  claimCallerDepth?: unknown;
}

export async function runRelease(io: ClaimIo, vars: In, ledger?: ClaimLedger, instance?: string): Promise<{ issueClaimedByUs: boolean }> {
  const repo = typeof vars.repo === "string" ? vars.repo.trim() : "";
  const issueNumber = typeof vars.issueNumber === "number" ? vars.issueNumber : Number(vars.issueNumber);
  const str = (v: unknown): string | null => (typeof v === "string" ? v.trim() : null);
  const runKey = lockRunKeyOf({ featureKey: str(vars.featureKey), planKey: str(vars.planKey) }) ?? "";
  const ref = ledger && runKey ? { ledger, runKey, instance } : undefined;
  const valid = !!repo && Number.isInteger(issueNumber) && issueNumber > 0;
  if (!valid) return { issueClaimedByUs: vars.issueClaimedByUs === true };
  if (vars.issueClaimedByUs !== true && !ref) return { issueClaimedByUs: false };
  // Ownership is the variable OR the durable ledger (a claim job whose completion was lost), read UNDER the
  // claim lock (issue #2017): an in-flight claim that wrote first is seen and released, never missed.
  let claimed = false;
  const owns = async (): Promise<boolean> => {
    claimed = vars.issueClaimedByUs === true || (ref ? await ref.ledger.owns(runKey, repo, issueNumber) : false);
    return claimed;
  };
  // A failed release is recorded `release_pending` in the ledger; the poller retries it until confirmed.
  const settled = await releaseIssueClaim(io, repo, issueNumber, true, ref, owns);
  return { issueClaimedByUs: claimed && !settled };
}

export function makeHandler(io: () => ClaimIo): AppJobHandler<In, { issueClaimedByUs: boolean }> {
  return async (job, app) => {
    const depth = callerDepthOf(job.variables.claimCallerDepth, 0);
    const instance = await ancestorInstanceOf(String(job.processInstanceKey), depth, engineParentOf(app?.engine), "pr.issue-claim-release");
    const out = await runRelease(io(), job.variables, app?.data ? dbClaimLedger(app.data) : undefined, instance);
    app?.log?.info("issue-claim-release", { repo: job.variables.repo, issueNumber: job.variables.issueNumber, stillClaimed: out.issueClaimedByUs });
    return out;
  };
}

export default retryingGithubWorker(makeHandler(() => githubClaimIo()));
