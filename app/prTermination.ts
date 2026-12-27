// nano-workforce — PR-loop termination, abandonment and terminal-finalization retries.
//
// Extracted from app/service.ts (issue #1473): one canonical home per poller pass/area, so
// unrelated changes no longer overlap on a single file. `app/service.ts` keeps only `pollOnce`.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { ABANDONED_STATUS } from "./abandon.ts";
import { githubAssessmentCarryReader } from "./assessmentCarry.ts";
import { classifyClosedObservation, closedPrIsGone, readCloseIntent } from "./closeIntent.ts";
import { retireAssessmentWait } from "./closerLook.ts";
import { loadStewardGrants } from "./closerLookSteward.ts";
import { isUniqueConstraintFence } from "./dbFence.ts";
import { TERMINAL_STATUSES } from "./delivery.ts";
import { CREATE_TAG_SETTLE_MS, findTaggedInstances } from "./engineCreate.ts";
import { classifyPrLiveness, fetchLatestCopilotReview, fetchPrState, fetchReviewThreads, isNotAPullRequestError, parseReviewOpenFindings, reconcileReviewOpenFindings } from "./github.ts";
import { acceptanceFor, isAssessmentOnly } from "./humanAssessment.ts";
import { listIssueComments } from "./issuePrLink.ts";
import { retireHandedOffMergeLoop } from "./mergeStage.ts";
import { isAgentAttributedThread } from "./operatorFeedback.ts";
import { planTasks } from "./plan.ts";
import { parsePr } from "./prParse.ts";
import { clearRollbackPending, creatingIntent, ensurePr, MERGE_CREATE_TAG_VARIABLE, type PullRequest, parseCreatingIntent, prs, prsTracking } from "./prSubmit.ts";
import { type RebaseReviewDecision, rebaseReviewDecision, reviewVerdictClean } from "./rebaseReviewCarry.ts";
import { releasePrRunLock, withRepoLocksOf } from "./repoLockStore.ts";
import { FINALIZED_BASE_STATUSES, RETIRE_REASON_MARK, readCurrentHead, retireTerminalReviewWait } from "./reviewStage.ts";
import { isReviewMissingOrStale, parseReviewHead } from "./reviewWait.ts";
import { serialTx } from "./serialTx.ts";
import { MERGE_PROCESS_ID, now } from "./serviceConfig.ts";


/** Does this row carry an unfinished out-of-band retirement (#1023 review)? The instance was cancelled
 * under a recorded retirement intent but the merged/abandoned row write (and its side effects —
 * retrospective, audit/task updates) never landed. */
export function hasPendingTerminalFinalization(pr: PullRequest): boolean {
  return (
    pr.process_key != null &&
    typeof pr.termination_reason === "string" &&
    pr.termination_reason.includes(RETIRE_REASON_MARK) &&
    String(pr.termination_process_key ?? "") === String(pr.process_key) &&
    !FINALIZED_BASE_STATUSES.includes(String(pr.status))
  );
}

/** Finish an out-of-band retirement whose cancellation landed but whose row finalization failed.
 * Re-runs the ONE canonical {@link retireTerminalReviewWait} (its cancel is confirmed terminal and
 * skipped through, then the merged/abandoned bookkeeping + side effects run). Exported for tests. */
export async function retryPendingTerminalFinalization(
  data: DataLayer,
  engine: EngineClient,
  pr: PullRequest,
  token: string,
): Promise<boolean | null> {
  if (!hasPendingTerminalFinalization(pr)) return false;
  return retireTerminalReviewWait(data, engine, pr, token, "incident");
}

