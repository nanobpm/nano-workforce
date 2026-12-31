// nano-workforce — the app's business logic over the Urban runtime seams (ADR 0055).
//
// The action handlers (`actions/*.ts`) and the review-ready poller (`main.ts`) both call
// these functions. Actions receive `app.data` (the typed datasource gateway) and
// `app.engine` (the transport-agnostic engine client) from the injected `AppApi`; the
// poller passes the same `DataLayer` + `EngineClient` obtained from `main.ts`.
//
// Data access goes through the record-oriented gateway (`data.table<T>(name, pk)` — the RAD
// `Table<T>` surface), not hand-written SQL. Row shapes are declared inline here.

import { randomUUID } from "node:crypto";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { pollIncidents, pollJobActivation, pollQueuedJobsOfFinishedPrs } from "./activationPasses.ts";
import { AGENT_SLA_TIMEOUT } from "./agentSla.ts";
import { defaultFollowUpStarter, pollAutoAcceptFollowUps } from "./autoAccept.ts";
import { currentBatchGithub, pollFootprintActuals, recoverUnlinkedBatches } from "./batchDispatch.ts";
import { pollDeferredRefresh } from "./deferredRefresh.ts";
import { adoptSettleInstance, claimIssueSettle, ISSUE_DELIVERY_SETTLE_PROCESS_ID, installIssueSettle, listUnsettledMergedRuns, pollDeliveredIssueSettle, SETTLE_SCOPE_REPOS_VAR, settleScopeRepos } from "./deliveredIssue.ts";
import { derivePlanDelivery, engineStagePlan, FEATURE_ACTIVE_STATUSES, PLAN_ACTIVE_STATUSES, PR_ACTIVE_STATUSES, pollDeliveryGraphPhase, pollDeliveryProposals, pollEpicPhase, pollFeatureDelivery, pollTasklessPlanTermination } from "./deliveryPasses.ts";
import { fetchSubIssueKeys } from "./deliveryPrecheck.ts";
import { settleEndedQueueEntries } from "./endedQueueEntries.ts";
import { type EngineRest, engineHeaderSource } from "./engineAuth.ts";
import { pollEscalationSteward, pollFrictionSweep, pollUserTasks } from "./escalationPasses.ts";
import { featureEscalations, featureRuns, featureRunsTracking } from "./feature.ts";
import { issueDependencyReadiness } from "./featureReadiness.ts";
import { defaultCloseCompleted, defaultFollowUpGithub, defaultIssueClosure, defaultIssueReopenedAt, defaultPrMergedAt } from "./followUpGithub.ts";
import { pollFollowUps, resolveKeyNocase } from "./followUps.ts";
import { forkCiApprovedKeys, pollForkCiApprovals } from "./forkPr.ts";
import { pollCapabilityGatesImpl, pollPromotion, pollWaitGate, pollWaveGatesImpl } from "./gatePasses.ts";
import { approveWorkflowRun, fetchClaimTargetState, fetchIssueState, fetchPrHead, fetchPrState, githubRest, listActionRequiredRuns, prefetchPrSnapshots, prSnapshots, runInPollPass } from "./github.ts";
import { pollGithubTransientIncidents } from "./githubIncidentRevival.ts";
import { withGithubStage } from "./githubUsage.ts";
import { pruneHostMemoryOwned } from "./hostMemory.ts";
import { refreshIntermittentTests } from "./intermittentTests.ts";
import { githubClaimIo } from "./issueClaim.ts";
import { pollIssueClaims, withGraphStepClaimLiveness } from "./issueClaimStore.ts";
import { type DeliveryOwnerReaders, parentLiveOwner, pollUnownedSkippedFeatures, unownedLabelPatch } from "./issueOwnership.ts";
import { listIssueComments, retryOutstandingIssuePrLinks } from "./issuePrLink.ts";
import { pollLineage } from "./lineage.ts";
import { healFalseMerges } from "./mergedTruth.ts";
import { dispatchFollowUpPolicyFrom, loadMergeProtocolChecked, loadMergeProtocolOutcome, refreshMergeProtocolDiagnostics } from "./mergeProtocol.ts";
import { pollMerges } from "./mergeStage.ts";
import { lookupMissingPr, reconcileMissingPrRows } from "./missingPr.ts";
import { featureEscalationsOrphanStore, pollOrphanPrSweep, sqlPrReleaseStore } from "./orphanPrSweep.ts";
import { sweepOptedOutOverlaps } from "./overlapOrdering.ts";
import { admitPlan, ESCALATION_SLA_TIMEOUT, plansTracking } from "./plan.ts";
import { retryStaleOverlapBodies } from "./prOverlap.ts";
import { parsePr } from "./prParse.ts";
import { reviewWaiterRefs, trackedPrRefs, workforceOwnedProcessKeys } from "./prProjection.ts";
import { githubLimitReader, pollPrSlots } from "./prSlots.ts";
import { prsTracking } from "./prSubmit.ts";
import { currentReleaseGateGithub } from "./releaseGate.ts";
import { pollRepoLocks, repoLockDeps } from "./repoLockReconciler.ts";
import { withTrackedRunsScanMemo } from "./repoLockStore.ts";
import { pollReviews } from "./reviewStage.ts";
import { deliverySettleState, isSplitRunCurrent, listMergedSplitRuns, pollSplitParents, splitParentStore } from "./splitParents.ts";
import { currentTriageGithub, pollTriageReplies } from "./triage.ts";
import { ADOPT_HEAD_TIMEOUT_MS, pollUnmanagedPrs } from "./unmanagedPrPass.ts";


