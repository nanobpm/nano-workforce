// pr.finalize — the PR has converged. Record the final round and either (a) hand off to the
// merge stage (start the `merge-loop` process and park the PR in `waiting_deps`) when auto-merge
// is on, or (b) close the PR out as `converged` (review-only mode).
import type { AppJobHandler } from "@nanobpm/urban";
import { abandonTokenFromUrl } from "../../app/abandon.ts";
import { EngineBackpressureError } from "../../app/engineCreate.ts";
import { type ConvergedDraftPromotion, promoteConvergedDraft } from "../../app/firstPushPromotion.ts";
import { captureFrictionFromJob } from "../../app/friction.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { withMergePolicyLock } from "../../app/mergePolicyLock.ts";
import { ensurePr, MergeHandoffFencedError, MergeRollbackUnconfirmedError, type MergeStartPrep, prepareMergeStart, startMerge } from "../../app/prSubmit.ts";
import { RepoLockSetWidenedError, withRepoLocksOf } from "../../app/repoLockStore.ts";
import { maybeStartRetro } from "../../app/retro.ts";
import { readRunCancellation, withCancelKeyLock } from "../../app/runTerminal.ts";
import { serialSection } from "../../app/serialTx.ts";
import { AUTO_MERGE } from "../../app/serviceConfig.ts";
import { withAgentResult } from "../../app/supervisorPushBridge.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";
import { loadLiveScopeRulings, loadLiveScopeRulingsInQueue } from "../scope-rulings/worker.ts";
import { scopeRulingsChanged } from "../scope-rulings-check/worker.ts";

// Input typed off the model data envelope (`PrFinalizeIn` in convergence-loop.bpmn) — ADR 0040.
// Framework-injected `io.nanobpm.agentResult` is read through the `Record`-typed `transcriptOf`.
type In = WorkerInputs["pr.finalize"];

const AGENT_RESULT_KEY = "io.nanobpm.agentResult";
/** Engine truth for a provisional cancellation (PR #1613 review): true when the owner is still ACTIVE,
 *  false when the engine reports it gone/terminated. An unreadable engine THROWS, so the finalize job
 *  fails and is retried instead of completing on an unproven cancellation. */
async function ownerStillActive(app: Parameters<AppJobHandler>[1], processKey: string): Promise<boolean> {
  const [snapshot] = await app.engine.searchProcessInstances({ processInstanceKeys: [processKey] });
  return snapshot !== undefined && snapshot.state === "ACTIVE";
}

function transcriptOf(vars: Record<string, unknown>): string | null {
  // biome-ignore lint/plugin: runtime/framework contract boundary for external data shape
  const env = vars[AGENT_RESULT_KEY] as { output?: unknown } | undefined;
  return typeof env?.output === "string" ? env.output : null;
}

/** `finalizeStatus` when the live scope rulings moved since classification: nothing was committed. */
export const RULINGS_CHANGED = "rulings_changed";

/** `finalizeStatus` when the kept draft moved off the head the converge gate approved (issue #2051): nothing was
 * committed, and the process goes back to the gate. */
export const HEAD_MOVED = "head_moved";

export type ConvergedDraftPromoter = (repo: string, prNumber: number, approvedHead: string, stillOwns: () => Promise<boolean>) => Promise<ConvergedDraftPromotion>;