/** Canonically retire a **closed-unmerged** PR's read model. Writes the terminal `merges` audit row
 * and flips BOTH the `pull_requests` row and every `plan_tasks` row keyed to the PR to `abandoned`.
 *
 * This is the ONE canonical abandon implementation, reached from BOTH entry points that observe a
 * wave/merge member closed on GitHub without merging (#352):
 *   • the merge stage — `workers/merge` `attempt-merge` closed short-circuit (#342), and
 *   • the wave-merge gate — `pollWaveGatesImpl`'s self-heal for a PR closed out-of-band while its
 *     task was still `opened` (never reached the merge stage, so `pollMerges` never saw it).
 *
 * Flipping the **task** row (not only the PR row) is essential: `waveMergeTargets` keys on
 * `plan_tasks.status`, so a still-`opened` task keeps a dead PR in the blocking set and wedges the
 * wave barrier forever; an `abandoned` task drops out (the wave completes on its surviving merged
 * members) and stops `isPlanComplete`/the Epics table counting a phantom open task. Idempotent for a
 * poller retry (or the two observers — merge worker + wave gate — racing the same closed PR):
 * re-running just re-stamps the same terminal status, and the terminal `merges` audit row is written
 * only once: the fast-path guard skips the insert when an `abandoned`/`pr-closed` row already exists,
 * and — because that check-then-insert is racy under the two observers (merge worker + wave gate)
 * racing the same closed PR — a DB-level partial UNIQUE fence (`ux_merges_abandon_pr_closed`,
 * migration 053) rejects a concurrent duplicate, which we swallow as the same idempotent outcome. So
 * retries (sequential OR concurrent) can't spam the audit with duplicate rows and skew reporting.
 *
 * Self-heals the FK parent first: the `merges` audit row is an FK child of `pull_requests.pr_key`, so
 * before writing it we ensure the parent row exists via the idempotent {@link ensurePr}. The merge
 * worker already pre-heals, but the wave-gate self-heal path does not — and in an engine/app.db
 * desync (the exact class `ensurePr` heals) it can observe a closed member whose `pull_requests` row
 * is missing. Healing inside the ONE canonical writer covers BOTH callers symmetrically, so the
 * FK-child insert can never hit `FOREIGN KEY constraint failed` and wedge the poller pass. */
export async function abandonClosedPr(data: DataLayer, prKey: string, detail: string, opts: { expectedOwner?: string | null } = {}): Promise<boolean> {
  const parsed = parsePr(prKey);
  // Self-heal the FK parent, but ONLY when `prKey` is well-formed. A malformed key can't be healed
  // (there's no repo/number to `ensurePr`), and silently skipping the heal would let the downstream
  // `merges.insert` fail with an opaque `FOREIGN KEY constraint failed` — the exact incident this
  // helper exists to prevent. Fail closed with a clear, actionable error instead.
  if (!parsed) {
    throw new Error(`abandonClosedPr: malformed prKey ${JSON.stringify(prKey)} — cannot self-heal the pull_requests FK parent`);
  }
  // OWNER-bound (PR #1791 review): a caller whose closed observation was taken for a specific run abandons
  // only while that run still owns the row — a resubmission that replaced it is a different, live run.
  // The owner check and EVERY terminal write (audit, tasks, PR row) commit in ONE serialised transaction:
  // a resubmission re-points `process_key` inside its own `serialTx`, so it lands wholly before (→ we
  // write nothing, the tasks stay live) or wholly after this abandon — never between its writes.
  const settled = opts.expectedOwner === undefined
    ? await writeAbandon(data, prKey, parsed, detail, undefined)
    : await serialTx(data.open(), () => writeAbandon(data, prKey, parsed, detail, opts.expectedOwner));
  if (!settled) return false;
  // An abandoned PR run never reaches its loop's lock-release: free its repo lock here (issue #1316).
  // No engine handle on this writer — a waiter picks the grant up on its lock re-check timer.
  // Best-effort AFTER the abandon has settled: a failed release must not un-settle it — the repo-lock
  // reconciler releases a lock whose run has ended.
  await releasePrRunLockBestEffort(data, null, prKey, "abandonClosedPr", { onlyIfPrSettled: true });
  return true;
}

