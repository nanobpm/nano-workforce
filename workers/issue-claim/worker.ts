// pr.issue-claim — take the cross-instance claim on a feature run's issue (issue #1349).
//
// The ONE canonical claim step (app/issueClaim.ts): unassigned → assign us and continue; already ours →
// continue; assigned only to other logins → `held`, which feature.bpmn routes to the lock-warning
// escalation (take over / wait / cancel) before any agent work. Re-run by the escalation's wait loop and
// its take-over arm (`claimTakeover = true`). `issueClaimedByUs` records that THIS run added the
// assignment, so a release removes only an assignment nwf added.
import { type AppJobHandler, RetryLaterError } from "@nanobpm/urban";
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
   *  ends right after, so it is bound to the CALLER's instance (the gate's parent), never the transient
   *  gate instance — the caller's later release matches it, and a delayed job from a cancelled caller is
   *  fenced against the run's current instance (PR #1792 review). */
  claimForCaller?: unknown;
  /** How many instances above the claim job's own the acting run sits (issue #1795): absent means the
   *  gate's direct caller (1). An implement-cell slice's gate passes 2, so an adopted sub-issue's claim
   *  binds to the PLAN instance (gate → implement-cell → plan-fanout) its `plan:<planKey>` key names. */
  claimCallerDepth?: unknown;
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
export async function runClaim(io: ClaimIo, vars: In, ledger?: ClaimLedger, instance?: string, binding?: BindingWait, attemptLive?: () => Promise<boolean>): Promise<ClaimOut> {
  const repo = typeof vars.repo === "string" ? vars.repo.trim() : "";
  const issueNumber = typeof vars.issueNumber === "number" ? vars.issueNumber : Number(vars.issueNumber);
  const prior = vars.issueClaimedByUs === true;
  if (vars.claimTarget === "pr") return await runPrClaim(io, repo, vars, ledger, instance, binding);
  if (!repo || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    return { claimOutcome: "unknown", claimHolders: "", issueClaimedByUs: prior, claimTakeover: false };
  }
  const runKey = typeof vars.featureKey === "string" ? vars.featureKey.trim() : "";
  const launch = typeof vars.launchedAt === "string" && vars.launchedAt.trim() ? vars.launchedAt.trim() : undefined;
  const forCaller = vars.claimForCaller === true;
  const ref = ledger && runKey ? { ledger, runKey, instance, launch, requireBound: forCaller && !!instance, attemptLive: forCaller ? attemptLive : undefined } : undefined;
  if (ledger && runKey && instance && forCaller) await awaitCallerBinding(ledger, runKey, binding ?? DEFAULT_BINDING_WAIT);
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

/** Relaunch handshake for a claim-gate caller (PR #1792 review): a plan or graph relaunch reuses the
 *  run key and clears its `process_key` until the replacement binds, so a tracked caller row with NO
 *  bound instance (and no launch generation to prove currency) cannot tell a delayed job of the
 *  cancelled run from the replacement's. Wait, bounded, for the binding; if it never lands, FAIL the job
 *  so the engine retries the claim after binding (a stale job's instance is gone, so its failure is
 *  inert) — never treat the keyless window as unfenced. An untracked key (no row) is left to the fence. */
export async function awaitCallerBinding(ledger: ClaimLedger, runKey: string, wait: BindingWait): Promise<void> {
  if (!ledger.currentRun) return;
  for (let i = 0; ; i++) {
    const run = await ledger.currentRun(runKey);
    if (run === null || run.instance !== null || run.launch !== null) return;
    if (i + 1 >= wait.attempts) {
      throw new Error(`issue.claim: caller run ${runKey} has no bound instance yet; retrying the claim once the relaunched run binds`);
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

/** Reads an instance's immediate parent (the claim gate's caller): `null` when the instance has none,
 *  `undefined` when the instance itself is not visible in the engine's search yet. */
export type ParentInstanceOf = (processInstanceKey: string) => Promise<string | null | undefined>;

/** The instance a claim job acts for: its own, or — for a claim-gate job — its CALLER's (`claimCallerDepth`
 *  levels up, default 1). A gate job whose caller cannot be resolved FAILS (the engine retries it), never
 *  acquires unfenced (PR #1792 review). */
export async function claimInstanceOf(job: { processInstanceKey?: unknown; variables: In }, parentOf: ParentInstanceOf | undefined, sleep?: Sleep): Promise<string> {
  const own = String(job.processInstanceKey);
  if (job.variables.claimForCaller !== true) return own;
  return await ancestorInstanceOf(own, callerDepthOf(job.variables.claimCallerDepth, 1), parentOf, "pr.issue-claim", sleep);
}

/** A positive integer `claimCallerDepth`, else `fallback`. */
export function callerDepthOf(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  return raw != null && Number.isInteger(n) && n >= 0 && n <= 8 ? n : fallback;
}

type Sleep = (ms: number) => Promise<void>;

/** Waits between lookups of an instance the search does not show yet (issue #2084): the search is
 *  eventually consistent, so a gate's job can run before its own instance is visible. One budget for the
 *  whole walk (7.75 s), well inside the job lock. */
export const INSTANCE_VISIBLE_DELAYS_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000];
/** Back-off before a job that could not resolve its caller runs again. */
export const CALLER_RETRY_BACKOFF_MS = 10_000;
/** How long such a job may keep retrying without spending its retries. */
const CALLER_RETRY_MAX_TOTAL_MS = 10 * 60_000;

/** The instance `depth` parents above `own` (0 = `own`). Waits, bounded, for an instance that is not
 *  visible yet. Throws when an ancestor cannot be resolved, so the engine retries the job after a back-off
 *  rather than acting for the wrong instance. */
export async function ancestorInstanceOf(
  own: string,
  depth: number,
  parentOf: ParentInstanceOf | undefined,
  jobType: string,
  sleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string> {
  const delays = INSTANCE_VISIBLE_DELAYS_MS.values();
  let at = own;
  for (let i = 0; i < depth; i++) {
    let parent = parentOf ? await parentOf(at) : null;
    while (parentOf && parent === undefined) {
      const { value: delay } = delays.next();
      if (delay === undefined) {
        throw new RetryLaterError(`${jobType}: cannot resolve the caller of instance ${at}: it is not visible in the engine's search yet; retrying`, {
          backoffMs: CALLER_RETRY_BACKOFF_MS,
          maxTotalMs: CALLER_RETRY_MAX_TOTAL_MS,
        });
      }
      await sleep(delay);
      parent = await parentOf(at);
    }
    // Waiting doesn't give a visible instance a parent, so this spends the job's retries.
    if (!parent) {
      throw new RetryLaterError(`${jobType}: cannot resolve the caller of instance ${at}: it has no parent instance`, {
        backoffMs: CALLER_RETRY_BACKOFF_MS,
        consumeRetry: true,
      });
    }
    at = parent;
  }
  return at;
}

/** The engine-backed liveness of a claim-gate job's OWN gate instance (issue #2017): a gate terminated by
 *  its step's skip is a cancelled attempt, fenced under the claim lock; undefined without an engine. */
export function engineAttemptLive(
  engine: { searchProcessInstances(q: { processInstanceKeys: string[] }): Promise<{ state?: string | null }[]> } | undefined,
  own: string,
): (() => Promise<boolean>) | undefined {
  if (!engine) return undefined;
  return async () => {
    const [row] = await engine.searchProcessInstances({ processInstanceKeys: [own] });
    return row?.state === "ACTIVE";
  };
}

/** The engine-backed {@link ParentInstanceOf}, or undefined without an engine. */
export function engineParentOf(engine: { searchProcessInstances(q: { processInstanceKeys: string[] }): Promise<{ parentProcessInstanceKey?: string | null }[]> } | undefined): ParentInstanceOf | undefined {
  if (!engine) return undefined;
  return async (key) => {
    const [row] = await engine.searchProcessInstances({ processInstanceKeys: [key] });
    return row ? (row.parentProcessInstanceKey ?? null) : undefined;
  };
}

export function makeHandler(io: () => ClaimIo): AppJobHandler<In, ClaimOut> {
  return async (job, app) => {
    const instance = await claimInstanceOf(job, engineParentOf(app?.engine));
    const live = engineAttemptLive(app?.engine, String(job.processInstanceKey));
    const out = await runClaim(io(), job.variables, app?.data ? dbClaimLedger(app.data) : undefined, instance, undefined, live);
    if (out.claimOutcome === "unknown") app?.log?.warn("issue-claim: claim could not be evaluated; continuing", { repo: job.variables.repo, issueNumber: job.variables.issueNumber });
    else app?.log?.info("issue-claim", { repo: job.variables.repo, issueNumber: job.variables.issueNumber, outcome: out.claimOutcome });
    return out;
  };
}

export default retryingGithubWorker(makeHandler(() => githubClaimIo()));
