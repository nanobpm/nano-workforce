// nano-workforce — the repo-lock reconciler (issue #1319, follow-up of #1290).
//
// One idempotent poller pass over the ONE lock store (`app/repoLockStore.ts`, `repo_locks`):
//   1. RELEASE stale rows: a LIVE (held/queued) row whose run has reached a terminal state in the read
//      model (merged, abandoned, cancelled, failed …) is tombstoned `released` — restart safety, the way
//      `nwf cancel` reconciles a terminated instance. A run the read model does not know is left alone
//      (unknown is never treated as ended). Admitted rows and released tombstones are never touched.
//   2. RE-GRANT through the store's ONE grant path (`regrantRepoLocks`: `planGrants` over the live rows,
//      counting in-flight runs without a lock row as implicit shared holders via `implicitHolders`), so
//      an exclusive request is granted on the pass after the last legacy run ends, not only on a
//      `lock-release`. A waiter whose `lock-granted` publish is lost re-acquires on its re-check timer.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import type { EngineRest } from "./engineAuth.ts";

export {
  isLockFenced,
  isRepoLockFenced,
  rebindRepoLocks,
  rebindRepoLocksIn,
  releaseRepoLocksOf,
  tryRepoLock,
  withLockFence,
  withRepoLock,
} from "./repoLockStore.ts";

import { FEATURE_ACTIVE_STATUSES, PR_ACTIVE_STATUSES } from "./deliveryPasses.ts";
import { featureRunsTracking, type TrackedFeatureRun } from "./feature.ts";
import { isFeatureDismissableTerminal } from "./featureReadModel.ts";
import { activeStatusesFor, resolveTrackedInstance } from "./instanceTracking.ts";
import { hasOutstandingQueueEntry } from "./mergeAudit.ts";
import { plansTracking } from "./plan.ts";
import { prsTracking, type TrackedPullRequest } from "./prSubmit.ts";
import { OWNER_TERMINATED_COLUMN } from "./prTrackingReadModel.ts";
import { ORPHANED_STATUS } from "./reconcile.ts";
import {
  isLockFenced,
  isRepoLockFenced,
  LOCK_GRANTED_MESSAGE,
  liveRepoLockRows,
  lockFenceSeq,
  normaliseRepo,
  type ObservedLockRow,
  planKeyOfLockRunKey,
  regrantRepoLocks,
  releaseObservedRepoLock,
  repoFencedSince,
  tryRepoLock,
} from "./repoLockStore.ts";

export { LOCK_GRANTED_MESSAGE };
export type LockRow = ObservedLockRow;

/** A run's liveness in the read model: `unknown` (no tracked record) is never released. */
export type RunLiveness = "live" | "ended" | "unknown";

export interface ReconcileDeps {
  /** The LIVE (held/queued) rows only: admitted rows and released tombstones are never waiters. */
  locks(): Promise<LockRow[]>;
  liveness(runKey: string): Promise<RunLiveness>;
  /** Tombstone the OBSERVED row only: a no-op if it changed since it was read (e.g. a reopen rebound a
   *  fresh hold onto the same key), so a stale terminal observation never frees a live lock. */
  release(row: LockRow): Promise<boolean>;
  /** The store's ONE grant path for `repo` (caller holds the per-repo lock). Returns the run keys granted. */
  regrant(repo: string): Promise<string[]>;
  /** Is `runKey` mid-reopen? Fenced rows are neither released nor planned against this pass. */
  fenced?: (runKey: string) => boolean;
  /** Is a reopen in flight in `repo`? No grants there this pass. */
  fencedRepo?: (repo: string) => boolean;
  /** The fence-entry sequence and "fenced since" probe (a fence that opened and closed mid-pass). */
  fenceSeq?: () => number;
  repoFencedSince?: (repo: string, since: number) => boolean;
  /** Run one repo's decision under its per-repo lock, or skip it (`undefined`) when busy
   *  (default: the non-blocking {@link tryRepoLock}). */
  admission?: <T>(repo: string, fn: () => Promise<T>, label?: string) => Promise<T | undefined>;
}

export interface ReconcileResult {
  released: { repo: string; runKey: string }[];
  granted: { repo: string; runKey: string }[];
}

export async function reconcileRepoLocks(deps: ReconcileDeps): Promise<ReconcileResult> {
  const result: ReconcileResult = { released: [], granted: [] };
  const isFenced = deps.fenced ?? isLockFenced;
  const isRepoFenced = deps.fencedRepo ?? isRepoLockFenced;
  const fencedSince = deps.repoFencedSince ?? repoFencedSince;
  const admit = deps.admission ?? tryRepoLock;
  const seq = (deps.fenceSeq ?? lockFenceSeq)();
  const repoMoved = (repo: string) => isRepoFenced(repo) || fencedSince(repo, seq);
  const repos = [...new Set((await deps.locks()).map((r) => normaliseRepo(r.repo)))];
  for (const repoKey of repos) {
    await admit(repoKey, async () => {
      let stale = false;
      let queued = false;
      const rows = (await deps.locks()).filter((r) => normaliseRepo(r.repo) === repoKey);
      for (const row of rows) {
        if (isFenced(row.runKey)) {
          stale = true;
          continue;
        }
        if ((await deps.liveness(row.runKey)) === "ended") {
          if (await deps.release(row)) result.released.push({ repo: row.repo, runKey: row.runKey });
          else stale = true;
        } else if (row.state === "queued") queued = true;
      }
      if (stale || !queued || repoMoved(repoKey)) return;
      for (const runKey of await deps.regrant(repoKey)) result.granted.push({ repo: repoKey, runKey });
    }, "reconcile");
  }
  return result;
}