/** The terminal abandon writes; `false` (nothing written) when `expectedOwner` no longer owns the row. */
async function writeAbandon(
  data: DataLayer,
  prKey: string,
  parsed: NonNullable<ReturnType<typeof parsePr>>,
  detail: string,
  expectedOwner: string | null | undefined,
): Promise<boolean> {
  // `null` is an explicit "observed with NO owner" expectation (PR #1791 review): an owner enrolled since
  // then is a different, live run, so the comparison is null-safe rather than skipped.
  if (expectedOwner !== undefined) {
    const row = await prs(data).get(prKey);
    const current = row?.process_key == null ? null : String(row.process_key);
    if (current !== expectedOwner) return false;
  }
  const ts = now();
  await ensurePr(data, { prKey, repo: parsed.repo, number: parsed.number });
  const merges = data.table("merges", "id");
  const alreadyAudited =
    (await merges.findOne({ pr_key: prKey, outcome: "abandoned", method: "pr-closed" })) !== null;
  if (!alreadyAudited) {
    try {
      await merges.insert({ pr_key: prKey, outcome: "abandoned", method: "pr-closed", detail, at: ts });
    } catch (err) {
      // The `find`-then-`insert` guard above is racy: the merge worker and the wave-gate self-heal
      // path can both observe "no row" and both insert. The partial UNIQUE fence
      // (`ux_merges_abandon_pr_closed`, migration 053) rejects the loser — tolerate that collision as
      // the SAME idempotent outcome the guard intends, and only that. Any other error rethrows.
      if (!isUniqueConstraintFence(err)) throw err;
    }
  }
  // Task rows FIRST, the PR row LAST: the PR row's `abandoned` status is the completion marker
  // {@link hasPendingTerminalFinalization} keys on, so it must only land once every dependent
  // write has succeeded — a failed task update then leaves the row non-final and a later pass retries.
  const tasks = planTasks(data);
  for (const t of await tasks.find({ pr_key: prKey })) {
    await tasks.update(t.id, { status: ABANDONED_STATUS, updated_at: ts });
  }
  await prs(data).update(prKey, { status: ABANDONED_STATUS, updated_at: ts });
  return true;
}

/** The ONE out-of-band terminal lock release for a PR run (issue #1316): every terminal path that
 *  does not run a BPMN `lock-release` (abandon, out-of-band merge, a retired/cancelled loop) frees the
 *  run's repo lock — plus any parent hold retained for it — through here. Best-effort AFTER the terminal
 *  row write has settled: a failed release must not un-settle it. */
export async function releasePrRunLockBestEffort(
  data: DataLayer,
  engine: EngineClient | null,
  prKey: string,
  site: string,
  opts: { onlyIfPrSettled?: boolean } = {},
): Promise<void> {
  try {
    await releasePrRunLock(data, engine, prKey, opts);
  } catch (err) {
    console.warn(`[${site}] ${prKey} repo-lock release failed:`, err);
  }
}

/** Classify a wave-merge target PR against GitHub ground truth for the wave gate (#352):
 *   • `cleared` — merged (tracked `merged` row, an out-of-band `merged` live state, or an
 *     already-`abandoned` tracked row / non-PR ref that can never block) → non-blocking.
 *   • `closed`  — live GitHub state is closed WITHOUT merging → non-blocking, and the caller must
 *     reconcile it terminal via {@link abandonClosedPr} so it leaves the target set.
 *   • `pending` — still open, or read successfully but in an ambiguous (`unknown`) live state → still
 *     blocks the wave. A *thrown* transport error (network/5xx) is NOT swallowed here: it rethrows so
 *     the poller pass logs and retries — behaviourally identical for the barrier (it stays armed and
 *     re-checks next pass), and canonical with {@link isDepMerged}, which rethrows transient failures
 *     the same way. Only a `not-a-pull-request` error is caught (→ `cleared`).
 *
 * Mirrors {@link isDepMerged} (tracked-row fast path, then a live read, `not-a-pull-request` treated
 * as cleared, transient errors rethrown) but adds the closed-unmerged branch the wave barrier lacked
 * — the direct analogue of the merge stage's `classifyPrLiveness === "closed"` abandon. Conservative:
 * an unreadable PR never resolves to a terminal `cleared`/`closed`, so a false negative only costs a
 * retry while a false positive that would drop a live member is impossible. */
