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
//   4. DELIVERY is durable: a held row is marked `notified_at` only after its publish succeeded, and
//      every live held row still un-notified (a failed publish, or a crash between CAS and publish) is
//      re-published on the next pass (migration 172).

import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { type EngineRest, engineHeaderSource } from "./engineAuth.ts";

export { isLockFenced, isRepoLockFenced, rebindRepoLocks, rebindRepoLocksIn, releaseRepoLocksOf, repoLockKey, tryRepoAdmission, withLockFence, withRepoAdmission } from "./repoLockRows.ts";

import { featureRunsTracking, type TrackedFeatureRun } from "./feature.ts";
import { isFeatureDismissableTerminal } from "./featureReadModel.ts";
import { resolveTrackedInstance } from "./instanceTracking.ts";
import { hasOutstandingQueueEntry } from "./mergeAudit.ts";
import { OWNER_TERMINATED_COLUMN } from "./prTrackingReadModel.ts";
import { ORPHANED_STATUS } from "./reconcile.ts";
import { type LockEntry, type LockMode, type LockState, planGrants } from "./repoLock.ts";
import { isLockFenced, isRepoLockFenced, lockFenceSeq, repoFencedSince, repoLockKey, tryRepoAdmission } from "./repoLockRows.ts";
import { FEATURE_ACTIVE_STATUSES, messageSubscriptionOpen, PR_ACTIVE_STATUSES, prsTracking, type TrackedPullRequest } from "./service.ts";

/** The message a waiting run's `wait-lock` catch correlates on (run key). */
export const LOCK_GRANTED_MESSAGE = "lock-granted";

export interface LockRow extends LockEntry {
  repo: string;
  /** True once `lock-granted` was published for this held row. */
  notified?: boolean;
  /** Row incarnation (migration 175): bumped by every rebind and grant; the release/grant CASes key on it. */
  rev?: number;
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
  /** Runs tracked as in flight in `repo` (feature + PR runs), lock row or not. `repo` is the
   *  case-folded {@link repoLockKey}: match it case-insensitively. */
  inFlight(repo: string): Promise<LegacyHolder[]>;
  /** Release the OBSERVED row only: a no-op if the row changed since it was read (e.g. a reopen rebound
   *  a fresh hold onto the same key), so a stale terminal observation never deletes a live lock. */
  release(row: LockRow): Promise<boolean>;
  /** Guarded queued→held of the OBSERVED row (mode, request identity and incarnation); returns false
   *  when the row moved — e.g. a rebind coalesced a queued exclusive alias into it — (no publish then). */
  grant(row: LockRow, at: string): Promise<boolean>;
  /** Is a `wait-lock` subscription OPEN for `runKey` right now? `true` open, `false` not (yet), `null`
   *  unknown. `lock-granted` is published ONLY into an observed-open subscription: a grant that lands
   *  before the token reaches `wait-lock` stays un-notified and is replayed on a later pass. */
  waitOpen(runKey: string): Promise<boolean | null>;
  publishGranted(runKey: string, repo: string): Promise<void>;
  /** Record that `lock-granted` was delivered for a held row. */
  markNotified(repo: string, runKey: string, at: string): Promise<void>;
  /** Is `runKey` mid-reopen (a {@link withLockFence} is open)? Fenced rows are neither released nor
   *  planned against this pass. Defaults to the in-process fence. */
  fenced?: (runKey: string) => boolean;
  /** Is a reopen in flight in `repo`? No grants are planned there this pass (the reopening run may
   *  hold no lock row yet read `ended`). Defaults to the in-process fence. */
  fencedRepo?: (repo: string) => boolean;
  /** The fence-entry sequence and "fenced since" probe: a repo fenced at any point after the pass's
   *  snapshot sequence (even a fence that already closed) is not granted in. Default: in-process. */
  fenceSeq?: () => number;
  repoFencedSince?: (repo: string, since: number) => boolean;
  /** Run one repo's decision under its admission mutex, or skip it (`undefined`) when busy
   *  (default: the in-process, non-blocking {@link tryRepoAdmission}). */
  admission?: <T>(repo: string, fn: () => Promise<T>) => Promise<T | undefined>;
  now?: () => string;
}