/** Build the handler; `promoteDraft` is injectable so tests never touch GitHub. */
export const makeHandler = (promoteDraft: ConvergedDraftPromoter = promoteConvergedDraft): AppJobHandler<In> => async (job, app) => {
  // Issue #1101: capture the preceding agent's self-reported `friction` result notes (idempotent, best-effort).
  await captureFrictionFromJob(app.data, job);
  // `summary` is left undefined when absent so the write boundary omits it: the
  // nullable `rounds.summary` stays NULL and `pull_requests.outcome` is untouched
  // rather than being coerced to "".
  const { prKey, repo, prNumber, prUrl, round, summary, abandonUrl, convergeOnly, autoMerge, scopeRulings, scopeAdvisories, convergeGateHead } = job.variables;
  const now = new Date().toISOString();
  // Ruling fence (issue #1821 review): the classifier decided against `scopeRulings`/`scopeAdvisories`;
  // an operator can correct or revoke a ruling after the `pr.scope-rulings-check` task returned (while
  // this job is queued, during the merge preparation's network calls, or before a retry). Re-derive the
  // live set through the ONE canonical loader under the handoff locks AFTER the ownership/cancellation
  // checks (so a retried, already-handed-off or cancelled run stays STALE), and again inside the merge
  // handoff's ownership transaction; a mismatch commits nothing, withdraws this run's provisional round
  // and routes back to classification (`rulings_changed`). No unlocked early return: it would bypass
  // both the ownership checks and the provisional-round cleanup.
  const rulingsMoved = async () => scopeRulingsChanged({ scopeRulings, scopeAdvisories }, await loadLiveScopeRulings(app.data, { prKey, scopeRulings }));
  // The same check from INSIDE the handoff's ownership `serialTx` (the queue is already held there).
  const rulingsMovedInQueue = async () =>
    scopeRulingsChanged({ scopeRulings, scopeAdvisories }, await loadLiveScopeRulingsInQueue(app.data, { prKey, scopeRulings }));

  // Heal a missing FK parent (engine/app.db desync) before the child `rounds` insert.
  await ensurePr(app.data, {
    prKey,
    repo,
    number: prNumber,
    url: prUrl,
    round,
    abandonToken: abandonTokenFromUrl(abandonUrl),
    processKey: job.processInstanceKey != null ? String(job.processInstanceKey) : null,
  });

  // Idempotent per run (PR #1613 review): the cancellation probe below can throw after this write, and
  // a retried finalize job must not append a second converged round. Reuse the row THIS run (same
  // process instance) already wrote for this round; a keyless job falls back to the plain insert.
  const runKey = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
  const rounds = app.data.table("rounds", "id");
  const already =
    runKey != null && (await rounds.find({ pr_key: prKey, round_no: round, status: "converged", process_instance_key: runKey })).length > 0;
  if (!already) {
    await rounds.insert({
      pr_key: prKey,
      round_no: round,
      status: "converged",
      summary,
      transcript: transcriptOf(job.variables),
      started_at: now,
      ended_at: now,
      process_instance_key: runKey,
    });
  }

  // In auto-merge mode, start the separate merge-loop instance (keyed on prKey) that lands the
  // PR *before* advancing the row into the merge stage. Best-effort: a failure here must not fail
  // the convergence finalize. But we only flip the PR into the non-terminal `waiting_deps` status
  // once merge-loop is actually running — otherwise the PR would be parked in a merge-stage status
  // with no process behind it, and `submitPr` refuses to restart it (only `cancel` recovers). On
  // failure we leave the PR terminal as `converged` so a human/operator can (re)start merge.
  //
  // Merge intent (issue #916, hardened in #1007 review round 3): the DURABLE `merge_requested`
  // projection `submitPr` stamps (and adoption narrows) is the authoritative opt-out — an
  // adoption narrowing that lands while a review/fix agent is live may not have reached the process
  // variables yet, but the projection's compare-and-set has, so reading it here can never un-do an operator's explicit
  // review-only pin. The process variables (`autoMerge` canonical, `convergeOnly` legacy inverse)
  // remain the fallback for a legacy row written before the projection existed
  // (`merge_requested` NULL) — mirroring `mergePolicyFromRow`'s serve path.
  // The policy read and the merge handoff run under the SAME owner-keyed `withMergePolicyLock`
  // adoption's review-only narrowing uses (issue #1007 review, round 6): otherwise finalization could
  // read `merge_requested = 1`, pause inside `startMerge`'s GitHub lookup while adoption stamps `0`,
  // and then hand off (re-stamping `1`), undoing the explicit opt-out. Under the lock the two are
  // totally ordered: either adoption narrows first (we re-read `0` here and stay review-only) or the
  // handoff lands first (adoption's compare-and-set then sees the re-pointed owner / converged row).
  const readPolicyRow = async () =>
    // biome-ignore lint/plugin: runtime/framework contract boundary for the data-layer row shape
    (await app.data.table("pull_requests", "pr_key").get(prKey)) as
      | { merge_requested?: number | null; process_key?: string | null; status?: string | null; current_round?: number | null; converged_at?: string | null }
      | undefined;
  const preRow = await readPolicyRow();
  // The EXPECTED owner is this job's own process instance (issue #1366 review): a delayed finalize
  // arriving after a cancel/resubmit installed a replacement would otherwise read the replacement's
  // key from the row and pass its own staleness check. The row key is only the fallback for a
  // legacy job envelope without a `processInstanceKey`.
  const jobOwner = job.processInstanceKey != null ? String(job.processInstanceKey) : null;
  const ownerKey = jobOwner ?? (preRow?.process_key != null ? String(preRow.process_key) : null);
  const mergeInput = { repo, number: prNumber, url: prUrl, prKey, round };
  // The merge start's GitHub/world reads run BEFORE any lock (issue #1366) — only when a merge is
  // plausibly requested; the authoritative policy re-read stays inside the locks below.
  const prePolicy = preRow?.merge_requested != null ? preRow.merge_requested === 1 : autoMerge === true || (autoMerge == null && convergeOnly !== true);
  let prep: MergeStartPrep | undefined;
  let prepFailed = false;
  if (AUTO_MERGE && prePolicy) {
    try {
      prep = await prepareMergeStart(app.data, app.engine, mergeInput);
    } catch (err) {
      prepFailed = true;
      app.log.error(`finalize: could not prepare merge-loop for ${prKey}; leaving PR converged`, { err: String(err) });
    }
  }
  // A STALE finalize (issue #1366 review): the PR's owner was replaced (cancel/resubmit) while the
  // preparation above ran outside the locks. Re-checked under the locks; a stale run must neither hand
  // the replacement's lock to a merge loop nor overwrite the replacement's bookkeeping.
  const STALE = "stale";
  const NEEDS_PREP = "needs-prep";
  // A run about to end at `converged` has no merge stage to promote its kept draft (issue #2051), so it is
  // promoted BEFORE that commit, outside the locks (slow GitHub calls): a moved head can still go back to
  // the gate. At most one attempt per job.
  const NEEDS_PROMOTION = "needs-promotion";
  let promotionTried = false;
  let startFailed = false;
  const handoff = async (): Promise<string> => {
    const prRow = await readPolicyRow();
    if ((prRow?.process_key != null ? String(prRow.process_key) : null) !== ownerKey) return STALE;
    // A CANCELLED owner (issue #1366 review): cancellation keeps `process_key`, so ownership alone cannot
    // see it. Under the owner's cancel lock a refused cancel has already removed its provisional row, so
    // a row present here means the run was torn down — fail closed: no merge, no bookkeeping.
    // Only a COMMITTED row proves termination (PR #1613 review): a provisional row can outlive a crash
    // or a failed rollback delete. For one, ask the engine: a still-ACTIVE owner is live (proceed), a
    // terminated one is stale, and an unreadable state fails the job so it retries — never completes.
    if (ownerKey != null) {
      const cx = await readRunCancellation(app.data, ownerKey);
      if (cx !== undefined && (cx.committed === 1 || !(await ownerStillActive(app, ownerKey)))) return STALE;
    }
    // Idempotent COMMITTED retry (#1821 review): an earlier attempt of THIS owner already wrote the
    // terminal `converged` bookkeeping for this round but lost its completion ack. Its result stands —
    // reclassifying now would withdraw the committed round yet leave the row terminal. A later ruling
    // change is handled by the ruling-change paths that reopen a converged PR, not by this retry.
    if (prRow?.status === "converged" && prRow.converged_at != null && Number(prRow.current_round) === round) return "converged";
    // The authoritative ruling fence: under the locks, after every slow preparation, before any commit.
    if (await rulingsMoved()) return RULINGS_CHANGED;
    const status = await decide(prRow);
    if (status === NEEDS_PREP || status === RULINGS_CHANGED) return status;
    if (status === "converged" && !promotionTried) return NEEDS_PROMOTION;
    // Bookkeeping stays INSIDE the repo mutex (issue #1366 review): released first, a queued
    // cancel/resubmit could re-own the PR before this write and have its status overwritten.
    // Converged bookkeeping is recorded in both modes; `outcome`/`converged_at` capture the review
    // result. In auto-merge mode (when merge-loop started) the *status* moves into the merge stage
    // rather than resting at `converged`, so the merge poller starts watching immediately.
    const bookkeeping = { status, current_round: round, outcome: summary, converged_at: now, updated_at: now };
    // A merge handoff (`waiting_deps`) was already fenced inside `startMerge`'s ownership transaction.
    if (status === "waiting_deps") {
      await app.data.table("pull_requests", "pr_key").update(prKey, bookkeeping);
      return status;
    }
    // Every TERMINAL `converged` write (review-only, failed preparation, rejected/keyless creation)
    // re-checks the live rulings and commits in ONE section of the shared queue (#1821 review): a
    // revert landing after the fence above (e.g. while engine creation was pending) can't slip past.
    return serialSection(async () => {
      if (await rulingsMovedInQueue()) return RULINGS_CHANGED;
      await app.data.table("pull_requests", "pr_key").update(prKey, bookkeeping);
      return status;
    });
  };
  const decide = async (prRow: Awaited<ReturnType<typeof readPolicyRow>>): Promise<string> => {
    const mergeRequested =
      prRow?.merge_requested != null
        ? prRow.merge_requested === 1
        : autoMerge === true || (autoMerge == null && convergeOnly !== true);
    if (!(AUTO_MERGE && mergeRequested) || prepFailed || startFailed) return "converged";
    // Policy turned on after the unlocked pre-read (issue #1366 review): never prepare (slow GitHub
    // reads) while holding the locks — release them, prepare outside, and re-check.
    if (prep === undefined) return NEEDS_PREP;
    try {
      // The `waiting_deps` bookkeeping commits WITH the ownership handoff (PR #1613 review): a failed
      // write after it would otherwise leave the successor owning a `converging` row that a redelivery
      // (now STALE against the new owner) and every reconciler skip.
      const { mergeProcessKey } = await startMerge(app.data, app.engine, mergeInput, prep, {
        status: "waiting_deps",
        current_round: round,
        outcome: summary,
        converged_at: now,
      }, rulingsMovedInQueue);
      // `startMerge` can resolve without throwing yet with a null key (mirroring the engine's
      // nullable `processInstanceKey`). Only park the PR in the merge-stage `waiting_deps` status
      // when merge-loop is actually running — otherwise leave it terminal as `converged` so a
      // human/operator can (re)start merge rather than stranding it with no process behind it.
      if (mergeProcessKey != null) return "waiting_deps";
      app.log.error(`finalize: merge-loop start returned no process key for ${prKey}; leaving PR converged`);
    } catch (err) {
      // A widened lock set is retried by the outermost lock set (PR #1613 review), never swallowed.
      if (err instanceof RepoLockSetWidenedError) throw err;
      // An unconfirmed rollback may leave the successor running (PR #1613 review): fail the job — no
      // terminal bookkeeping, no lock release — and retry once the poller has retired it.
      if (err instanceof MergeRollbackUnconfirmedError) throw err;
      // The engine refused the create under backpressure / disk pressure (issue #1963): nothing was
      // created and the intent is cleared — retry later (no retry spent) rather than strand the PR converged.
      if (err instanceof EngineBackpressureError) throw err;
      // The ruling fence tripped inside the ownership transaction: the successor was rolled back.
      if (err instanceof MergeHandoffFencedError) return RULINGS_CHANGED;
      app.log.error(`finalize: could not start merge-loop for ${prKey}; leaving PR converged`, {
        err: String(err),
      });
    }
    startFailed = true; // The pass after the draft promotion must not start a second one.
    return "converged";
  };
  // Lock ORDER (issue #1366): the repo mutex BEFORE the owner's policy lock — the order `submitPr`'s
  // adoption takes them in — so a concurrent adoption and finalization can never deadlock.
  // The repo set is EVERY repo a lock row keyed by the PR or its owner lives in (issue #1366 review):
  // the merge handoff rebinds all of them, so each mutex is held (sorted) from before the instance
  // creation. The whole handoff also runs under the owner's per-run CANCEL lock, outermost (the cancel
  // door takes it before any repo mutex): a cancel can neither begin mid-handoff (terminating the old
  // owner but leaving the new merge loop running) nor be observed half-way (a provisional row whose
  // cancel the engine later refuses) — under the lock a cancellation row is settled.
  const affectedKeys = async () => [prKey, ownerKey];
  const repoLocked = () =>
    withRepoLocksOf(app.data, repo, affectedKeys, () => (ownerKey != null ? withMergePolicyLock(ownerKey, handoff) : handoff()), "finalize-handoff");
  const lockedHandoff = () => (ownerKey != null ? withCancelKeyLock(ownerKey, repoLocked) : repoLocked());
  const promoteKeptDraft = async (): Promise<boolean> => {
    // Unset on a process definition older than the gate output, which has no way back to the gate either.
    if (!convergeGateHead) {
      app.log.warn("finalize: no gate-approved head; if the PR is still a draft, mark it ready by hand", { prKey });
      return true;
    }
    const stillOwns = async () => {
      const row = await readPolicyRow();
      if ((row?.process_key != null ? String(row.process_key) : null) !== ownerKey || row?.status === "abandoned" || row?.status === "merged") return false;
      return ownerKey == null || (await readRunCancellation(app.data, ownerKey)) === undefined;
    };
    const promoted = await promoteDraft(repo, prNumber, convergeGateHead, stillOwns);
    if (promoted === "promoted") app.log.info("finalize: converged draft marked ready", { prKey });
    if (promoted === "failed") app.log.warn("finalize: could not mark the converged draft ready; mark it ready by hand", { prKey });
    return promoted !== "head-moved";
  };
  let status = await lockedHandoff();
  // Bounded: one unlocked preparation and one draft promotion, each followed by one re-check. After a
  // preparation attempt `prep` or `prepFailed` is set, so NEEDS_PREP can't recur.
  while (status === NEEDS_PREP || status === NEEDS_PROMOTION) {
    if (status === NEEDS_PROMOTION) {
      promotionTried = true;
      if (!(await promoteKeptDraft())) {
        status = HEAD_MOVED;
        break;
      }
    } else {
      try {
        prep = await prepareMergeStart(app.data, app.engine, mergeInput);
      } catch (err) {
        prepFailed = true;
        app.log.error(`finalize: could not prepare merge-loop for ${prKey}; leaving PR converged`, { err: String(err) });
      }
    }
    status = await lockedHandoff();
  }
  if (status === RULINGS_CHANGED || status === HEAD_MOVED) {
    app.log.warn(
      status === HEAD_MOVED
        ? `finalize: ${prKey} moved off the head the converge gate approved; re-checking instead of committing convergence`
        : `finalize: ${prKey} scope rulings changed since classification; reclassifying instead of committing convergence`,
    );
    // Withdraw this run's provisional converged round: the PR has not converged on the live rulings / head.
    if (runKey != null) {
      // Through the shared queue (#1821 review): never join, and roll back with, another handler's open tx.
      await serialSection(() =>
        app.data.open().exec(`DELETE FROM "rounds" WHERE "pr_key" = ? AND "round_no" = ? AND "status" = 'converged' AND "process_instance_key" = ?`, [prKey, round, runKey]),
      );
    }
    return { finalizeStatus: status };
  }
  if (status === STALE) {
    app.log.warn(`finalize: ${prKey} was re-owned or cancelled while finalizing; skipping the stale handoff and bookkeeping`);
    // Terminal for THIS (superseded) run; its lock release is owner-fenced (lock.release `fencePrOwner`).
    return { finalizeStatus: "converged" };
  }

  // Only the review-only terminal path ends the PR here as `converged` — in auto-merge mode the
  // terminal point is pr.mark-merged (which triggers the retro), and a PR parked in `waiting_deps`
  // is still in flight. So fire the retro trigger only when this PR actually reached its terminal
  // state in finalize. Best-effort: must never fail the finalize job.
  if (status === "converged") {
    await maybeStartRetro(app.data, app.engine, prKey, app.log);
  }

  // `finalizeStatus` routes convergence-loop.bpmn's `gw-finalized` (issue #1316): a PR handed to the
  // merge loop (`waiting_deps`) keeps its repo lock into the merge stage; any other outcome is terminal
  // here and releases it.
  return { finalizeStatus: status };
};

export default retryingGithubWorker(withAgentResult(makeHandler()));