export async function classifyWaveTarget(
  data: DataLayer,
  prKey: string,
  token: string,
  sample: { owner?: string | null } = {},
): Promise<"cleared" | "closed" | "pending"> {
  const tracked = await prsTracking(data).get(prKey);
  if (tracked && (tracked.status === "merged" || tracked.derived_status === "merged")) return "cleared"; // worker-owned terminal, passes through the derive edge unchanged
  if (tracked && tracked.derived_status === ABANDONED_STATUS) return "cleared"; // ADR-0065 derive-only terminal → non-blocking, no re-reconcile needed
  const parsed = parsePr(prKey);
  if (!parsed) return "cleared"; // unparseable ref can't be checked → never wedge the barrier
  let st: Awaited<ReturnType<typeof fetchPrState>>;
  try {
    st = await fetchPrState(parsed.repo, parsed.number, token);
  } catch (err) {
    if (isNotAPullRequestError(err)) return "cleared"; // an issue/missing number can never merge
    throw err;
  }
  const liveness = classifyPrLiveness(st);
  if (liveness === "merged") return "cleared";
  // Issues #1257, #1782: a closed PR whose LIVE owner has an nwf close intent (requested or confirmed) is
  // nwf's own close+reopen nudge awaiting reopen — keep it blocking; the merge path reopens it or escalates.
  if (liveness === "closed") {
    const ownerLive = tracked != null && !TERMINAL_STATUSES.includes(tracked.derived_status);
    if (ownerLive && classifyClosedObservation(await readCloseIntent(data, prKey)) !== "none") return "pending";
    // PR #1791 review: re-confirm CLOSED after the intent read — a recovery reopen may have landed and
    // settled the intent in between; releasing the wave then would drop a live member. Errors propagate.
    // A terminal owner's leftover intent is moot (nothing reopens it), so only the re-read decides there.
    // The owner this observation was taken for: the caller must abandon only that run (PR #1791 review).
    // A missing/NULL owner is recorded as an explicit `null` expectation, so an enrollment that attaches an
    // owner meanwhile fences both the terminal claim and the abandon (PR #1791 review).
    const observedOwner = tracked?.process_key == null ? null : String(tracked.process_key);
    sample.owner = observedOwner;
    const reconfirm = async () => classifyPrLiveness(await fetchPrState(parsed.repo, parsed.number, token, { fresh: true })) === "closed";
    return (ownerLive ? await closedPrIsGone(data, prKey, reconfirm, observedOwner) : await reconfirm()) ? "closed" : "pending";
  }
  return "pending"; // read OK but open or ambiguous (`unknown`) live state → stay conservative and keep blocking
}

/** Poll pass (PR #944 review): re-attempt every persisted pending predecessor retirement. Never touches
 * the row's stage or owner — only the predecessor instance and the pending marker. Exported for tests. */
export async function retryPendingRetirements(data: DataLayer, engine: Pick<EngineClient, "cancelInstance">) {
  for (const pr of await prs(data).all()) {
    const key = pr.retire_pending_key;
    if (key == null || key === "") continue;
    // A pending key that is still the row's OWNER means the handoff never published a successor (e.g. a
    // restart mid-handoff): the merge loop is live and owning — never retire it into nothing.
    if (pr.process_key != null && String(pr.process_key) === String(key)) continue;
    // A KEYLESS owner row is the same unpublished-handoff shape (PR #944 round-5 review): `submitPr`
    // can publish a null `process_key`, and if the app stops before the rollback lands (or the rollback
    // write fails) the pending key survives with NO successor. Retiring here would cancel the still-live
    // merge loop with successor "none" — the ownerless termination this PR exists to prevent. Leave the
    // pending marker in place: the dead-owner guard in `pollMerges` re-drives the handoff from the
    // NULL-key row, and the next pass after a successor is published retires the predecessor against it.
    if (pr.process_key == null) {
      console.log(`[poller] retire-retry ${pr.pr_key}: no successor published (process_key null); deferring retirement of ${key}`);
      continue;
    }
    await retireHandedOffMergeLoop(data, engine, pr.pr_key, String(key), String(pr.process_key), "retire-retry", 1);
  }
}

/** Poll pass (PR #1613 review): cancel every merge-loop instance `commitMergeStart` created but could not
 * confirm as published or rolled back (`rollback_pending_key`). Unlike a handed-off predecessor such an
 * instance NEVER owned the row, so it is retired whatever the owner is — including a legacy KEYLESS row,
 * which `retryPendingRetirements` must skip. A creation intent (`creating:<tag>:<ms>`, issue #1963) names
 * no key: the pass searches the engine for the create's tag, cancels a found instance that never became
 * the owner (the caller's retry starts a fresh one, so exactly one merge loop runs) and clears the intent
 * once the instance is found published or stays absent past `CREATE_TAG_SETTLE_MS` — no operator needed.
 * Exported for tests. */