export interface ReconcileResult {
  released: { repo: string; runKey: string }[];
  granted: { repo: string; runKey: string }[];
  /** Held rows whose `lock-granted` publish failed this pass (replayed next pass). */
  undelivered: { repo: string; runKey: string; error: string }[];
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
  const result: ReconcileResult = { released: [], granted: [], undelivered: [], legacy: {} };
  const deliver = async (repo: string, runKey: string): Promise<boolean> => {
    try {
      const open = await deps.waitOpen(runKey);
      if (open !== true) {
        result.undelivered.push({ repo, runKey, error: open === false ? "no open wait-lock subscription yet" : "subscription state unknown" });
        return false;
      }
      await deps.publishGranted(runKey, repo);
      await deps.markNotified(repo, runKey, now());
      return true;
    } catch (err) {
      result.undelivered.push({ repo, runKey, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };
  const isFenced = deps.fenced ?? isLockFenced;
  const isRepoFenced = deps.fencedRepo ?? isRepoLockFenced;
  const fencedSince = deps.repoFencedSince ?? repoFencedSince;
  // Default: SKIP a repo whose admission mutex is busy rather than wait on it — an admission awaiting
  // unbounded I/O (e.g. an issue-title `gh` call) must never stall the whole self-scheduling poller.
  const admit = deps.admission ?? tryRepoAdmission;
  // Captured BEFORE the snapshot: a reopen fenced after this point (including one that starts and
  // finishes during an await below) invalidates the pass's view of its repo.
  const seq = (deps.fenceSeq ?? lockFenceSeq)();
  const repoMoved = (repo: string) => isRepoFenced(repo) || fencedSince(repo, seq);
  // ONE case-insensitive repo identity (PR #1331 review): `Owner/Repo` and `owner/repo` are one repo
  // for grouping, fences, admission and legacy lookups; stored row keys stay verbatim for the CASes.
  const repos = [...new Set((await deps.locks()).map((r) => repoLockKey(r.repo)))];
  for (const repoKey of repos) {
    // The whole per-repo decision — re-read, release, plan, grant — runs under the repo's ADMISSION
    // mutex, so no submitPr / startFeature / reopen can admit a run between the in-flight read and a
    // grant commit, nor sit in a half-committed reopen window while this pass observes it.
    await admit(repoKey, async () => {
      const live: LockRow[] = [];
      // Stale: a failed release CAS means a row moved (e.g. rebound to a fresh hold), so the observed
      // rows no longer describe the repo; skip planning and let the next pass re-read it.
      let stale = false;
      const rows = (await deps.locks()).filter((r) => repoLockKey(r.repo) === repoKey);
      for (const row of rows) {
        // A reopen is moving this run's identity: its read-model liveness is transiently terminal, so
        // neither release it nor plan grants in its repo from this snapshot (PR #1331 review).
        if (isFenced(row.runKey)) {
          stale = true;
          live.push(row);
          continue;
        }
        // The delete is guarded on the observed row, so a hold rebound since it was read survives.
        if ((await deps.liveness(row.runKey)) === "ended") {
          if (await deps.release(row)) result.released.push({ repo: row.repo, runKey: row.runKey });
          else stale = true;
        } else live.push(row);
      }
      for (const r of live) if (r.state === "held" && !r.notified) await deliver(r.repo, r.runKey);
      if (stale || repoMoved(repoKey) || !live.some((r) => r.state === "queued")) return;
      const legacy = legacyHolders(live, await deps.inFlight(repoKey));
      // Re-validate after the await: a fence opened meanwhile makes `legacy` (and `rows`) stale.
      if (repoMoved(repoKey)) return;
      result.legacy[repoKey] = legacy;
      const byKey = new Map(live.map((r) => [r.runKey, r]));
      for (const runKey of planGrants(live, legacy)) {
        const row = byKey.get(runKey);
        // Checked synchronously right before each grant commit (a fence may open during a prior await).
        if (repoMoved(repoKey)) break;
        // A failed CAS means the repo's rows moved since they were read: the rest of this plan was
        // derived from a stale snapshot, so stop granting in this repo until the next pass re-reads it.
        if (!row || !(await deps.grant(row, now()))) break;
        result.granted.push({ repo: row.repo, runKey });
        await deliver(row.repo, runKey);
      }
    });
  }
  return result;
}

function asMode(v: unknown): LockMode {
  return v === "exclusive" ? "exclusive" : "shared";
}
function asState(v: unknown): LockState {
  return v === "held" ? "held" : "queued";
}

/** The ONE feature-run liveness predicate (shared by stale-lock release and legacy-holder counting).
 *  Live while the instance is active, or while its handed-off PR is. With no tracked PR, a run is
 *  `ended` only when it is dismissable-terminal by the canonical {@link isFeatureDismissableTerminal}
 *  predicate; anything else — `converging`, or an `opened` converge-requested run mid-handoff before
 *  enrollment — is an unresolved handoff → `unknown` (never released without terminal evidence). */
export function featureRunLiveness(
  run: Pick<TrackedFeatureRun, "derived_status" | "pr_key" | "converge">,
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
export function repoLockDeps(data: DataLayer, engine: EngineClient, engineRest?: EngineRest): ReconcileDeps {
  const rest = engineRest
    ? { base: engineRest.restAddress.replace(/\/+$/, ""), headers: engineHeaderSource({ "content-type": "application/json" }, engineRest.auth) }
    : undefined;
  return {
    // Without an engine REST surface (embedded/test hosts) there is no subscription probe; publish.
    waitOpen: async (runKey) => (rest ? messageSubscriptionOpen(rest.base, rest.headers, null, LOCK_GRANTED_MESSAGE, runKey) : true),
    locks: async () => {
      const rows = await data.open().tx((q) => q.query(`SELECT "repo","run_key","mode","state","requested_at","notified_at","rev" FROM "repo_locks"`, []));
      return rows.map((r) => ({
        repo: String(r.repo),
        runKey: String(r.run_key),
        mode: asMode(r.mode),
        state: asState(r.state),
        requestedAt: String(r.requested_at),
        notified: r.notified_at !== null && r.notified_at !== undefined,
        rev: Number(r.rev ?? 0) || 0,
      }));
    },
    liveness: async (runKey) => {
      // A lock row may carry the feature key OR the feature's process key: resolve both to the feature
      // row so the PR-aware, handoff-aware predicate applies (a converging feature's own instance is
      // inactive while its PR loop is still running).
      const features = featureRunsTracking(data);
      const run = (await features.get(runKey)) ?? (await features.findOne({ process_key: runKey }));
      if (run) {
        const own = run.pr_key ? await prsTracking(data).get(run.pr_key) : undefined;
        return featureRunLiveness(run, own, await prQueued(data, own?.pr_key));
      }
      // The PR may be keyed by its PR key or by its loop's process key (a lock alias).
      const pr = (await prsTracking(data).get(runKey)) ?? (await prsTracking(data).findOne({ process_key: runKey }));
      if (pr) return prLockLiveness(pr, await prQueued(data, pr.pr_key));
      const inst = await resolveTrackedInstance(data, runKey);
      if (inst) return inst.active ? "live" : "ended";
      return "unknown";
    },
    inFlight: async (repo) => {
      const out: LegacyHolder[] = [];
      // A feature run and its own PR are ONE run: counted once, under the feature, with both
      // identities (and the PR loop's process key), live while either is in flight.
      const ownerOf = new Map<string, TrackedFeatureRun>();
      const runs = (await featureRunsTracking(data).find()).filter((r) => repoLockKey(String(r.repo ?? "")) === repoLockKey(repo));
      for (const run of runs) if (run.pr_key) ownerOf.set(run.pr_key, run);
      const livePrs = new Map<string, TrackedPullRequest>();
      const prByKey = new Map<string, TrackedPullRequest>();
      for (const pr of await prsTracking(data).find()) if (repoLockKey(String(pr.repo ?? "")) === repoLockKey(repo)) prByKey.set(pr.pr_key, pr);
      const queued = new Set<string>();
      for (const pr of prByKey.values()) if (await prQueued(data, pr.pr_key)) queued.add(pr.pr_key);
      for (const pr of prByKey.values()) if (prLockLiveness(pr, queued.has(pr.pr_key)) === "live") livePrs.set(pr.pr_key, pr);
      for (const run of runs) {
        const pr = run.pr_key ? livePrs.get(run.pr_key) : undefined;
        // Same predicate as `liveness`; an unresolved handoff (unknown) still counts as in flight.
        if (featureRunLiveness(run, prByKey.get(run.pr_key ?? ""), queued.has(run.pr_key ?? "")) === "ended") continue;
        const ids = [run.feature_key, run.pr_key, run.process_key, pr?.process_key].filter((x): x is string => !!x);
        out.push({ key: run.feature_key, ids });
      }
      for (const pr of livePrs.values()) {
        if (ownerOf.has(pr.pr_key)) continue;
        out.push({ key: pr.pr_key, ids: [pr.pr_key, pr.process_key].filter((x): x is string => !!x) });
      }
      return out;
    },
    release: async (row) => {
      const r = await data
        .open()
        .tx((q) =>
          q.exec(
            `DELETE FROM "repo_locks" WHERE "repo" = ? AND "run_key" = ? AND "mode" = ? AND "state" = ? AND "requested_at" = ? AND ("notified_at" IS NOT NULL) = ? AND "rev" = ?`,
            [row.repo, row.runKey, row.mode, row.state, row.requestedAt, row.notified ? 1 : 0, row.rev ?? 0],
          ),
        );
      return r.changed > 0;
    },
    grant: async (row, at) => {
      const r = await data
        .open()
        .tx((q) =>
          q.exec(
            `UPDATE "repo_locks" SET "state" = 'held', "granted_at" = ?, "rev" = "rev" + 1 WHERE "repo" = ? AND "run_key" = ? AND "state" = 'queued' AND "mode" = ? AND "requested_at" = ? AND "rev" = ?`,
            [at, row.repo, row.runKey, row.mode, row.requestedAt, row.rev ?? 0],
          ),
        );
      return r.changed > 0;
    },
    markNotified: async (repo, runKey, at) => {
      await data
        .open()
        .tx((q) => q.exec(`UPDATE "repo_locks" SET "notified_at" = ? WHERE "repo" = ? AND "run_key" = ? AND "state" = 'held'`, [at, repo, runKey]));
    },
    publishGranted: async (runKey, repo) => {
      await engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: { granted: true, lockRepo: repo } });
    },
  };
}

/** The poller pass: best-effort, logs and never throws. */
export async function pollRepoLocks(data: DataLayer, engine: EngineClient, engineRest?: EngineRest): Promise<void> {
  try {
    const r = await reconcileRepoLocks(repoLockDeps(data, engine, engineRest));
    for (const x of r.released) console.log(`[poller] repo-lock ${x.repo} ${x.runKey}: run ended -> stale lock released (#1319)`);
    for (const x of r.granted) console.log(`[poller] repo-lock ${x.repo} ${x.runKey}: granted (#1319)`);
    for (const x of r.undelivered) console.error(`[poller] repo-lock ${x.repo} ${x.runKey}: lock-granted publish failed, replaying next pass: ${x.error}`);
  } catch (err) {
    console.error(`[poller] repo-lock reconcile: ${err instanceof Error ? err.message : String(err)}`);
  }
}
