// pr.issue-claim-release — drop the cross-instance issue claim when a run ends WITHOUT closing its issue
// (issue #1349): cancelled, abandoned, or failed terminally. Removes ONLY our assignment, and only if
// this run added it (`issueClaimedByUs`); another user's assignment is never touched. A completed run
// does not pass through here — the merge closes the issue and the assignment stays as the record.
// Best-effort: a failed removal is logged, never an incident (the run is ending anyway).
import type { AppJobHandler } from "@nanobpm/urban";
import { type ClaimIo, githubClaimIo, releaseIssueClaim } from "../../app/issueClaim.ts";

interface In {
  repo?: unknown;
  issueNumber?: unknown;
  issueClaimedByUs?: unknown;
}

export async function runRelease(io: ClaimIo, vars: In): Promise<{ issueClaimedByUs: boolean }> {
  const repo = typeof vars.repo === "string" ? vars.repo.trim() : "";
  const issueNumber = typeof vars.issueNumber === "number" ? vars.issueNumber : Number(vars.issueNumber);
  const claimed = vars.issueClaimedByUs === true;
  if (!claimed || !repo || !Number.isInteger(issueNumber) || issueNumber <= 0) return { issueClaimedByUs: claimed };
  const removed = await releaseIssueClaim(io, repo, issueNumber, claimed);
  return { issueClaimedByUs: !removed && claimed };
}

export function makeHandler(io: () => ClaimIo): AppJobHandler<In, { issueClaimedByUs: boolean }> {
  return async (job, app) => {
    const out = await runRelease(io(), job.variables);
    app?.log?.info("issue-claim-release", { repo: job.variables.repo, issueNumber: job.variables.issueNumber, stillClaimed: out.issueClaimedByUs });
    return out;
  };
}

export default makeHandler(() => githubClaimIo());