export async function retryPendingRollbacks(data: DataLayer, engine: Pick<EngineClient, "cancelInstance" | "searchVariables" | "searchProcessInstances" | "searchProcessInstancesPage" | "searchIncidents" | "updateJobRetries" | "resolveIncident">, nowMs: () => number = Date.now) {
  const pending = await data
    .open()
    .query<{ pr_key: string; process_key: unknown; rollback_pending_key: unknown }>(
      `SELECT "pr_key","process_key","rollback_pending_key" FROM "pull_requests" WHERE "rollback_pending_key" IS NOT NULL AND "rollback_pending_key" <> ''`,
      [],
    );
  for (const snap of pending) {
    const key = String(snap.rollback_pending_key);
    const creating = parseCreatingIntent(key);
    if (creating !== null) {
      try {
        await resolveCreatingIntent(data, engine, snap.pr_key, key, creating, nowMs);
      } catch (err) {
        console.error(`[poller] rollback-retry ${snap.pr_key}: resolving creation intent ${key} failed (retrying next pass): ${err}`);
      }
      continue;
    }
    // The snapshot may catch an in-progress `commitMergeStart` handoff (PR #1613 review): take the same
    // repo lock set the handoff holds, then RE-READ the marker and owner under it, and keep the locks
    // across the cancel + clear — a successor published meanwhile is never cancelled.
    const row0 = await prs(data).get(snap.pr_key);
    if (!row0) continue;
    const affectedKeys = async () => {
      const r = await prs(data).get(snap.pr_key);
      return [snap.pr_key, r?.process_key != null ? String(r.process_key) : null, key];
    };
    try {
      await withRepoLocksOf(
        data,
        row0.repo,
        affectedKeys,
        async () => {
          const row = await prs(data).get(snap.pr_key);
          if (row?.rollback_pending_key == null || String(row.rollback_pending_key) !== key) return; // resolved meanwhile
          // A key that became the owner was published, so there is nothing to roll back.
          if (row.process_key != null && String(row.process_key) === key) {
            await clearRollbackPending(data, snap.pr_key, key);
            return;
          }
          await cancelConfirmed(data, engine, snap.pr_key, key, "merge-loop rollback after a failed handoff (rollback-retry)");
          await clearRollbackPending(data, snap.pr_key, key);
        },
        "rollback-retry",
      );
    } catch (err) {
      console.error(`[poller] rollback-retry ${snap.pr_key}: cancel ${key} failed: ${err}`);
    }
  }
}

/** The merge-loop instances an untracked create may have started: by its unique tag among the merge
 *  loops started around the intent, or — for a legacy untagged intent — every ACTIVE merge loop seeded
 *  with this PR's `prKey`. `undefined` = cannot tell. */
async function findCreatedMergeLoops(
  engine: Pick<EngineClient, "searchVariables" | "searchProcessInstancesPage">,
  prKey: string,
  parsed: { tag: string | null; at: number | null },
): Promise<string[] | undefined> {
  if (parsed.tag !== null && parsed.tag !== LEGACY_CREATE_TAG && parsed.at !== null)
    return findTaggedInstances(engine, { processDefinitionId: MERGE_PROCESS_ID, startedAfterMs: parsed.at }, MERGE_CREATE_TAG_VARIABLE, parsed.tag);
  return findTaggedInstances(engine, { processDefinitionId: MERGE_PROCESS_ID, startedAfterMs: null }, "prKey", prKey);
}

/** Stands in for the tag of a legacy bare `creating` intent once the pass has timestamped it. */
const LEGACY_CREATE_TAG = "legacy";

