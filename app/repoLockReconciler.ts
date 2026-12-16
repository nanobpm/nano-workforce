// nano-workforce — the repo-lock reconciler (issue #1319, follow-up of #1290).
//
// One idempotent poller pass over `repo_locks` (migration 171):
//   1. RELEASE stale rows: a lock row whose run has reached a terminal state in the read model
//      (merged, abandoned, cancelled, failed …) is dropped — restart safety, the way `nwf cancel`
//      reconciles a terminated instance. A run the read model does not know is left alone (unknown is
//      never treated as ended).
//   2. RE-EVALUATE grants per repo with `planGrants`, counting every run the app tracks as in flight in
//      that repo WITHOUT a lock row as an implicit shared `legacy` holder (runs started before the lock
//      shipped never pass `lock-acquire`). So an exclusive request is granted on the pass after the last
//      legacy run ends (its read-model status transition), not only on a `lock-release`.
//   3. Each grant is a guarded queued→held CAS, then publishes `lock-granted` correlated to the run key.

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { featureRunsTracking, type TrackedFeatureRun } from "./feature.ts";
import { resolveTrackedInstance } from "./instanceTracking.ts";
import { type LockEntry, type LockMode, type LockState, planGrants } from "./repoLock.ts";
import { FEATURE_ACTIVE_STATUSES, PR_ACTIVE_STATUSES, prsTracking, type TrackedPullRequest } from "./service.ts";

/** The message a waiting run's `wait-lock` catch correlates on (run key). */
export const LOCK_GRANTED_MESSAGE = "lock-granted";

export interface LockRow extends LockEntry {
  repo: string;
}

/** A run's liveness in the read model: `unknown` (no tracked record) is never released. */
export type RunLiveness = "live" | "ended" | "unknown";

export interface LegacyHolder {
  /** Display key (feature key or PR key). */
  key: string;
  /** Every identity this run may appear under in a lock row (feature key, PR key, process key). */
  ids: readonly string[];
}

export interface ReconcileDeps {
  locks(): Promise<LockRow[]>;
  liveness(runKey: string): Promise<RunLiveness>;
  /** Runs tracked as in flight in `repo` (feature + PR runs), lock row or not. */
  inFlight(repo: string): Promise<LegacyHolder[]>;
  release(repo: string, runKey: string): Promise<void>;
  /** Guarded queued→held; returns false when the row moved (no publish then). */
  grant(repo: string, runKey: string, at: string): Promise<boolean>;
  publishGranted(runKey: string, repo: string): Promise<void>;
  now?: () => string;
}

export interface ReconcileResult {
  released: { repo: string; runKey: string }[];
  granted: { repo: string; runKey: string }[];
  /** Implicit legacy holders counted per repo that has a queued request. */
  legacy: Record<string, string[]>;
}

/** Legacy holders of a repo: in-flight runs none of whose identities has a lock row. */
export function legacyHolders(rows: readonly LockRow[], inFlight: readonly LegacyHolder[]): string[] {
  const withRow = new Set(rows.map((r) => r.runKey));
  return inFlight.filter((h) => !h.ids.some((id) => withRow.has(id))).map((h) => h.key);
}

export async function reconcileRepoLocks(deps: ReconcileDeps): Promise<ReconcileResult> {
  const now = deps.now ?? (() => new Date().toISOString());
  const result: ReconcileResult = { released: [], granted: [], legacy: {} };
  const live: LockRow[] = [];
  for (const row of await deps.locks()) {
    if ((await deps.liveness(row.runKey)) === "ended") {
      await deps.release(row.repo, row.runKey);
      result.released.push({ repo: row.repo, runKey: row.runKey });
    } else live.push(row);
  }
  const byRepo = new Map<string, LockRow[]>();
  for (const r of live) byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r]);
  for (const [repo, rows] of byRepo) {
    if (!rows.some((r) => r.state === "queued")) continue;
    const legacy = legacyHolders(rows, await deps.inFlight(repo));
    result.legacy[repo] = legacy;
    for (const runKey of planGrants(rows, legacy)) {
      if (!(await deps.grant(repo, runKey, now()))) continue;
      await deps.publishGranted(runKey, repo);
      result.granted.push({ repo, runKey });
    }
  }
  return result;
}

