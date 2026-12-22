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

import { featureRunsTracking } from "./feature.ts";
import { activeStatusesFor, resolveTrackedInstance } from "./instanceTracking.ts";
import { plansTracking } from "./plan.ts";
import { prsTracking } from "./prSubmit.ts";
import {
  isLockFenced,
  isRepoLockFenced,
  LOCK_GRANTED_MESSAGE,
  liveRepoLockRows,
  lockFenceSeq,
  normaliseRepo,
  type ObservedLockRow,
  planKeyOfLockRunKey,
  prInRepo,
  regrantRepoLocks,
  releaseObservedRepoLock,
  repoFencedSince,
  tryRepoLock,
} from "./repoLockStore.ts";
import { featureRunLiveness, prLockLiveness, queuedPrKeys, type RunLiveness } from "./runLockLiveness.ts";

export { featureRunLiveness, LOCK_GRANTED_MESSAGE, prLockLiveness, type RunLiveness };
export type LockRow = ObservedLockRow;

export interface ReconcileDeps {
  /** The LIVE (held/queued) rows only: admitted rows and released tombstones are never waiters. With a
   *  repo, only that repo's rows (the per-repo re-read under the mutex, issue #1366). */
  locks(repo?: string): Promise<LockRow[]>;
  /** The liveness of `runKey` as a holder in `repo` (a feature's cross-repo PR never keeps it live).
   *  With no `repo` the check is not repository-scoped: any tracked child PR keeps the run live (the
   *  issue-claim reconciler's question, issue #1349 — a claim is not a per-repo hold). */
  liveness(runKey: string, repo?: string): Promise<RunLiveness>;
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
      // A repo-scoped re-read (issue #1366): a pass is O(total live rows), not O(repos × rows).
      const rows = (await deps.locks(repoKey)).filter((r) => normaliseRepo(r.repo) === repoKey);
      for (const row of rows) {
        if (isFenced(row.runKey)) {
          stale = true;
          continue;
        }
        if ((await deps.liveness(row.runKey, repoKey)) === "ended") {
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

const prQueued = async (data: DataLayer, prKey: string | null | undefined): Promise<boolean> =>
  !!prKey && (await queuedPrKeys(data, [prKey])).has(prKey);

/** The production wiring over the app DB and the engine. */
export function repoLockDeps(data: DataLayer, engine: EngineClient, _engineRest?: EngineRest): ReconcileDeps {
  return {
    locks: (repo) => liveRepoLockRows(data, repo),
    liveness: async (runKey, repo) => {
      // A lock row may carry the feature key OR the feature's process key: resolve both to the feature
      // row so the PR-aware, handoff-aware predicate applies.
      const features = featureRunsTracking(data);
      const run = (await features.get(runKey)) ?? (await features.findOne({ process_key: runKey }));
      if (run) {
        // Only an in-repo child PR keeps the parent's hold in THIS repo alive (issue #1366, the #1364
        // repository-scoped retention rule): a cross-repo PR locks its own repo in its own right.
        const foreign = repo !== undefined && !!run.pr_key && !prInRepo(run.pr_key, repo);
        const own = run.pr_key && !foreign ? await prsTracking(data).get(run.pr_key) : undefined;
        return featureRunLiveness(run, own, await prQueued(data, own?.pr_key), foreign);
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