/** Resolve one creation intent (issue #1963) under the PR's repo locks (the same set the handoff holds). */
async function resolveCreatingIntent(
  data: DataLayer,
  engine: Pick<EngineClient, "cancelInstance" | "searchVariables" | "searchProcessInstances" | "searchProcessInstancesPage" | "searchIncidents" | "updateJobRetries" | "resolveIncident">,
  prKey: string,
  intent: string,
  parsed: { tag: string | null; at: number | null },
  nowMs: () => number,
) {
  const row0 = await prs(data).get(prKey);
  if (!row0) return;
  await withRepoLocksOf(
    data,
    row0.repo,
    async () => {
      const r = await prs(data).get(prKey);
      return [prKey, r?.process_key != null ? String(r.process_key) : null];
    },
    async () => {
      const row = await prs(data).get(prKey);
      if (row?.rollback_pending_key == null || String(row.rollback_pending_key) !== intent) return; // resolved meanwhile
      const owner = row.process_key != null ? String(row.process_key) : null;
      const found = await findCreatedMergeLoops(engine, prKey, parsed);
      if (found === undefined) {
        console.warn(`[poller] rollback-retry ${prKey}: cannot tell whether creation ${intent} exists (search page full); retrying next pass`);
        return;
      }
      const strays = found.filter((k) => k !== owner);
      for (const k of strays) {
        await cancelConfirmed(data, engine, prKey, k, "untracked merge-loop create rolled back (rollback-retry)");
      }
      if (found.length > 0) {
        console.log(`[poller] rollback-retry ${prKey}: creation ${intent} resolved (found ${found.join(",")}; cancelled ${strays.join(",") || "none"})`);
        // Revive BEFORE clearing (the repo locks hold the revived finalize off the row until we release):
        // a failed revival throws and keeps the intent, so the next pass retries it.
        await reviveFinalizeIncident(engine, prKey, owner);
        await clearRollbackPending(data, prKey, intent);
        return;
      }
      if (parsed.at === null) {
        // A legacy bare `creating`: start its settle clock now rather than trusting one early search.
        const stamped = creatingIntent(LEGACY_CREATE_TAG, nowMs());
        await data
          .open()
          .exec(`UPDATE "pull_requests" SET "rollback_pending_key" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "rollback_pending_key" = ?`, [stamped, now(), prKey, intent]);
        return;
      }
      if (nowMs() - parsed.at < CREATE_TAG_SETTLE_MS) return; // the read model may still lag the commit
      console.log(`[poller] rollback-retry ${prKey}: creation ${intent} absent after the settle window; clearing the intent`);
      await reviveFinalizeIncident(engine, prKey, owner);
      await clearRollbackPending(data, prKey, intent);
    },
    "rollback-retry",
  );
}

/** The convergence-loop element whose `pr.finalize` job records a merge-start creation intent. */
export const FINALIZE_ELEMENT_ID = "persist-converged";

/** After a creation intent is resolved (issue #1963), a `pr.finalize` job that exhausted its retries on
 *  the stuck intent is parked on a `JOB_NO_RETRIES` incident nothing else revives (the GitHub revival
 *  pass only accepts GitHub failures). Restore one retry and resolve that incident — only in the row's
 *  CURRENT owner instance (the caller holds the repo locks and has re-read the owner), so a finalize of
 *  a superseded run is never resumed. Throws on an engine failure: the caller keeps the creation intent
 *  (the durable pending-revival marker) so the next poll pass retries the revival. */
async function reviveFinalizeIncident(
  engine: Pick<EngineClient, "searchIncidents" | "updateJobRetries" | "resolveIncident">,
  prKey: string,
  owner: string | null,
): Promise<void> {
  if (owner === null) return;
  const incidents = await engine.searchIncidents({ state: "ACTIVE", processInstanceKey: owner });
  for (const inc of incidents) {
    if (String(inc.processInstanceKey) !== owner || inc.elementId !== FINALIZE_ELEMENT_ID || !inc.jobKey) continue;
    if (inc.errorType !== undefined && inc.errorType !== "JOB_NO_RETRIES") continue;
    await engine.updateJobRetries({ jobKey: inc.jobKey, retries: 1 });
    await engine.resolveIncident({ incidentKey: inc.incidentKey });
    console.log(`[poller] rollback-retry ${prKey}: revived finalize incident ${inc.incidentKey} in ${owner}`);
  }
}

/** A strict rollback cancel whose lost response is not mistaken for failure: when the cancel rejects,
 *  a POSITIVELY terminal readback (`TERMINATED`/`COMPLETED`) of that instance counts as cleaned up;
 *  an absent or non-terminal readback rethrows the cancel error so the caller keeps its marker. */
