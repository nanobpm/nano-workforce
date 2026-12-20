// pr.issue-claim — take the cross-instance claim on a feature run's issue (issue #1349).
//
// The ONE canonical claim step (app/issueClaim.ts): unassigned → assign us and continue; already ours →
// continue; assigned only to other logins → `held`, which feature.bpmn routes to the lock-warning
// escalation (take over / wait / cancel) before any agent work. Re-run by the escalation's wait loop and
// its take-over arm (`claimTakeover = true`). `issueClaimedByUs` records that THIS run added the
// assignment, so a release removes only an assignment nwf added.
import type { AppJobHandler } from "@nanobpm/urban";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { type ClaimIo, type ClaimLedger, claimIssue, claimPr, formatHolders, githubClaimIo } from "../../app/issueClaim.ts";
import { dbClaimLedger } from "../../app/issueClaimStore.ts";

interface In {
  repo?: unknown;
  issueNumber?: unknown;
  claimTakeover?: unknown;
  issueClaimedByUs?: unknown;
  /** The run key the durable claim ledger records ownership under. */
  featureKey?: unknown;
  /** The run's launch generation (seeded by `startFeature`), fencing a replaced launch's delayed job. */
  launchedAt?: unknown;
  /** `"pr"` (issue #1667): claim the PR `prNumber` (and check its closing issues) under run key `prKey`. */
  claimTarget?: unknown;
  prNumber?: unknown;
  prKey?: unknown;
}

export interface ClaimOut extends Record<string, unknown> {
  claimOutcome: string;
  claimHolders: string;
  issueClaimedByUs: boolean;
  claimTakeover: boolean;
  /** PR-target only (issue #1667): the closing issue whose assignment holds the PR, else blank. */
  claimBlocker?: string;
}

/** Pure-ish: the claim step's result variables for one job's inputs. */
export async function runClaim(io: ClaimIo, vars: In, ledger?: ClaimLedger, instance?: string): Promise<ClaimOut> {
  const repo = typeof vars.repo === "string" ? vars.repo.trim() : "";
  const issueNumber = typeof vars.issueNumber === "number" ? vars.issueNumber : Number(vars.issueNumber);
  const prior = vars.issueClaimedByUs === true;
  if (vars.claimTarget === "pr") return await runPrClaim(io, repo, vars, ledger, instance);
  if (!repo || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    return { claimOutcome: "unknown", claimHolders: "", issueClaimedByUs: prior, claimTakeover: false };
  }
  const runKey = typeof vars.featureKey === "string" ? vars.featureKey.trim() : "";
  const launch = typeof vars.launchedAt === "string" && vars.launchedAt.trim() ? vars.launchedAt.trim() : undefined;
  const ref = ledger && runKey ? { ledger, runKey, instance, launch } : undefined;
  const r = await claimIssue(io, repo, issueNumber, { takeover: vars.claimTakeover === true, claimedByUs: prior, ref });
  // The take-over flag is one-shot: reset it so a later re-check never silently re-takes the issue.
  return { claimOutcome: r.outcome, claimHolders: formatHolders(r.holders), issueClaimedByUs: r.claimedByUs, claimTakeover: false };
}

/** The convergence entry's PR claim (issue #1667): same outputs, same lock-warning routing. */
async function runPrClaim(io: ClaimIo, repo: string, vars: In, ledger?: ClaimLedger, instance?: string): Promise<ClaimOut> {
  const prior = vars.issueClaimedByUs === true;
  const prNumber = typeof vars.prNumber === "number" ? vars.prNumber : Number(vars.prNumber);
  if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
    return { claimOutcome: "unknown", claimHolders: "", issueClaimedByUs: prior, claimTakeover: false };
  }
  const runKey = typeof vars.prKey === "string" ? vars.prKey.trim() : "";
  const ref = ledger && runKey ? { ledger, runKey, instance } : undefined;
  const r = await claimPr(io, repo, prNumber, { takeover: vars.claimTakeover === true, claimedByUs: prior, ref });
  // Always set (blank when the PR itself is the claim) so a stale blocker never survives a re-check.
  return { claimOutcome: r.outcome, claimHolders: formatHolders(r.holders), issueClaimedByUs: r.claimedByUs, claimTakeover: false, claimBlocker: r.blocker ?? "" };
}

export function makeHandler(io: () => ClaimIo): AppJobHandler<In, ClaimOut> {
  return async (job, app) => {
    const out = await runClaim(io(), job.variables, app?.data ? dbClaimLedger(app.data) : undefined, String(job.processInstanceKey));
    if (out.claimOutcome === "unknown") app?.log?.warn("issue-claim: claim could not be evaluated; continuing", { repo: job.variables.repo, issueNumber: job.variables.issueNumber });
    else app?.log?.info("issue-claim", { repo: job.variables.repo, issueNumber: job.variables.issueNumber, outcome: out.claimOutcome });
    return out;
  };
}

export default retryingGithubWorker(makeHandler(() => githubClaimIo()));