/** The ONE "does a live delivery unit own issue repo#n" reader (#1243/#1254/#1765): a live epic plan
 *  for the issue itself, or a live run/plan on any open sub-issue, read through the TRACKING views (a
 *  cancelled instance is `abandoned`) — and a converging run is live only while its PR is. */
function issueLiveOwner(data: DataLayer, token: string): (repo: string, n: number, excludeSubs?: readonly string[]) => Promise<boolean | null> {
  return async (repo, n, excludeSubs) => {
    const excluded = new Set((excludeSubs ?? []).map((k) => k.toLowerCase()));
    const readers: DeliveryOwnerReaders = {
      plan: async (k) => {
        // Case-insensitive key resolution (#1768 review): a differently cased stored key must
        // not hide a live owner. An ambiguous match throws → unknown (fail closed) below.
        const key = resolveKeyNocase(data, "plans", "plan_key", k);
        const p = key ? await plansTracking(data).get(key) : undefined;
        return p ? { ...p, delivery: await derivePlanDelivery(data, p) } : p;
      },
      run: async (k) => {
        const key = resolveKeyNocase(data, "feature_runs", "feature_key", k);
        return key ? featureRunsTracking(data).get(key) : undefined;
      },
      pr: (k) => prsTracking(data).get(k),
      planActive: PLAN_ACTIVE_STATUSES,
      runActive: FEATURE_ACTIVE_STATUSES,
      prActive: PR_ACTIVE_STATUSES,
    };
    return parentLiveOwner(`${repo}#${n}`, readers, async () => {
      const subs = await fetchSubIssueKeys(githubRest("service.fetch-sub-issue-keys", token), repo, n);
      return subs === null ? null : subs.filter((k) => !excluded.has(k.toLowerCase()));
    }).catch(() => null);
  };
}