async function cancelConfirmed(
  data: DataLayer,
  engine: Pick<EngineClient, "cancelInstance" | "searchProcessInstances">,
  prKey: string,
  processKey: string,
  reason: string,
): Promise<void> {
  try {
    await terminatePrLoop(data, engine, prKey, processKey, reason, true);
  } catch (err) {
    const snaps = await engine.searchProcessInstances({ processInstanceKeys: [processKey] }).catch(() => []);
    const snap = snaps.find((s) => String(s.processInstanceKey) === processKey);
    if (snap?.state === "TERMINATED" || snap?.state === "COMPLETED") {
      console.log(`[poller] rollback-retry ${prKey}: cancel ${processKey} rejected but the instance is ${snap.state}; treating as cleaned up`);
      return;
    }
    throw err;
  }
}

/** Record WHY a PR loop instance was terminated (issue #943), bound to THAT instance. The ONE writer of
 * termination provenance, shared by {@link terminatePrLoop} (app-initiated) and every operator cancel
 * door (`/actions/cancel`, `/actions/cancel-pr`). The reason is stamped only when `processKey` is the
 * row's CURRENT owner: once a successor owns the row (the convergence hand-off publishes it before
 * retiring the predecessor), the predecessor's reason has nothing to explain on that row and must not
 * mask a later orphaning of the successor (PR #944 review). Exported for the cancel doors + tests. */
export async function recordTerminationProvenance(
  data: DataLayer,
  prKey: string,
  processKey: string,
  reason: string,
): Promise<boolean> {
  const row = await prs(data).get(prKey);
  if (!row || row.process_key == null || String(row.process_key) !== String(processKey)) return false;
  // The terminated run's assessment wait ends with it (issue #1176): retire its 'awaiting' row so a
  // resubmitted run never inherits it.
  retireAssessmentWait(data, prKey, null);
  await prs(data).update(prKey, {
    termination_reason: reason,
    termination_process_key: String(processKey),
    updated_at: now(),
  });
  return true;
}

/** Record operator-cancel provenance on every PR row a cancelled instance owns (issue #943). */
export async function recordOperatorCancelProvenance(data: DataLayer, processKey: string, door: string): Promise<void> {
  for (const row of await prs(data).find({ process_key: processKey })) {
    await recordTerminationProvenance(data, row.pr_key, processKey, `operator cancel (${door})`);
  }
}

/** Close the open escalations a cancelled run leaves behind (issue #988). A cancelled run can never
 * consume an answer, yet its `open` `escalations` audit rows (and the projected `user_tasks` inbox
 * rows) kept showing in `escalations list` until an operator `ack pr`'d them. Retire every `open`
 * escalation of each PR the cancelled instance owns to `stale` (the existing "no answer recorded"
 * vocabulary, same as the poller's heal) and drop the inbox rows that instance projected. Idempotent:
 * a re-run finds nothing `open`. Returns how many escalation rows were retired. */
export async function closeCancelledRunEscalations(data: DataLayer, processKey: string): Promise<number> {
  const db = data.open();
  const r = await db.exec(
    `UPDATE "escalations" SET "status" = 'stale' WHERE "status" = 'open' AND "pr_key" IN (SELECT "pr_key" FROM "pull_requests" WHERE "process_key" = ?)`,
    [processKey],
  );
  await db.exec(`DELETE FROM "user_tasks" WHERE "process_key" = ?`, [processKey]);
  return r.changed;
}

/** THE canonical door for an app-initiated cancel of a PR's convergence/merge loop (issue #943).
 * Every in-app termination must say WHY and what took over: the reason (which names the successor
 * instance or the terminal GitHub outcome) is stamped on the row's `termination_reason` BEFORE the
 * engine cancel, so even a crash between the two leaves provenance. `strict` rethrows a failed cancel
 * (callers that must confirm the instance is gone); otherwise a failed cancel is logged. The
 * `cancel-sites` guard test (app/loopTermination.test.ts) fails if any new `cancelInstance` call site
 * targeting a PR loop bypasses this door. Exported for tests. */
export async function terminatePrLoop(
  data: DataLayer,
  engine: Pick<EngineClient, "cancelInstance">,
  prKey: string,
  processKey: string,
  reason: string,
  strict: boolean,
): Promise<void> {
  try {
    await recordTerminationProvenance(data, prKey, processKey, reason);
  } catch (err) {
    // Provenance is diagnostic: a failed write must never keep a loop alive that must be retired.
    console.error(`[loop] ${prKey}: record termination reason for ${processKey} failed: ${err}`);
  }
  try {
    await engine.cancelInstance({ processInstanceKey: processKey });
  } catch (err) {
    if (strict) throw err;
    console.error(`[loop] ${prKey}: cancel ${processKey} (${reason}) failed: ${err}`);
  }
}