/** The ONE feature-run liveness predicate (shared by stale-lock release and legacy-holder counting).
 *  Live while the instance is active, or while its handed-off PR is. With no tracked PR, a run is
 *  `ended` only when it is dismissable-terminal by the canonical {@link isFeatureDismissableTerminal}
 *  predicate; anything else — `converging`, or an `opened` run whose engine instance is not yet known
 *  settled (no `engine_completed_at`, issue #810) — is an unresolved handoff → `unknown` (never released without terminal evidence). */
export function featureRunLiveness(
  run: Pick<TrackedFeatureRun, "derived_status" | "pr_key" | "converge"> & { engine_completed_at?: string | null },
  pr: (Pick<TrackedPullRequest, "derived_status"> & Partial<Pick<TrackedPullRequest, "status">>) | undefined,
  prQueued = false,
): RunLiveness {
  if (FEATURE_ACTIVE_STATUSES.some((s) => s === run.derived_status)) return "live";
  if (pr) return prLockLiveness(pr, prQueued);
  // `orphaned` (engine reset / vanished instance, app/reconcile.ts) is an explicit terminal too.
  if (run.derived_status === ORPHANED_STATUS) return "ended";
  return isFeatureDismissableTerminal(run) ? "ended" : "unknown";
}

/** The ONE PR liveness predicate for lock release and legacy counting: live while the PR loop is
 *  active OR while its external landing-queue entry is still outstanding per the `merges` ledger
 *  ({@link hasOutstandingQueueEntry}) — a cancelled/escalated PR can derive a terminal status while it
 *  still sits in the merge queue and can land, so its exclusive hold must survive until withdrawal. */
export function prLockLiveness(
  pr: Pick<TrackedPullRequest, "derived_status"> & Partial<Pick<TrackedPullRequest, "status">> & { [OWNER_TERMINATED_COLUMN]?: unknown },
  queued: boolean,
): RunLiveness {
  if (PR_ACTIVE_STATUSES.includes(pr.derived_status) || queued) return "live";
  // A reopened PR whose landing audit could not be retracted (unreadable GitHub state at reopen) derives
  // `merged` from the stale `merges` row while its base row is a fresh, active loop: the current
  // incarnation is unresolved, so it keeps its lock until the poller repairs the landing evidence.
  // A TERMINATED owner is no fresh loop: a PR that landed and whose loop was cancelled before
  // `pr.mark-merged` also keeps an active base status (`merging`), and with no queue entry outstanding
  // its hold would otherwise never be released, blocking every exclusive waiter on the repo.
  if (
    pr.derived_status === "merged" &&
    !pr[OWNER_TERMINATED_COLUMN] &&
    pr.status != null &&
    PR_ACTIVE_STATUSES.includes(String(pr.status))
  )
    return "live";
  return "ended";
}

const prQueued = async (data: DataLayer, prKey: string | null | undefined): Promise<boolean> =>
  !!prKey && (await hasOutstandingQueueEntry(data, prKey)) !== null;

/** The production wiring over the app DB and the engine. */
export function repoLockDeps(data: DataLayer, engine: EngineClient, _engineRest?: EngineRest): ReconcileDeps {
  return {
    locks: () => liveRepoLockRows(data),
    liveness: async (runKey) => {
      // A lock row may carry the feature key OR the feature's process key: resolve both to the feature
      // row so the PR-aware, handoff-aware predicate applies.
      const features = featureRunsTracking(data);
      const run = (await features.get(runKey)) ?? (await features.findOne({ process_key: runKey }));
      if (run) {
        const own = run.pr_key ? await prsTracking(data).get(run.pr_key) : undefined;
        return featureRunLiveness(run, own, await prQueued(data, own?.pr_key));
      }
      // The PR may be keyed by its PR key or by its loop's process key (a lock alias).
      const pr = (await prsTracking(data).get(runKey)) ?? (await prsTracking(data).findOne({ process_key: runKey }));
      if (pr) return prLockLiveness(pr, await prQueued(data, pr.pr_key));
      // A plan-fanout lock is keyed `plan:<planKey>`: resolve it through the plans tracking view so a
      // plan terminated outside the cancel door (derived terminal) releases its locks.
      const planKey = planKeyOfLockRunKey(runKey);
      if (planKey != null) {
        const plan = await plansTracking(data).get(planKey);
        if (plan) return activeStatusesFor("plans").includes(plan.derived_status) ? "live" : "ended";
      }
      const inst = await resolveTrackedInstance(data, runKey);
      if (inst) return inst.active ? "live" : "ended";
      return "unknown";
    },
    release: (row) => releaseObservedRepoLock(data, row),
    regrant: (repo) => regrantRepoLocks(data, engine, repo),
  };
}

/** The poller pass: best-effort, logs and never throws. */
export async function pollRepoLocks(data: DataLayer, engine: EngineClient, engineRest?: EngineRest): Promise<void> {
  try {
    const r = await reconcileRepoLocks(repoLockDeps(data, engine, engineRest));
    for (const x of r.released) console.log(`[poller] repo-lock ${x.repo} ${x.runKey}: run ended -> stale lock released (#1319)`);
    for (const x of r.granted) console.log(`[poller] repo-lock ${x.repo} ${x.runKey}: granted (#1319)`);
  } catch (err) {
    console.error(`[poller] repo-lock reconcile: ${err instanceof Error ? err.message : String(err)}`);
  }
}