function asMode(v: unknown): LockMode {
  return v === "exclusive" ? "exclusive" : "shared";
}
function asState(v: unknown): LockState {
  return v === "held" ? "held" : "queued";
}

/** The production wiring over the app DB and the engine. */
export function repoLockDeps(data: DataLayer, engine: EngineClient): ReconcileDeps {
  return {
    locks: async () => {
      const rows = await data.open().tx((q) => q.query(`SELECT "repo","run_key","mode","state","requested_at" FROM "repo_locks"`, []));
      return rows.map((r) => ({
        repo: String(r.repo),
        runKey: String(r.run_key),
        mode: asMode(r.mode),
        state: asState(r.state),
        requestedAt: String(r.requested_at),
      }));
    },
    liveness: async (runKey) => {
      const run = await featureRunsTracking(data).get(runKey);
      if (run) {
        if (FEATURE_ACTIVE_STATUSES.some((s) => s === run.derived_status)) return "live";
        // The hold covers the merge loop: a feature whose instance finished is live while its PR is.
        const own = run.pr_key ? await prsTracking(data).get(run.pr_key) : undefined;
        return own && PR_ACTIVE_STATUSES.includes(own.derived_status) ? "live" : "ended";
      }
      const pr = await prsTracking(data).get(runKey);
      if (pr) return PR_ACTIVE_STATUSES.includes(pr.derived_status) ? "live" : "ended";
      const inst = await resolveTrackedInstance(data, runKey);
      if (inst) return inst.active ? "live" : "ended";
      return "unknown";
    },
    inFlight: async (repo) => {
      const out: LegacyHolder[] = [];
      // A feature run and its own PR are ONE run: counted once, under the feature, with both
      // identities (and the PR loop's process key), live while either is in flight.
      const ownerOf = new Map<string, TrackedFeatureRun>();
      const runs = await featureRunsTracking(data).find({ repo });
      for (const run of runs) if (run.pr_key) ownerOf.set(run.pr_key, run);
      const livePrs = new Map<string, TrackedPullRequest>();
      for (const pr of await prsTracking(data).find({ repo })) if (PR_ACTIVE_STATUSES.includes(pr.derived_status)) livePrs.set(pr.pr_key, pr);
      for (const run of runs) {
        const pr = run.pr_key ? livePrs.get(run.pr_key) : undefined;
        if (!FEATURE_ACTIVE_STATUSES.some((s) => s === run.derived_status) && !pr) continue;
        const ids = [run.feature_key, run.pr_key, run.process_key, pr?.process_key].filter((x): x is string => !!x);
        out.push({ key: run.feature_key, ids });
      }
      for (const pr of livePrs.values()) {
        if (ownerOf.has(pr.pr_key)) continue;
        out.push({ key: pr.pr_key, ids: [pr.pr_key, pr.process_key].filter((x): x is string => !!x) });
      }
      return out;
    },
    release: async (repo, runKey) => {
      await data.open().tx((q) => q.exec(`DELETE FROM "repo_locks" WHERE "repo" = ? AND "run_key" = ?`, [repo, runKey]));
    },
    grant: async (repo, runKey, at) => {
      const r = await data
        .open()
        .tx((q) =>
          q.exec(`UPDATE "repo_locks" SET "state" = 'held', "granted_at" = ? WHERE "repo" = ? AND "run_key" = ? AND "state" = 'queued'`, [
            at,
            repo,
            runKey,
          ]),
        );
      return r.changed > 0;
    },
    publishGranted: async (runKey, repo) => {
      await engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: { granted: true, lockRepo: repo } });
    },
  };
}

/** The poller pass: best-effort, logs and never throws. */
export async function pollRepoLocks(data: DataLayer, engine: EngineClient): Promise<void> {
  try {
    const r = await reconcileRepoLocks(repoLockDeps(data, engine));
    for (const x of r.released) console.log(`[poller] repo-lock ${x.repo} ${x.runKey}: run ended -> stale lock released (#1319)`);
    for (const x of r.granted) console.log(`[poller] repo-lock ${x.repo} ${x.runKey}: granted (#1319)`);
  } catch (err) {
    console.error(`[poller] repo-lock reconcile: ${err instanceof Error ? err.message : String(err)}`);
  }
}