/** The GitHub-consuming follow-up stages of {@link pollOnce} (quota-paced with the others). */
async function pollGithubFollowUps(data: DataLayer, engine: EngineClient, token: string): Promise<void> {
  // Issue #1133: dispatch auto-accept follow-ups whose PR has merged (never before — the fix needs
  // the accepted code on the base branch).
  try {
    await pollAutoAcceptFollowUps(
      data,
      defaultFollowUpStarter(
        data,
        engine,
        (repo, base) => admitPlan(data, repo, base, token, { confirmDefaultBase: true, allowSharedBase: true }),
        async (prKey) => {
          const pr = parsePr(prKey);
          return pr !== null && (await fetchPrState(pr.repo, pr.number, token))?.merged === true;
        },
        (issue) => issueDependencyReadiness(issue, token),
      ),
    );
  } catch (err) {
    console.error(`[poller] auto-accept follow-ups: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1259: harvest merged PRs' follow-ups → ONE review task per PR (or auto-dispatch), then
  // dispatch/close the decided ones through the SAME dispatch loop and starter as auto-accept.
  try {
    const isMerged = async (prKey: string) => {
      const pr = parsePr(prKey);
      return pr !== null && (await fetchPrState(pr.repo, pr.number, token))?.merged === true;
    };
    await pollFollowUps(data, {
      github: defaultFollowUpGithub(token, isMerged),
      engine,
      // Fail closed on an unreadable descriptor: the harvest retries next pass instead of recording `task`.
      repoPolicy: async (repo) => {
        const protocol = await loadMergeProtocolChecked(repo, token);
        if (protocol === null) throw new Error(`merge protocol unreadable for ${repo}`);
        return protocol.followUps ?? null;
      },
      // Dispatch-time re-check: uncached, fail-closed — only a confirmed-absent descriptor is "no policy".
      dispatchRepoPolicy: async (repo) => dispatchFollowUpPolicyFrom(await loadMergeProtocolOutcome(repo, token), repo),
      planDelivery: (plan) => derivePlanDelivery(data, plan),
      dispatch: defaultFollowUpStarter(
        data,
        engine,
        (repo, base) => admitPlan(data, repo, base, token, { confirmDefaultBase: true, allowSharedBase: true }),
        isMerged,
        (issue) => issueDependencyReadiness(issue, token),
      ),
    });
  } catch (err) {
    console.error(`[poller] follow-ups: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1765: settle merged split parents (close when every follow-up completed; escalate a partial
  // merge with no follow-ups, or a remainder lost to a not-planned follow-up) — the #1243 invariant.
  try {
    const followUpGithub = defaultFollowUpGithub(token, async () => false);
    const settled = await pollSplitParents({
      listRuns: async (select) => listMergedSplitRuns(data.source().db, select),
      issueClosure: defaultIssueClosure(token, undefined, data.source().db),
      reopenedAt: defaultIssueReopenedAt(token),
      prMergedAt: defaultPrMergedAt(token),
      liveOwner: issueLiveOwner(data, token),
      openSubIssues: (repo, n) => fetchSubIssueKeys(githubRest("service.split-parent-sub-issues", token), repo, n),
      stillCurrent: (run) => isSplitRunCurrent(data.source().db, run),
      deliverySettle: (run) => deliverySettleState(data.source().db, run),
      closeIssue: defaultCloseCompleted(token, undefined, data.source().db),
      commentIssue: (repo, n, body) => followUpGithub.commentIssue(repo, n, body),
      hasComment: async (repo, n, marker) => {
        const comments = await listIssueComments(repo, n, token);
        return comments === null ? null : comments.some((c) => c.body.includes(marker));
      },
      engine,
      store: splitParentStore(featureEscalations(data)),
      slaTimeout: ESCALATION_SLA_TIMEOUT,
    });
    for (const key of settled.closed) console.warn(`[poller] ${key}: closed split parent — every follow-up completed (#1765)`);
    for (const key of settled.raised) console.warn(`[poller] ${key}: split parent left unowned — operator task raised (#1765)`);
  } catch (err) {
    console.error(`[poller] split parents: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #907: retry every owed-but-unconfirmed "PR opened" issue link (best-effort, never throws).
  await retryOutstandingIssuePrLinks(data, token);
  // Issue #1221: the orphan-PR sweep — open nwf PRs no live loop owns raise ONE escalation (throttled).
  try {
    await pollOrphanPrSweep(
      async () => {
        // Issue #1379: a loop ended by a COMMITTED operator cancel is a deliberate removal.
        const cancelled = new Set(
          (
            await data
              .open()
              .query<{ k: string | null }>(`SELECT process_key AS k FROM run_cancellations WHERE committed = 1`)
          ).map((r) => String(r.k)),
        );
        return (await prsTracking(data).all()).map((r) => ({
          pr_key: String(r.pr_key),
          derived_status: String(r.derived_status ?? ""),
          repo: String(r.repo ?? ""),
          operator_cancelled: r.process_key != null && cancelled.has(String(r.process_key)),
        }));
      },
      engine,
      featureEscalationsOrphanStore(featureEscalations(data)),
      token,
      ESCALATION_SLA_TIMEOUT,
      {
        releases: sqlPrReleaseStore(data.open()),
        readLinkedPrKeys: async () =>
          (
            await data
              .open()
              .query<{ k: string | null }>(
                `SELECT pr_link_want_pr_key AS k FROM feature_runs WHERE pr_link_want_pr_key IS NOT NULL UNION SELECT pr_linked_pr_key FROM feature_runs WHERE pr_linked_pr_key IS NOT NULL`,
              )
          ).map((r) => String(r.k)),
      },
    );
  } catch (err) {
    console.error(`[poller] orphan-PR sweep: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One full poll pass: advance the review stage, the merge stage, the wave-merge barrier, and
 * (when the engine REST endpoint is supplied) the job-activation visibility pass and the
 * technical-incident surfacing pass. Called on the self-scheduling loop in `main.ts`.
 *
 * The wave-merge barrier is now level-triggered and probes the engine's message-subscription state
 * over the same raw-REST search surface, so it runs only when `engineRest` is supplied (as in
 * production — `main.ts` always passes it). */
export async function pollOnce(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  engineRest?: EngineRest,
  opts: { github?: boolean; reviews?: boolean } = {},
) {
  // Issue #1344: the whole pass reuses the snapshots its prefetch validated (pass-scoped lifetime).
  return runInPollPass(() => withTrackedRunsScanMemo(() => pollOncePass(data, engine, token, engineRest, opts)));
}

async function pollOncePass(
  data: DataLayer,
  engine: EngineClient,
  token: string,
  engineRest: EngineRest | undefined,
  opts: { github?: boolean; reviews?: boolean },
) {
  // `github: false` skips the GitHub-consuming stages (quota-paced by the caller, issue #1183) while
  // the local/engine reconciliation stages still run on the base cadence.
  const github = opts.github !== false;
  // Issue #1421: a quota-paced tick (`github: false`) still runs the review sweep when the caller
  // grants it from the reserved review budget, so pacing never delays detecting a newly parked PR.
  // Only PRs waiting on a review are fingerprinted (pollReviews visits nothing else), without
  // evicting the other cached snapshots; with no waiter the sweep spends nothing.
  if (!github && opts.reviews === true) {
    const waiters = reviewWaiterRefs(data);
    if (waiters.length > 0) {
      await prefetchPrSnapshots(waiters, token, { retain: false });
      await withGithubStage("reviews", () => pollReviews(data, engine, token));
    }
  }
  if (github) {
    // Issue #1441: approve fork-PR workflow runs parked in `action_required` so CI actually runs.
    // Runs FIRST — before the snapshot prefetch and before `pollMerges` — so an `ACTION_REQUIRED`
    // fork check is approved before any merge decision, and this pass's snapshot already reflects
    // the post-approval (queued/pending) check state instead of routing the PR to fix-ci/escalation.
    const forkApproved = await withGithubStage("fork-ci", () =>
      pollForkCiApprovals(trackedPrRefs(data), {
        readHead: (repo, number) => fetchPrHead(repo, number, token, { timeoutMs: ADOPT_HEAD_TIMEOUT_MS }),
        listActionRequired: (repo, sha) => listActionRequiredRuns(repo, sha, token, { timeoutMs: ADOPT_HEAD_TIMEOUT_MS }),
        approve: (repo, id) => approveWorkflowRun(repo, id, token, { timeoutMs: ADOPT_HEAD_TIMEOUT_MS }),
        // Issue #1606: never let a later stage reuse the pre-approval ACTION_REQUIRED snapshot.
        invalidate: (repo, number) => prSnapshots.invalidate(repo, number),
      }),
    );
    // Issue #1344: build this pass's PR snapshot set ONCE (batched fingerprint + changed-only full
    // reads); every stage's `fetchPrState` then reads it instead of re-querying GitHub per stage.
    await prefetchPrSnapshots(trackedPrRefs(data), token);
    await withGithubStage("reviews", () => pollReviews(data, engine, token));
    await withGithubStage("merges", () => pollMerges(data, engine, token, engineRest, { forkCiApproved: forkCiApprovedKeys(forkApproved) }));
    // Issue #2089: a merged/closed PR's queued fix-ci / rebase / pr-review job must never reach a worker.
    await withGithubStage("finished-pr-jobs", () => pollQueuedJobsOfFinishedPrs(data, engine, token));
    await withGithubStage("merge-protocol-diagnostics", () =>
      refreshMergeProtocolDiagnostics(
        trackedPrRefs(data).map((r) => r.repo),
        (repo) => loadMergeProtocolChecked(repo, token),
      ),
    );
  }
  await pollWaitGate(data);
  if (github) {
    await withGithubStage("missing-pr", () => reconcileMissingPrRows(data, token, { engine }));
    // Issue #1222 class guard: a PR recorded `merged` that GitHub reports OPEN is retracted (throttled,
    // capped per pass). Runs BEFORE pollFeatureDelivery so a feature reset to `converging` re-derives
    // from the corrected PR row in the same pass. Best-effort — never starves the passes after it; each read
    // is the deadline-bounded `lookupMissingPr` (a timeout is unknown → row left unchanged).
    try {
      const healed = await healFalseMerges(data, (repo, n) => lookupMissingPr(repo, n, token));
      for (const key of healed) console.log(`[poller] ${key}: recorded merged but OPEN on GitHub -> merge retracted (#1222)`);
    } catch (err) {
      console.error(`[poller] false-merge heal: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Issue #2099: a cancelled run's PR can still land or close, with no loop left to record it. Settle its
    // queue entry so `pollRepoLocks` below can release the hold.
    try {
      const settled = await settleEndedQueueEntries(data, (repo, n) => lookupMissingPr(repo, n, token));
      for (const key of settled) console.log(`[poller] ${key}: run ended and PR landed or closed -> queue entry settled (#2099)`);
    } catch (err) {
      console.error(`[poller] ended queue entries: ${err instanceof Error ? err.message : String(err)}`);
    }
    await withGithubStage("promotion", () => pollPromotion(data, engine, token));
    // #1279 review: a body refresh that exhausted its retries is retried here, independently of
    // whether any dependency edge remains or the PR still waits on one.
    await retryStaleOverlapBodies(data, token).catch((err) => console.warn(`[overlap] stale body retry: ${err}`));
    // Issue #1931: repos with overlap ordering OFF — retire leftover automatic edges and remove the
    // `nwf-overlap` body sections once, here in the background instead of on the submit path.
    await sweepOptedOutOverlaps(data, token);
  }
  await withGithubStage("feature-delivery", () =>
    pollFeatureDelivery(data, engine, {
      github,
      // Issue #1748: confirm a late merge of a `converged` / raise-only run so its issue gets settled.
      isMerged: async (prKey) => {
        const pr = parsePr(prKey);
        if (!pr) return null;
        const state = await fetchPrState(pr.repo, pr.number, token);
        return state ? state.merged === true : null;
      },
    }),
  );
  // Issue #1319: release stale repo locks of ended runs; re-evaluate grants (legacy holders included).
  await pollRepoLocks(data, engine, engineRest);
  // Issue #2052: start held work, oldest first, as PRs merge or close.
  if (github) await withGithubStage("pr-slots", () => pollPrSlots(data, engine, githubLimitReader(token)).then(() => undefined));
  // Issue #1511: a merged run whose issue is still open is closed (classifier) or escalated on the run.
  try {
    await pollDeliveredIssueSettle({
      listMerged: () => listUnsettledMergedRuns(data),
      claim: (run, token) => claimIssueSettle(data, run, token),
      // The instance an interrupted start created carries its claim token as `settleClaim` (value-filtered, #1534).
      adopt: (token) => adoptSettleInstance(engine, token),
      start: async (v) => {
        const { processInstanceKey } = await engine.createInstance({
          processDefinitionId: ISSUE_DELIVERY_SETTLE_PROCESS_ID,
          variables: { featureKey: v.featureKey, repo: v.repo, issue: v.issue, issueNumber: v.issueNumber, prKey: v.prKey, agentSlaTimeout: v.agentSlaTimeout, runProcessKey: v.runProcessKey, settleClaim: v.settleClaim, [SETTLE_SCOPE_REPOS_VAR]: settleScopeRepos(v.repo, v.prKey) },
        });
        return String(processInstanceKey);
      },
      install: (run, token, key) => installIssueSettle(data, run, token, key),
      newToken: () => randomUUID(),
      agentSlaTimeout: AGENT_SLA_TIMEOUT,
    });
  } catch (err) {
    console.error(`[poller] issue-delivery settle: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1349: release the issue claims of ended runs (any door: cancel, supersede, abandon) and retry
  // failed releases until GitHub confirms them.
  if (github) {
    await withGithubStage("issue-claims", () =>
      pollIssueClaims(data, {
        io: githubClaimIo(token),
        liveness: withGraphStepClaimLiveness(data, repoLockDeps(data, engine, engineRest).liveness),
        issueState: (repo, n) => fetchClaimTargetState(repo, n, token),
      }),
    );
  }
  // Issue #1243: flag terminal `skipped` runs whose issue is still OPEN (unowned) — throttled, capped.
  if (github) {
    try {
      const flagged = await pollUnownedSkippedFeatures({
        listSkipped: () => featureRuns(data).find({ status: "skipped" }),
        issueState: (repo, n) => fetchIssueState(repo, n, token),
        liveOwner: issueLiveOwner(data, token),
        setLabel: async (run, label) => {
          // Guard against a redispatch during the GitHub read: only the observed incarnation, still skipped.
          const cur = await featureRuns(data).get(run.feature_key);
          if (cur?.status !== "skipped" || (cur.process_key ?? null) !== (run.process_key ?? null)) return false;
          await featureRuns(data).update(run.feature_key, unownedLabelPatch(label, new Date().toISOString()));
          return true;
        },
      });
      for (const key of flagged) console.warn(`[poller] ${key}: run ended skipped but its issue is still OPEN and unowned (#1243)`);
    } catch (err) {
      console.error(`[poller] unowned skipped features: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (github) await pollGithubFollowUps(data, engine, token);
  // Issue #2025: reconcile the Deferred page with GitHub on a slow cadence, independent of release gates.
  if (github) {
    try {
      await withGithubStage("deferred-refresh", () => pollDeferredRefresh(data.source().db, currentReleaseGateGithub()));
    } catch (err) {
      console.error(`[poller] deferred refresh: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Issue #1223: the hourly orphan scan of watched repos' open PRs (one GitHub list call per repo).
  if (github) await pollUnmanagedPrs(data, engine);
  await pollLineage(data);
  // Issue #1824 review: host-memory retention runs every pass, independent of new ingest batches.
  try {
    pruneHostMemoryOwned(data.source().db, Date.now());
  } catch (err) {
    console.error(`[poller] host-memory retention: ${err instanceof Error ? err.message : String(err)}`);
  }
  await pollUserTasks(data, engine, engineRest, github ? { githubToken: token } : {});
  // The escalation steward is an OPTIONAL, best-effort pass: a steward-specific failure (a search or
  // instance-start error) must never reject `pollOnce` and starve the unrelated epic / taskless-plan /
  // delivery-graph reconciliation passes that follow it. Catch + log it independently so the canonical
  // poller always continues (issue #889 review).
  try {
    await pollEscalationSteward(engine);
  } catch (err) {
    console.error(`[poller] escalation-steward tick: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1252 backstop: revive incidents parked by a transient GitHub failure (rate-limit window,
  // 5xx) once the quota has reset — engine-only, best-effort, bounded per job.
  try {
    for (const key of await pollGithubTransientIncidents(engine, new Date(), Math.random, () =>
      workforceOwnedProcessKeys(data),
    )) console.log(`[poller] incident ${key}: transient GitHub failure — retry restored and resolved (#1252)`);
  } catch (err) {
    console.error(`[poller] github-transient incidents: ${err instanceof Error ? err.message : String(err)}`);
  }
  // The friction sweep is likewise optional and best-effort (issue #1100).
  try {
    await pollFrictionSweep(data, engine);
  } catch (err) {
    console.error(`[poller] friction-sweep tick: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #2036: settle batch runs whose start was interrupted before their process key was recorded.
  try {
    await recoverUnlinkedBatches(data, engine);
  } catch (err) {
    console.error(`[poller] unlinked batch runs: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Issue #1182: refresh the open intermittent-test issue cache in the background (best-effort,
  // never throws; in-flight reads are shared) so a slow or rate-limited GitHub never stalls the poll.
  void refreshIntermittentTests();
  // Issue triage (issue #1157): correlate an issue author's reply to a request for missing info.
  if (github) {
    try {
      await pollTriageReplies(data, engine, currentTriageGithub());
    } catch (err) {
      console.error(`[poller] triage replies: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Batch dispatch (issue #1291): compare predicted footprints with what the merged PRs changed.
    try {
      await pollFootprintActuals(data, currentBatchGithub());
    } catch (err) {
      console.error(`[poller] footprint actuals: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await pollEpicPhase(data, engine, engineRest);
  await pollTasklessPlanTermination(data, engine);
  await pollDeliveryGraphPhase(data, engine);
  await pollDeliveryProposals(data);
  if (engineRest) {
    const base = engineRest.restAddress.replace(/\/+$/, "");
    const headers = engineHeaderSource({ "content-type": "application/json" }, engineRest.auth);
    const plan = engineStagePlan(github, engine, token);
    if (plan.waveGates) await pollWaveGatesImpl(data, engine, token, base, headers);
    await pollCapabilityGatesImpl(data, engine, base, headers);
    await pollJobActivation(data, engineRest);
    await pollIncidents(data, engineRest, plan.incidentFinisher);
  }
}

export { caseInsensitiveOwnerReaders } from "./deliveryOwnerReaders.ts";
