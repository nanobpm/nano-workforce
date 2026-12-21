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
  /** Set by the callable `issue-claim-gate.bpmn` (issue #1668): the claim runs in a CALLED instance that
   *  ends right after, so it is owned by its run key alone — never bound to the transient gate instance,
   *  which the caller's later release (from the caller's own instance) could otherwise never match. */
  claimUnbound?: unknown;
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
export async function runClaim(io: ClaimIo, vars: In, ledger?: ClaimLedger, instance?: string, binding?: BindingWait): Promise<ClaimOut> {
  const repo = typeof vars.repo === "string" ? vars.repo.trim() : "";
  const issueNumber = typeof vars.issueNumber === "number" ? vars.issueNumber : Number(vars.issueNumber);
  const prior = vars.issueClaimedByUs === true;
  if (vars.claimTarget === "pr") return await runPrClaim(io, repo, vars, ledger, instance, binding);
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

/** Bound on the launch/publication handshake (PR #1778 review). */
export interface BindingWait {
  attempts: number;
  delayMs: number;
}

export const DEFAULT_BINDING_WAIT: BindingWait = { attempts: 10, delayMs: 2_000 };

/** Launch/publication handshake (PR #1778 review): a replacement convergence instance can reach its PR
 *  claim before `submitPr` publishes its `process_key`, so the row still names the REPLACED instance and
 *  the stale-instance fence would turn the claim into `unknown` (treated as free — no assignment, no
 *  foreign-assignee warning). Wait, bounded, until the row names this job's instance (or is still keyless,
 *  which the fence already handles); if it never does, FAIL the job so the engine retries the claim after
 *  binding. A genuinely stale job's instance is gone, so its failure is inert — and it never writes. */
async function awaitPrBinding(ledger: ClaimLedger, runKey: string, instance: string, wait: BindingWait): Promise<void> {
  if (!ledger.currentInstance) return;
  for (let i = 0; ; i++) {
    const current = await ledger.currentInstance(runKey);
    if (current === null || current === instance) return;
    if (i + 1 >= wait.attempts) {
      throw new Error(`pr.issue-claim: ${runKey} is bound to instance ${current}, not ${instance}; retrying once the replacement run is published`);
    }
    await new Promise((r) => setTimeout(r, wait.delayMs));
  }
}

/** The convergence entry's PR claim (issue #1667): same outputs, same lock-warning routing. */
async function runPrClaim(io: ClaimIo, repo: string, vars: In, ledger?: ClaimLedger, instance?: string, binding: BindingWait = DEFAULT_BINDING_WAIT): Promise<ClaimOut> {
  const prior = vars.issueClaimedByUs === true;
  const prNumber = typeof vars.prNumber === "number" ? vars.prNumber : Number(vars.prNumber);
  if (!repo || !Number.isInteger(prNumber) || prNumber <= 0) {
    return { claimOutcome: "unknown", claimHolders: "", issueClaimedByUs: prior, claimTakeover: false };
  }
  const runKey = typeof vars.prKey === "string" ? vars.prKey.trim() : "";
  const ref = ledger && runKey ? { ledger, runKey, instance } : undefined;
  if (ledger && runKey && instance) await awaitPrBinding(ledger, runKey, instance, binding);
  const r = await claimPr(io, repo, prNumber, { takeover: vars.claimTakeover === true, claimedByUs: prior, ref });
  // Always set (blank when the PR itself is the claim) so a stale blocker never survives a re-check.
  return { claimOutcome: r.outcome, claimHolders: formatHolders(r.holders), issueClaimedByUs: r.claimedByUs, claimTakeover: false, claimBlocker: r.blocker ?? "" };
}

export function makeHandler(io: () => ClaimIo): AppJobHandler<In, ClaimOut> {
  return async (job, app) => {
    const instance = job.variables.claimUnbound === true ? undefined : String(job.processInstanceKey);
    const out = await runClaim(io(), job.variables, app?.data ? dbClaimLedger(app.data) : undefined, instance);
    if (out.claimOutcome === "unknown") app?.log?.warn("issue-claim: claim could not be evaluated; continuing", { repo: job.variables.repo, issueNumber: job.variables.issueNumber });
    else app?.log?.info("issue-claim", { repo: job.variables.repo, issueNumber: job.variables.issueNumber, outcome: out.claimOutcome });
    return out;
  };
}

export default retryingGithubWorker(makeHandler(() => githubClaimIo()));