/** Issue #1043: the head-review state of a PR — `stale` (readable head with no head-current Copilot
 * review), `current` (a VERIFIED head-current review), or `unknown` (unreadable review/head → fail
 * safe). Uses the merge backstop's own predicate ({@link isReviewMissingOrStale}) over the same
 * readers, so the poller and the backstop never disagree. */
export async function headReviewState(
  repo: string,
  number: number,
  token: string,
): Promise<
  | { kind: "stale"; head: string; scoped?: Extract<RebaseReviewDecision, { kind: "scoped" }> }
  | { kind: "current"; head: string; body: string | null }
  | { kind: "carried"; head: string }
  | { kind: "unknown" }
> {
  const [review, head] = await Promise.all([
    fetchLatestCopilotReview(repo, number, token).catch(() => null),
    readCurrentHead(repo, number, token).catch(() => null),
  ]);
  if (review === null || !head) return { kind: "unknown" };
  if (!isReviewMissingOrStale(review.commitId, head)) return { kind: "current", head, body: review.body ?? null };
  // Issue #1497 / PR #1502 review: a head moved only by a clean rebase keeps its converged verdict, so
  // asking for a fresh review here would start the very round the carry avoids. The SAME canonical
  // decision `pr.merge` applies (CI-green is still re-verified there at land time); any doubt asks.
  const decision = await rebaseReviewDecision({
    reviewedHead: review.commitId,
    head,
    reviewClean: await reviewVerdictClean(review.body, () => fetchReviewThreads(repo, number, token)),
    reader: githubAssessmentCarryReader(repo, number, token),
  }).catch((): RebaseReviewDecision => ({ kind: "none" }));
  if (decision.kind === "carried") return { kind: "carried", head };
  return decision.kind === "scoped" ? { kind: "stale", head, scoped: decision } : { kind: "stale", head };
}

/** Issue #2051: has review CONVERGED on the PR's current head? Stricter than {@link headReviewState}: a
 * head-current review must also have no open finding, judged by the same rules as the converge gate and the
 * merge backstop (findings reconciled with live threads; a "Needs a closer look" verdict cleared by an
 * acceptance for this head). `findings` belongs back in convergence; `unknown` (a failed read) must wait. The
 * verdict is about `expectedHead`, the head the caller acts on: if the PR has moved off it, it is `unknown`. */
export async function headReviewConvergence(
  data: DataLayer,
  prKey: string,
  repo: string,
  number: number,
  token: string,
  expectedHead: string | null,
): Promise<"converged" | "findings" | "stale" | "unknown"> {
  try {
    const state = await headReviewState(repo, number, token);
    if (state.kind === "unknown" || state.head !== expectedHead) return "unknown";
    if (state.kind === "carried") return "converged";
    if (state.kind !== "current") return state.kind;
    if (parseReviewOpenFindings(state.body).length === 0) return "converged";
    const threads = await fetchReviewThreads(repo, number, token);
    if (threads === null) return "unknown";
    const reviewerThreads = threads.filter((t) => !isAgentAttributedThread(t));
    const findings = reconcileReviewOpenFindings(state.body, reviewerThreads);
    if (findings.length === 0) return "converged";
    if (!isAssessmentOnly(findings, reviewerThreads)) return "findings";
    // A human answer in the merge loop is recorded as an audit row; every other acceptance is a comment.
    // A steward's row is not proof on its own: its grant is live and re-read below.
    const rows = await data.table<{ pr_key: string; outcome: string | null; method: string | null; detail: string | null }>("merges", "id").find({ pr_key: prKey });
    if (rows.some((r) => r.outcome === "assessment-accepted" && r.method !== "steward-assessment" && parseReviewHead(r.detail) === state.head)) return "converged";
    const comments = await listIssueComments(repo, number, token);
    if (comments === null) return "unknown";
    const accepted = await acceptanceFor(comments, state.head, githubAssessmentCarryReader(repo, number, token), await loadStewardGrants(data, prKey));
    return accepted.kind === "exact" || accepted.kind === "carried" ? "converged" : "findings";
  } catch {
    return "unknown";
  }
}
