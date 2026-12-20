// nano-workforce — durable side of the per-repo readers-writer lock (issue #1315, on the #1290
// foundation). The grant RULE is pure (`planGrants`, app/repoLock.ts); this module persists it in
// `repo_locks` (migration 171), counts in-flight runs without a lock row as implicit shared "legacy"
// holders (issue #1290 scope addition), flips a parked feature run between `waiting_lock` and `running`,
// and publishes `lock-granted` to every run a pass grants.
//
// Every mutation re-runs the grant rule for the repo under ONE per-repo mutex, so an acquire and a
// release racing in this process can never both read the same snapshot and over-grant.
import { AsyncLocalStorage } from "node:async_hooks";
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { effectiveDeliveryRunStatus } from "./deliveryGraphRun.ts";
import { activeStatusesFor, trackingTargetFor } from "./instanceTracking.ts";
import { parsePr } from "./prParse.ts";
import { type LockEntry, type LockMode, planGrants } from "./repoLock.ts";
import { serialTx } from "./serialTx.ts";

/** The engine seam the lock store needs: only the `lock-granted` publish. */
export type LockEngine = Pick<EngineClient, "publishMessage">;

/** The message a grant publishes, correlated on the run key (feature.bpmn `wait-lock`). */
export const LOCK_GRANTED_MESSAGE = "lock-granted";

/** The feature-run status of a run parked on the repo lock. */
export const WAITING_LOCK_STATUS = "waiting_lock";

/** A released row is KEPT (not deleted) so the run — still finishing its process after the release —
 *  is never mistaken for an implicit legacy holder. A later acquire by the same run key re-queues it. */
const RELEASED = "released";

/** A lock-aware run admitted by `startFeature` that has not reached `lock-acquire` yet (e.g. parked in
 *  its readiness preflight). The row is never granted or counted as a live request, but it marks the
 *  run as lock-aware, so its pre-acquire wait is never mistaken for an implicit legacy holder — which
 *  could deadlock it against an exclusive run it is itself waiting on (issue #1315 review). */
const ADMITTED = "admitted";

/** A shared PR-run hold set aside while its PR waits on dependencies (`waiting_deps`, issue #1316
 *  review): holding it there can deadlock (PR A holds shared waiting on PR B, an exclusive run X queues
 *  behind A, and B's convergence acquire queues behind X). Not live — the grant rule ignores it — but the
 *  row keeps the run lock-aware (never an implicit legacy holder), and only a parked row is revived by
 *  {@link reacquireParkedPrRunLock} when the dependencies clear. Any release finalises it.
 *  The same state also parks a feature run that released its lock only to WAIT behind an unmerged parent
 *  PR (issue #1384): that (non-PR) run's own incarnation's next acquire re-queues it. A cancel still
 *  releases it for good. */
const PARKED = "parked";

/** States that are a live request/hold the grant rule sees. */
const isLive = (state: string): boolean => state === "held" || state === "queued";

interface RepoLockRow {
  repo: string;
  run_key: string;
  mode: string;
  state: string;
  requested_at: string;
  granted_at: string | null;
  process_key: string | null;
}

const PLAN_RUN_KEY_PREFIX = "plan:";

/** The ONE lock run key of a lock.acquire/lock.release job: a feature run locks on its `featureKey`; a
 *  plan-fanout run on `plan:<planKey>` (issue #1317) — prefixed so an epic's plan can never share a
 *  `repo_locks` row (or a `lock-granted` correlation) with a feature run of the same issue key. The
 *  plan-fanout.bpmn `Message_lockGranted` correlation (`="plan:" + planKey`) mirrors this. A PR run
 *  (convergence-loop / merge-loop, issue #1316) locks under its `prKey`. `featureKey` wins when several
 *  are in scope. */
export function lockRunKeyOf(vars: { featureKey?: string | null; planKey?: string | null; prKey?: string | null }): string | null {
  const nonBlank = (v: string | null | undefined): v is string => typeof v === "string" && v.trim() !== "";
  if (nonBlank(vars.featureKey)) return vars.featureKey;
  if (nonBlank(vars.planKey)) return `${PLAN_RUN_KEY_PREFIX}${vars.planKey}`;
  if (nonBlank(vars.prKey)) return vars.prKey;
  return null;
}

/** Normalise a caller-supplied mode: only the literal `exclusive` is exclusive; anything else is shared. */
export function lockModeOf(raw: unknown): LockMode {
  return raw === "exclusive" ? "exclusive" : "shared";
}

/** The ONE repo normalisation: GitHub repo names are case-insensitive, so every lock key, row, and
 *  comparison uses the trimmed, lowercased form (queries also compare COLLATE NOCASE so mixed-case
 *  rows in the tracked views still match). */
export const normaliseRepo = (repo: string): string => repo.trim().toLowerCase();

// ── The ONE per-repo lock ───────────────────────────────────────────────────────────────────────
// Every store mutation (admit/acquire/release/regrant/rebind), every intake admission (submitPr,
// startFeature, a reopen) and every reconciler pass for a repo runs under ONE in-process mutex keyed on
// the normalised repo. It is re-entrant within one async context, so an admission that holds it can
// call the store (e.g. `admitRepoLock`) without self-deadlocking (PR #1331 review).
const repoChains = new Map<string, Promise<void>>();
const repoHeld = new AsyncLocalStorage<ReadonlySet<string>>();

/** Lock-wait observability (issue #1666): a caller that waits longer than this for the per-repo lock
 *  is logged with the repo, its own label, the wait, and the label of the holder it queued behind. */
export const REPO_LOCK_WAIT_WARN_MS = 2_000;
export type RepoLockWaitWarning = { repo: string; label: string; waitMs: number; holder: string };
let lockWaitWarnMs = REPO_LOCK_WAIT_WARN_MS;
let lockWaitSink: (w: RepoLockWaitWarning) => void = (w) =>
  console.warn(`[repo-lock] slow lock wait: repo=${w.repo} caller=${w.label} waited=${w.waitMs}ms holder=${w.holder}`);
/** Test seam: override the slow-wait threshold and sink; call with no argument to restore defaults. */
export function configureRepoLockWaitWarning(opts?: { thresholdMs?: number; sink?: (w: RepoLockWaitWarning) => void }): void {
  lockWaitWarnMs = opts?.thresholdMs ?? REPO_LOCK_WAIT_WARN_MS;
  lockWaitSink =
    opts?.sink ??
    ((w) => console.warn(`[repo-lock] slow lock wait: repo=${w.repo} caller=${w.label} waited=${w.waitMs}ms holder=${w.holder}`));
}
/** The label of the current holder per repo key (for the slow-wait warning). */
const repoHolders = new Map<string, string>();

/** Run `fn` holding the per-repo lock of `repo` (re-entrant within the same async context). `label`
 *  names the caller in the slow-wait warning. */
export function withRepoLock<T>(repo: string, fn: () => Promise<T>, label = "unlabelled"): Promise<T> {
  const key = normaliseRepo(repo);
  const held = repoHeld.getStore();
  if (held?.has(key)) return fn();
  const next = new Set(held ?? []);
  next.add(key);
  const queuedAt = Date.now();
  const body = () => {
    const waitMs = Date.now() - queuedAt;
    if (waitMs > lockWaitWarnMs) {
      try {
        lockWaitSink({ repo: key, label, waitMs, holder: repoHolders.get(key) ?? "none" });
      } catch {
        // observability must never break the lock
      }
    }
    repoHolders.set(key, label);
    return repoHeld.run(next, fn);
  };
  const prev = repoChains.get(key) ?? Promise.resolve();
  const run = prev.then(body, body);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  repoChains.set(key, tail);
  tail.then(() => {
    if (repoChains.get(key) === tail) {
      repoChains.delete(key);
      repoHolders.delete(key);
    }
  });
  return run;
}

/** Run `fn` OUTSIDE every held per-repo lock context. An engine call (e.g. the `lock-granted` publish)
 *  can synchronously drive OTHER runs' job handlers (an in-process engine does); they must not inherit
 *  this context's re-entrancy, or a different run would bypass the mutex instead of queueing on it. */
function outsideRepoLocks<T>(fn: () => T): T {
  return repoHeld.exit(fn);
}

/** Run `fn` under the per-repo lock ONLY if it is free now (or held by this async context); otherwise
 *  resolve `undefined`. The reconciler uses it so a busy repo is retried next pass instead of stalling
 *  the poller behind an admission's unbounded I/O. */
export function tryRepoLock<T>(repo: string, fn: () => Promise<T>, label = "unlabelled"): Promise<T | undefined> {
  const key = normaliseRepo(repo);
  if (!repoHeld.getStore()?.has(key) && repoChains.has(key)) return Promise.resolve(undefined);
  return withRepoLock(repo, fn, label);
}

async function rowsFor(data: DataLayer, repo: string): Promise<RepoLockRow[]> {
  return data.open().query<RepoLockRow>(`SELECT * FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE`, [repo]);
}

function toEntry(r: RepoLockRow): LockEntry {
  return { runKey: r.run_key, mode: lockModeOf(r.mode), state: r.state === "held" ? "held" : "queued", requestedAt: r.requested_at };
}

interface TrackedFeature {
  feature_key: string;
  pr_key: string | null;
  process_key?: string | null;
  derived_status: string;
}
interface TrackedPr {
  pr_key: string;
  process_key?: string | null;
  derived_status: string;
}

/** The in-flight tracked runs of a repo — the ONE repository-history scan the lock needs (issue #1338).
 *  It reads the tracking VIEWs (whose `derived_status` is a computed column, so no index can serve the
 *  status filter), so it is taken BEFORE the repo mutex, never under it: a slow history scan never
 *  serialises every other acquire/release of the repo behind it. Only active runs are returned. */
export interface TrackedRuns {
  /** Active feature runs, with the PR run each handed off to (if any). */
  features: { feature_key: string; pr_key: string | null; process_key: string | null }[];
  /** Active PR runs (with their process key — a lock row may be keyed by it as a rebind alias). */
  prs: { pr_key: string; process_key: string | null }[];
  /** Every feature run (any status) that handed off to a PR, and every plan-fanout run (`plan:<planKey>`)
   *  owning a slice PR (issue #1529 review), keyed by its PR — the ownership link. */
  prOwners: { feature_key: string; pr_key: string }[];
}

/** Pass-scoped memo of {@link scanTrackedRuns}, per repo (issue #1540). The poller re-checks every
 *  blocked/parked PR's lock each pass; without it, N parked PRs of one repo cost N history-sized scans
 *  in the serial poll loop. Within {@link withTrackedRunsScanMemo} the repo is scanned ONCE and the
 *  snapshot shared. Safe: the snapshot is already taken OUTSIDE the repo mutex (issue #1338), so every
 *  consumer tolerates a run turning active after it; the fenced writes under the mutex stay
 *  authoritative. Keyed by the DataLayer too, so two apps in one process never share a snapshot. */
const scanMemo = new AsyncLocalStorage<WeakMap<DataLayer, Map<string, Promise<TrackedRuns>>>>();

/** Run `fn` with a fresh pass-scoped tracked-runs memo (see {@link scanMemo}). Nested calls reuse the outer memo. */
export function withTrackedRunsScanMemo<T>(fn: () => Promise<T>): Promise<T> {
  if (scanMemo.getStore()) return fn();
  return scanMemo.run(new WeakMap(), fn);
}

export function scanTrackedRuns(data: DataLayer, repo: string): Promise<TrackedRuns> {
  const memo = scanMemo.getStore();
  if (!memo) return scanTrackedRunsUncached(data, repo);
  let perData = memo.get(data);
  if (!perData) {
    perData = new Map();
    memo.set(data, perData);
  }
  const key = normaliseRepo(repo);
  let hit = perData.get(key);
  if (!hit) {
    hit = scanTrackedRunsUncached(data, repo);
    // A failed scan is not cached: the next consumer retries.
    hit.catch(() => perData.delete(key));
    perData.set(key, hit);
  }
  return hit;
}

/** A release follows a run settling (merged / abandoned / cancelled) — exactly the change a memoised
 *  snapshot would miss — so it scans fresh and refreshes the pass memo for the repo (issue #1540). */
function scanTrackedRunsFresh(data: DataLayer, repo: string): Promise<TrackedRuns> {
  invalidateTrackedRunsScan(data, repo);
  return scanTrackedRuns(data, repo);
}

/** Drop `repo`'s pass-cached snapshot after a write that makes a tracked run active (e.g. restoring a
 *  PR row), so no later consumer in the same pass reads a snapshot that misses it (issue #1540 review). */
export function invalidateTrackedRunsScan(data: DataLayer, repo: string): void {
  scanMemo.getStore()?.get(data)?.delete(normaliseRepo(repo));
}

async function scanTrackedRunsUncached(data: DataLayer, repo: string): Promise<TrackedRuns> {
  const db = data.open();
  const fv = trackingTargetFor("feature_runs");
  const pv = trackingTargetFor("pull_requests");
  const features = await db.query<TrackedFeature>(
    `SELECT "feature_key", "pr_key", "process_key", "${fv.statusColumn}" AS "derived_status" FROM "${fv.view}" WHERE "repo" = ? COLLATE NOCASE`,
    [repo],
  );
  const prs = await db.query<TrackedPr>(
    `SELECT "pr_key", "process_key", "${pv.statusColumn}" AS "derived_status" FROM "${pv.view}" WHERE "repo" = ? COLLATE NOCASE`,
    [repo],
  );
  // Plan-owned slices (issue #1529 review): a slice whose plan holds (or queues) a live row is that
  // plan's own work, never a legacy holder blocking the plan's own grant.
  const planSlices = await db.query<{ run_key: string; pr_key: string }>(
    `SELECT '${PLAN_RUN_KEY_PREFIX}' || t."plan_key" AS "run_key", t."pr_key" AS "pr_key" FROM "plan_tasks" t
       JOIN "plans" p ON p."plan_key" = t."plan_key" WHERE p."repo" = ? COLLATE NOCASE AND t."pr_key" IS NOT NULL
     UNION ALL
     SELECT '${PLAN_RUN_KEY_PREFIX}' || t."plan_key", t."draft_pr_key" FROM "plan_tasks" t
       JOIN "plans" p ON p."plan_key" = t."plan_key" WHERE p."repo" = ? COLLATE NOCASE AND t."draft_pr_key" IS NOT NULL`,
    [repo, repo],
  );
  const featureActive = new Set(activeStatusesFor("feature_runs"));
  const prActive = new Set(activeStatusesFor("pull_requests"));
  return {
    features: features.filter((f) => featureActive.has(f.derived_status)).map((f) => ({ feature_key: f.feature_key, pr_key: f.pr_key, process_key: f.process_key ?? null })),
    prs: prs.filter((p) => prActive.has(p.derived_status)).map((p) => ({ pr_key: p.pr_key, process_key: p.process_key ?? null })),
    prOwners: [
      ...features.filter((f) => f.pr_key).map((f) => ({ feature_key: f.feature_key, pr_key: String(f.pr_key) })),
      ...planSlices.map((t) => ({ feature_key: t.run_key, pr_key: t.pr_key })),
    ],
  };
}

/**
 * Run keys of the runs in flight that have NO lock row — the implicit shared ("legacy") holders
 * (issue #1290 scope addition): feature runs and PR runs started before the lock shipped. A PR run
 * whose PR belongs to a feature run that has a live lock row is that feature run's own handoff, so it
 * is never counted a second time. Pure over a pre-taken {@link scanTrackedRuns} snapshot.
 */
export function implicitHoldersFrom(rows: readonly RepoLockRow[], tracked: TrackedRuns): string[] {
  // Any row (live, released tombstone, or admitted) marks its run lock-aware — never a legacy holder.
  const locked = new Set(rows.map((r) => r.run_key));
  // But only a LIVE lock covers its linked PR: once released, the PR run is unprotected and counts.
  // A PARKED parent hold (set aside while its PR waits on dependencies) still owns its PR: the PR run is
  // lock-aware through it and must not be counted as an implicit holder of the very hold it gave up.
  const liveLocked = new Set(rows.filter((r) => isLive(r.state) || r.state === PARKED).map((r) => r.run_key));
  const ownedPrs = new Set(tracked.prOwners.filter((o) => liveLocked.has(o.feature_key)).map((o) => o.pr_key));
  const out: string[] = [];
  // A lock row may be keyed by a run's process key (a rebind alias across a merge handoff/reopen).
  const aware = (key: string, pk: string | null | undefined) => locked.has(key) || (!!pk && locked.has(pk));
  for (const f of tracked.features) if (!aware(f.feature_key, f.process_key)) out.push(f.feature_key);
  for (const p of tracked.prs) if (!aware(p.pr_key, p.process_key) && !ownedPrs.has(p.pr_key)) out.push(p.pr_key);
  return out;
}

/** {@link implicitHoldersFrom} over a fresh scan (diagnostics/tests; the lock paths scan before the mutex). */
export async function implicitHolders(data: DataLayer, repo: string, rows?: readonly RepoLockRow[]): Promise<string[]> {
  const tracked = await scanTrackedRuns(data, repo);
  return implicitHoldersFrom(rows ?? (await rowsFor(data, repo)), tracked);
}

/** Wake a feature run parked on `gw-wait-lock` so it re-enters `lock-acquire` now instead of on its
 *  re-check timer. Purely a wake-up: `wait-lock` routes back to `lock-acquire`, which re-runs the grant
 *  rule and the incarnation fence, so it never grants anything itself (no variables are sent).
 *
 *  `startFeature` calls it once it has bound the instance's `process_key` (issue #1315): the instance can
 *  reach `lock-acquire` while `createInstance` is still running, before the key is bound, and the exact
 *  incarnation fence then refuses it. Waking it re-runs the acquire with the key bound. A lost publish
 *  only falls back to the re-check timer. */
export async function wakeLockWaiter(engine: LockEngine | null, runKey: string): Promise<void> {
  if (!engine) return;
  try {
    await outsideRepoLocks(() => engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: {} }));
  } catch (err) {
    console.warn(`[repo-lock] wake ${runKey} failed: ${err}`);
  }
}

/** Re-run the grant rule for `repo` under the per-repo lock — the ONE grant path, shared by
 *  acquire/release and the lock reconciler (issue #1319). Returns the run keys granted. */
export function regrantRepoLocks(data: DataLayer, engine: EngineClient | null, repo: string, now?: string): Promise<string[]> {
  const r = normaliseRepo(repo);
  // Fresh, never the pass memo (issue #1540 review): later poll stages (pollPromotion, healFalseMerges)
  // can turn a lockless PR active after the memo was taken; a stale snapshot would omit that implicit
  // shared holder and grant an exclusive lock alongside it.
  return scanTrackedRunsFresh(data, r).then((tracked) =>
    withRepoLock(r, async () => (await regrant(data, engine, r, now ?? new Date().toISOString(), tracked)).grants, "regrant"),
  );
}

/** Re-run the grant rule for `repo`, persist the grants, un-park the granted feature runs, and publish
 *  `lock-granted` to each. Caller holds the repo mutex. Returns the run keys granted by this pass. */
async function regrant(
  data: DataLayer,
  engine: LockEngine | null,
  repo: string,
  ts: string,
  tracked: TrackedRuns,
  self?: string,
): Promise<{ grants: string[]; rows: RepoLockRow[] }> {
  const rows = await rowsFor(data, repo);
  const live = rows.filter((r) => isLive(r.state));
  const grants = planGrants(live.map(toEntry), implicitHoldersFrom(rows, tracked));
  const db = data.open();
  for (const runKey of grants) {
    await db.exec(`UPDATE "repo_locks" SET "state" = 'held', "granted_at" = ?, "rev" = "rev" + 1 WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" = 'queued'`, [ts, repo, runKey]);
    await db.exec(`UPDATE "feature_runs" SET "status" = 'running', "updated_at" = ? WHERE "feature_key" = ? AND "status" = ?`, [ts, runKey, WAITING_LOCK_STATUS]);
  }
  if (engine) {
    for (const runKey of grants) {
      // The acquirer learns its grant from the job result; only a parked waiter needs the message.
      if (runKey === self) continue;
      try {
        await outsideRepoLocks(() => engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: { lockGranted: true } }));
      } catch (err) {
        // The waiter's re-check timer re-acquires and finds the row held, so a lost publish only delays.
        console.warn(`[repo-lock] publish ${LOCK_GRANTED_MESSAGE} to ${runKey} failed: ${err}`);
      }
    }
  }
  if (grants.length === 0) return { grants, rows };
  return { grants, rows: await rowsFor(data, repo) };
}

/** Decode a `plan:<planKey>` lock run key to its plan key (null for any other run key). The ONE
 *  decoder of {@link lockRunKeyOf}'s plan spelling — the reconciler resolves plan liveness through it. */
export function planKeyOfLockRunKey(runKey: string): string | null {
  return runKey.startsWith(PLAN_RUN_KEY_PREFIX) ? runKey.slice(PLAN_RUN_KEY_PREFIX.length) : null;
}

/** The tracked base table + key that own a lock run key: a `plan:<planKey>` run is fenced on its
 *  `plans` row, every other run key on its `feature_runs` row (see {@link lockRunKeyOf}). */
function incarnationOwnerOf(runKey: string): { table: "plans" | "feature_runs"; keyColumn: string; key: string } {
  const planKey = planKeyOfLockRunKey(runKey);
  return planKey != null
    ? { table: "plans", keyColumn: "plan_key", key: planKey }
    : { table: "feature_runs", keyColumn: "feature_key", key: runKey };
}

/** Whether `processKey` is still the live incarnation of run `runKey` — a feature run (its
 *  `feature_runs` row), a PR run (its `pull_requests` row, issue #1316) or a plan-fanout run (its
 *  `plans` row, issue #1317). A run with no tracking row is not fenced (nor is an active plan whose key
 *  is not fenced); a terminal run, one re-seeded/handed to a different instance, or
 *  one whose key is not published yet (cleared mid-redispatch) is not live — an exact match is
 *  required, so a cancelled or superseded instance's delayed acquire can never create, requeue, or bind
 *  the lock. The new incarnation retries through its re-check timer (or the wake published once its key
 *  is bound). */
async function isLiveIncarnation(data: DataLayer, runKey: string, processKey: string): Promise<{ live: boolean; prRun: boolean }> {
  const owner = incarnationOwnerOf(runKey);
  if (owner.table === "plans") {
    const pv = trackingTargetFor("plans");
    const row = (
      await data
        .open()
        .query<{ process_key: string | null; derived_status: string }>(
          `SELECT "process_key", "${pv.statusColumn}" AS "derived_status" FROM "${pv.view}" WHERE "plan_key" = ?`,
          [owner.key],
        )
    )[0];
    // No `plans` row: fall back to the graph-step fence — a graph run key may itself start with `plan:`
    // (e.g. graph `plan:deploy` → `plan:deploy:n0:lock`), so a missing plan must not skip it (PR #1363 review).
    if (!row) return { live: await isLiveGraphIncarnation(data, runKey, processKey), prRun: false };
    if (!new Set(activeStatusesFor("plans")).has(row.derived_status)) return { live: false, prRun: false };
    // Exact match (PR #1504 review): a keyless ACTIVE plan may be a restart whose OLD instance's delayed
    // acquire is still in flight, so it is not accepted. The new incarnation's acquire is retried once
    // `startPlan` binds its key and wakes it (`wakeLockWaiter`), or on its re-check timer.
    return { live: row.process_key != null && String(row.process_key) === processKey, prRun: false };
  }
  for (const table of ["feature_runs", "pull_requests"] as const) {
    const v = trackingTargetFor(table);
    const keyCol = table === "feature_runs" ? "feature_key" : "pr_key";
    const rows = await data
      .open()
      .query<{ process_key: string | null; derived_status: string }>(
        `SELECT "process_key", "${v.statusColumn}" AS "derived_status" FROM "${v.view}" WHERE "${keyCol}" = ?`,
        [runKey],
      );
    const row = rows[0];
    if (!row) continue;
    const prRun = table === "pull_requests";
    if (!new Set(activeStatusesFor(table)).has(row.derived_status)) return { live: false, prRun };
    return { live: row.process_key != null && String(row.process_key) === processKey, prRun };
  }
  // No owner-table row: fall back to the graph-step fence (PR #1363 review).
  return { live: await isLiveGraphIncarnation(data, runKey, processKey), prRun: false };
}

/** Whether PR run `prKey` is still in flight (its tracked status is active). */
async function isPrRunLive(data: DataLayer, prKey: string): Promise<boolean> {
  const pv = trackingTargetFor("pull_requests");
  const rows = await data
    .open()
    .query<{ derived_status: string }>(`SELECT "${pv.statusColumn}" AS "derived_status" FROM "${pv.view}" WHERE "pr_key" = ?`, [prKey]);
  const row = rows[0];
  return !!row && new Set(activeStatusesFor("pull_requests")).has(row.derived_status);
}

/** The PR run a feature run handed its work to (`feature_runs.pr_key`), if any. */
async function childPrOf(data: DataLayer, featureKey: string): Promise<string | null> {
  const rows = await data.open().query<{ pr_key: string | null }>(`SELECT "pr_key" FROM "feature_runs" WHERE "feature_key" = ?`, [featureKey]);
  const k = rows[0]?.pr_key;
  return typeof k === "string" && k !== "" ? k : null;
}

/** Release the live locks of the feature runs that RETAIN their hold for PR run `prKey` (issue #1316
 *  review: the parent keeps its hold — and its mode — until its PR settles). Caller holds the repo
 *  mutex. `force` releases even while the PR still reads active (the cancel door, which has just
 *  terminated the PR's owning instance); otherwise only a settled (non-active) PR frees its parents, so a
 *  stale/superseded PR instance's release can never strip a live successor's cover. */
async function releaseRetainingParents(data: DataLayer, repo: string, prKey: string, force: boolean): Promise<number> {
  if (!parsePr(prKey)) return 0;
  if (!force && (await isPrRunLive(data, prKey))) return 0;
  const res = await data.open().exec(
    `UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "state" IN ('held','queued','${PARKED}') AND "run_key" != ?
       AND "run_key" IN (SELECT "feature_key" FROM "feature_runs" WHERE "pr_key" = ?)`,
    [repo, prKey, prKey],
  );
  return res.changed;
}

/** Whether PR run `prKey` lives in `repo` (issue #1364, human decision): a parent feature run's hold
 *  covers — and is retained for — its child PR ONLY in the PR's own repo. A cross-repository child PR
 *  locks its repo in its own right, and the parent keeps no hold anywhere else (handoff, park or
 *  reacquire), so two features handing PRs into each other's repos can never deadlock. */
export function prInRepo(prKey: string, repo: string): boolean {
  const pr = parsePr(prKey);
  return !!pr && normaliseRepo(pr.repo).toLowerCase() === normaliseRepo(repo).toLowerCase();
}

/** The graph-step leg of {@link isLiveIncarnation} (PR #1363 review): a delivery-graph agent step's
 *  node-qualified key (`<graphRunKey>:<element>:lock`) has no feature row, so it is fenced by its
 *  graph run instead. Not live when the graph run bound to `processKey` is no longer `running`, or when
 *  the graph run that owns this key is bound to a different (or no) instance — a cancelled/superseded
 *  original's in-flight acquire. A key no graph run claims stays unfenced, like a feature-less run. */
async function isLiveGraphIncarnation(data: DataLayer, runKey: string, processKey: string): Promise<boolean> {
  const db = data.open();
  // Read the DERIVED tracking status (like the feature-run fence): cancellation updates the tracking
  // projection, not the base `status`, so the base column still says `running` after a cancel.
  const gv = trackingTargetFor("delivery_graph_runs");
  const active = new Set(activeStatusesFor("delivery_graph_runs"));
  // Mismatch-aware (issue #1494 review): a flagged `running` row whose instance reads terminal while its
  // elements are still ACTIVE is live, so its steps can still acquire.
  const bound = await db.query<{ run_key: string; status: string; derived_status: string; engine_mismatch: string | null }>(
    `SELECT "run_key", "status", "${gv.statusColumn}" AS "derived_status", "engine_mismatch" FROM "${gv.view}" WHERE "process_key" = ?`,
    [processKey],
  );
  if (bound.some((r) => runKey.startsWith(`${r.run_key}:`))) return bound.some((r) => runKey.startsWith(`${r.run_key}:`) && active.has(effectiveDeliveryRunStatus(r)));
  const ownerKey = graphRunKeyOfLock(runKey);
  if (ownerKey === null) return true;
  const owners = await db.query<{ run_key: string }>(`SELECT "run_key" FROM "delivery_graph_runs" WHERE "run_key" = ?`, [ownerKey]);
  return owners.length === 0;
}

/** Engine keys are decimal integers minted in increasing order; null when `raw` is not one. */
function keyOf(raw: string | null): bigint | null {
  return raw != null && /^\d+$/.test(raw) ? BigInt(raw) : null;
}

/** Whether an acquire job `jobKey` may re-queue `runKey`'s PARKED row: true when the row is not
 *  parked or carries no fence (a pre-fence park), else only for a job key strictly newer than the
 *  parking release's. Fails closed: an unparseable/absent job key never passes a recorded fence. */
async function parkFenceAllows(data: DataLayer, repo: string, runKey: string, jobKey: string | null): Promise<boolean> {
  const rows = await data
    .open()
    .query<{ state: string; park_fence: string | null }>(
      `SELECT "state", "park_fence" FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ?`,
      [repo, runKey],
    );
  const row = rows[0];
  if (!row || row.state !== PARKED || row.park_fence == null) return true;
  const fence = keyOf(row.park_fence);
  const mine = keyOf(jobKey);
  return fence !== null && mine !== null && mine > fence;
}

/** Whether a parking release `jobKey` may park `runKey`'s row: true when no park was ever applied
 *  (no recorded fence), else only for a job key strictly newer than the last applied park's. Fails
 *  closed: an unparseable/absent key never passes a recorded fence. */
async function parkReplayAllows(data: DataLayer, repo: string, runKey: string, jobKey: string | null): Promise<boolean> {
  const rows = await data
    .open()
    .query<{ park_fence: string | null }>(`SELECT "park_fence" FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ?`, [repo, runKey]);
  const recorded = rows[0]?.park_fence ?? null;
  if (recorded == null) return true;
  const fence = keyOf(recorded);
  const mine = keyOf(jobKey);
  return fence !== null && mine !== null && mine > fence;
}

/** Mark a freshly (re)started feature run as lock-aware before it reaches `lock-acquire` (see
 *  {@link ADMITTED}). Idempotent and non-destructive: an existing row (a prior incarnation's hold or
 *  tombstone) is left alone — the new incarnation's fenced acquire takes it over. */
export async function admitRepoLock(data: DataLayer, input: { repo: string; runKey: string; now?: string }): Promise<void> {
  const ts = input.now ?? new Date().toISOString();
  const repo = normaliseRepo(input.repo);
  await withRepoLock(repo, async () => {
    await data
      .open()
      .exec(
        `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,'shared','${ADMITTED}',?,NULL,NULL) ON CONFLICT("repo","run_key") DO NOTHING`,
        [repo, input.runKey, ts],
      );
  }, "admit");
}

export interface AcquireResult {
  granted: boolean;
  mode: LockMode;
}

/**
 * Request (idempotently) a lock on `repo` for `runKey`, re-run the grant rule, and report whether the
 * run holds it now. A redelivered or re-checking acquire never queues twice and keeps its original
 * queue position; a run that already holds the lock is reported granted. A run left waiting is parked
 * as `waiting_lock` (guarded on its own incarnation's `processKey`, when given).
 */
export async function acquireRepoLock(
  data: DataLayer,
  engine: LockEngine | null,
  input: { repo: string; runKey: string; mode: LockMode; processKey?: string | null; jobKey?: string | null; now?: string },
): Promise<AcquireResult> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  // The repository-history scan runs OUTSIDE the mutex (issue #1338). A run that turns active between
  // this snapshot and the grant is no worse off than one that starts just after it: PR runs never
  // take the repo mutex to start, so the snapshot was never a fence against them.
  const tracked = await scanTrackedRuns(data, input.repo);
  return withRepoLock(input.repo, async () => {
    const db = data.open();
    const pk = input.processKey ?? null;
    // Cancellation/supersession fence, UNDER the repo mutex: a cancel records the terminal state
    // before it releases (operations/cancelInstance.ts), so an acquire that was waiting on the mutex
    // sees the terminated (or replaced) incarnation here and creates/requeues nothing for it.
    const incarnation = pk ? await isLiveIncarnation(data, input.runKey, pk) : { live: true, prRun: false };
    if (!incarnation.live) {
      return { granted: false, mode: input.mode };
    }
    // Only a run with a `pull_requests` row is a PR run (feature keys share the `owner/repo#N` shape).
    const isPrRun = incarnation.prRun;
    // Park fence: a PARKED row may only be re-queued by an acquire job minted AFTER the parking release
    // (the post-wait resume). A delayed duplicate of a pre-park acquire carries the same process key
    // but an older job key, so it must not regrant the lock during the prerequisite wait.
    const parkOk = await parkFenceAllows(data, input.repo, input.runKey, input.jobKey ?? null);
    await db.exec(
      `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,?,'queued',?,NULL,?)
       ON CONFLICT("repo","run_key") DO UPDATE SET "mode" = excluded."mode", "state" = 'queued',
         "requested_at" = excluded."requested_at", "granted_at" = NULL,
         -- The park fence belongs to the incarnation that parked: engine keys can rewind across a
         -- reset, so a takeover by a DIFFERENT process must not inherit it (it would reject the new
         -- owner's own parking release). A same-incarnation resume keeps it.
         "park_fence" = CASE WHEN "repo_locks"."process_key" IS NOT NULL AND excluded."process_key" IS NOT NULL
           AND "repo_locks"."process_key" != excluded."process_key" THEN NULL ELSE "repo_locks"."park_fence" END,
         "process_key" = excluded."process_key"
       WHERE "repo_locks"."state" = '${ADMITTED}'
          -- A released row is FINAL for its bound incarnation: a delayed duplicate acquire from the same
          -- process must not revive it (e.g. while that run waits on an operator after lock-release-blocked).
          -- Only an unbound (pre-173) row, an unfenced acquire, or a NEW incarnation (below) may requeue it.
          OR ("repo_locks"."state" = '${RELEASED}' AND ("repo_locks"."process_key" IS NULL OR excluded."process_key" IS NULL))
          -- A PARKED feature row (issue #1384) is a deliberate, resumable release: its own incarnation (or an
          -- unfenced acquire) past the park fence re-queues it. A parked PR-run hold is revived only by reacquireParkedPrRunLock.
          OR ("repo_locks"."state" = '${PARKED}' AND ("repo_locks"."process_key" IS NULL OR excluded."process_key" IS NULL OR "repo_locks"."process_key" = excluded."process_key") AND ?)
          OR (excluded."process_key" IS NOT NULL AND "repo_locks"."process_key" IS NOT NULL AND "repo_locks"."process_key" != excluded."process_key"
              AND NOT (? AND "repo_locks"."state" IN ('held','queued')))`,
      [input.repo, input.runKey, input.mode, ts, pk, parkOk && !isPrRun ? 1 : 0, isPrRun ? 1 : 0],
    );
    // A PR run's live hold FOLLOWS the run across its instances (issue #1316 review): the
    // merge→convergence continuations (`pr.reconverge`, `handoffWaitingMergeToConvergence`) start a new
    // convergence instance for the SAME run. The fence above proved this instance is the PR's current
    // owner, so it adopts the held/queued row in place — keeping its state and FIFO position — instead
    // of requeueing behind (and being overtaken by) an exclusive waiter.
    if (pk && isPrRun) {
      await db.exec(`UPDATE "repo_locks" SET "process_key" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" IN ('held','queued')`, [
        pk,
        input.repo,
        input.runKey,
      ]);
    }
    // A pre-173 row (no owner yet) is adopted by its first fenced acquire.
    if (pk) {
      await db.exec(`UPDATE "repo_locks" SET "process_key" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "process_key" IS NULL`, [
        pk,
        input.repo,
        input.runKey,
      ]);
    }
    const { rows } = await regrant(data, engine, input.repo, ts, tracked, input.runKey);
    const mine = rows.find((r) => r.run_key === input.runKey);
    const granted = mine?.state === "held";
    // Only a genuinely QUEUED request is a repo-lock wait: a fenced replay that left the row PARKED (or a
    // stray acquire on a final-RELEASED row) queued nothing, so it must not flip the run to waiting_lock.
    if (mine?.state === "queued") {
      const guard = input.processKey ? ` AND "process_key" = ?` : "";
      await db.exec(
        `UPDATE "feature_runs" SET "status" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "status" IN ('running', ?)${guard}`,
        [WAITING_LOCK_STATUS, ts, input.runKey, WAITING_LOCK_STATUS, ...(input.processKey ? [input.processKey] : [])],
      );
    }
    return { granted, mode: lockModeOf(mine?.mode ?? input.mode) };
  }, "acquire");
}

/** The current owning incarnation of a tracked run, used to FENCE an operator-override tombstone
 *  (issue #1320 review): an unbound (NULL) released row is requeued by any acquire, so a redelivered
 *  `lock.acquire` from the same instance would revive it and undo the override. Bound to the owner, the
 *  tombstone is final for that incarnation while a NEW incarnation can still acquire normally. */
async function ownerIncarnation(data: DataLayer, runKey: string): Promise<string | null> {
  // A TARGETED read, made UNDER the repo mutex by every caller (issue #1320 review): a `tracked` snapshot
  // scanned before the mutex can be overtaken by a PR handoff, binding the tombstone to the PREVIOUS
  // owner — whose successor's next acquire would then requeue the row and undo the override.
  const db = data.open();
  const pr = (await db.query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [runKey]))[0];
  if (pr) return pr.process_key == null ? null : String(pr.process_key);
  const f = (await db.query<{ process_key: string | null }>(`SELECT "process_key" FROM "feature_runs" WHERE "feature_key" = ?`, [runKey]))[0];
  return f?.process_key == null ? null : String(f.process_key);
}

/** Release (idempotently) `runKey`'s lock on `repo` and grant whoever is next. Returns the run keys granted.
 *
 *  `retainWhileChildPrLive` (the feature run's own `lock-release`, issue #1316 review): a feature run
 *  whose PR run is still in flight RETAINS its hold — and its mode — until that PR settles, so an
 *  exclusive feature's PR never loses exclusive protection. The PR's terminal release (below) frees it.
 *  Releasing a PR run (`runKey` a PR key) also frees any parent hold retained for it once the PR has
 *  settled. */
export async function releaseRepoLock(
  data: DataLayer,
  engine: LockEngine | null,
  input: {
    repo: string;
    runKey: string;
    processKey?: string | null;
    park?: boolean;
    jobKey?: string | null;
    now?: string;
    retainWhileChildPrLive?: boolean;
    fencePrOwner?: boolean;
    onlyIfPrSettled?: boolean;
    releaseImplicit?: boolean;
  },
): Promise<{ released: boolean; granted: string[]; retained?: boolean }> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  const tracked = await scanTrackedRunsFresh(data, input.repo); // outside the mutex (issue #1338)
  return withRepoLock(input.repo, async () => {
    // PR-owner fence, UNDER the mutex (issue #1316 review): a PR run's lock follows the RUN, so once a
    // successor instance owns the PR its (possibly not yet adopted) hold must survive the predecessor's
    // cancel — a check made before the mutex can be overtaken by the successor's publish.
    if (input.fencePrOwner && input.processKey) {
      const owner = (await data.open().query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [input.runKey]))[0];
      if (owner && owner.process_key != null && String(owner.process_key) !== input.processKey) return { released: false, granted: [] };
    }
    // Settled fence, UNDER the mutex (issue #1364 review): a sweep that read the PR as settled before the
    // mutex must not free a lock (own row or retained parent cover) a resubmitted, now-live successor holds.
    if (input.onlyIfPrSettled && (await isPrRunLive(data, input.runKey))) return { released: false, granted: [] };
    if (input.retainWhileChildPrLive) {
      const child = await childPrOf(data, input.runKey);
      if (child && child !== input.runKey && prInRepo(child, input.repo) && (await isPrRunLive(data, child))) return { released: false, granted: [], retained: true };
    }
    // Incarnation fence: a release that names its process only clears a row it owns (or an unbound
    // one), so a superseded instance's late release never frees its replacement's lock.
    const pk = input.processKey ?? null;
    const guard = pk ? ` AND ("process_key" IS NULL OR "process_key" = ?)` : "";
    // A park only parks a LIVE row (never revives a final release); a final release also finalises a parked one.
    const target = input.park ? PARKED : RELEASED;
    const from = input.park ? `"state" IN ('held','queued')` : `"state" != '${RELEASED}'`;
    // A park stamps the parking job's key as the fence only its later resume acquire can pass.
    const fence = input.park ? `, "park_fence" = ?` : "";
    // Replay fence for the park itself: once a park has been applied, only a STRICTLY newer parking job
    // may park the row again. A delayed duplicate (or an older/keyless/garbled) park release must never
    // re-park the hold its own post-wait resume re-acquired, or regrant would admit conflicting work.
    if (input.park && !(await parkReplayAllows(data, input.repo, input.runKey, input.jobKey ?? null))) {
      return { released: false, granted: [] };
    }
    // Operator override (issue #1320 review): an unfenced operator release also BINDS the row to the
    // run's current owning incarnation, so a NULL- or predecessor-bound row becomes a final tombstone for
    // that owner — its next (or redelivered) acquire cannot requeue it and undo the override.
    const owner = input.releaseImplicit && !pk ? await ownerIncarnation(data, input.runKey) : null;
    const bind = owner ? `, "process_key" = ?` : "";
    const res = await data.open().exec(
      `UPDATE "repo_locks" SET "state" = '${target}'${fence}${bind} WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND ${from}${guard}`,
      [...(input.park ? [input.jobKey ?? null] : []), ...(owner ? [owner] : []), input.repo, input.runKey, ...(pk ? [pk] : [])],
    );
    // Operator override (issue #1320): an implicit (legacy) holder has no row to release. Record a
    // released tombstone for it — a row marks the run lock-aware, so it stops counting as a holder —
    // but only when it really is an implicit holder of this repo right now.
    let tombstoned = 0;
    if (input.releaseImplicit && res.changed === 0 && implicitHoldersFrom(await rowsFor(data, input.repo), tracked).includes(input.runKey)) {
      const ins = await data
        .open()
        .exec(
          `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,'shared','${RELEASED}',?,NULL,?) ON CONFLICT("repo","run_key") DO NOTHING`,
          [input.repo, input.runKey, ts, await ownerIncarnation(data, input.runKey)],
        );
      tombstoned = ins.changed;
    }
    const parents = await releaseRetainingParents(data, input.repo, input.runKey, false);
    // Operator override (issue #1320 review): releasing a feature hold that covers a still-live child PR
    // would turn that row-less child into an implicit shared holder, so an exclusive waiter stays blocked
    // even though the release "succeeded". Tombstone every covered child that would surface as implicit.
    if (input.releaseImplicit && res.changed + parents > 0) {
      const covered = new Set(tracked.prOwners.filter((o) => o.feature_key === input.runKey).map((o) => o.pr_key));
      const nowImplicit = implicitHoldersFrom(await rowsFor(data, input.repo), tracked).filter((k) => covered.has(k));
      for (const child of nowImplicit) {
        const ins = await data
          .open()
          .exec(
            `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,'shared','${RELEASED}',?,NULL,?) ON CONFLICT("repo","run_key") DO NOTHING`,
            [input.repo, child, ts, await ownerIncarnation(data, child)],
          );
        tombstoned += ins.changed;
      }
    }
    const { grants: granted } = await regrant(data, engine, input.repo, ts, tracked);
    return { released: res.changed + parents + tombstoned > 0, granted };
  }, "release");
}

/**
 * Release every lock held or queued by the run behind `processKey` (a feature run's `feature_key`, or a
 * PR run's `pr_key`) — the `nwf cancel` path, so a terminated instance never leaks its lock.
 */
export async function releaseRepoLocksForProcess(data: DataLayer, engine: LockEngine | null, processKey: string): Promise<number> {
  const db = data.open();
  const featureOwners = (await db.query<{ k: string }>(`SELECT "feature_key" AS k FROM "feature_runs" WHERE "process_key" = ?`, [processKey])).map((r) => r.k);
  const prOwners = (await db.query<{ k: string; repo: string }>(`SELECT "pr_key" AS k, "repo" FROM "pull_requests" WHERE "process_key" = ?`, [processKey])).map((r) => r);
  let released = 0;
  // A bound lock is found directly by its owning incarnation, so a redispatch that cleared/replaced
  // the run's `process_key` before this cancel ran can never strand the cancelled process's lock.
  // EXCEPT a PR run's lock, which follows the RUN across its instances (issue #1316 review): a row still
  // bound to a predecessor instance whose PR is now owned by a DIFFERENT instance belongs to that
  // successor — cancelling the retired predecessor must not free it.
  // The ownership check runs UNDER the repo mutex (`fencePrOwner`), so a successor published between
  // this read and the release keeps its hold.
  const bound = await db.query<{ repo: string; run_key: string }>(
    `SELECT l."repo", l."run_key" FROM "repo_locks" l WHERE l."process_key" = ? AND l."state" != '${RELEASED}'`,
    [processKey],
  );
  for (const { repo, run_key } of bound) {
    // `retainWhileChildPrLive`: cancelling a feature run whose PR was already handed to its own (still
    // live) convergence instance must NOT free the parent hold that covers that PR (issue #1316 review) —
    // the PR acquired through `coveringRunFor` and has no row of its own. The hold is released when the
    // PR settles (`releaseRetainingParents`). A PR run key has no child, so this is a no-op for it.
    if ((await releaseRepoLock(data, engine, { repo, runKey: run_key, processKey, fencePrOwner: true, retainWhileChildPrLive: true })).released) released++;
  }
  // The aggregate owner lookup covers unbound (legacy/admitted) rows of a feature run.
  for (const runKey of featureOwners) {
    const held = await db.query<{ repo: string }>(`SELECT "repo" FROM "repo_locks" WHERE "run_key" = ? AND "state" != '${RELEASED}' AND "process_key" IS NULL`, [runKey]);
    for (const { repo } of held) {
      if ((await releaseRepoLock(data, engine, { repo, runKey, processKey, retainWhileChildPrLive: true })).released) released++;
    }
  }
  // The instance that OWNS a PR run owns that run's lock whatever instance the row is still bound to
  // (issue #1316 review): `startMerge` publishes the merge instance as owner BEFORE rebinding, so a
  // cancel in that gap (or after a failed rebind) must still find the row. Plus any parent hold a
  // feature run retains for this PR — the PR run is being terminated, so its cover goes too.
  for (const { k: prKey, repo } of prOwners) {
    const r = normaliseRepo(repo);
    const tracked = await scanTrackedRunsFresh(data, r); // outside the mutex (issue #1338)
    const n = await withRepoLock(r, async () => {
      // Re-fence ownership UNDER the mutex: a successor may have been published (and adopted the row)
      // between the owner read above and here — its live hold and parent cover must survive.
      const cur = await db.query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]);
      if (String(cur[0]?.process_key ?? "") !== processKey) return 0;
      const own = await db.exec(`UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'`, [r, prKey]);
      const parents = await releaseRetainingParents(data, r, prKey, true);
      await regrant(data, engine, r, new Date().toISOString(), tracked);
      return own.changed + parents;
    }, "release-for-process");
    released += n;
  }
  return released;
}

/**
 * The locks still live (not released) for the run behind `processKey`: rows bound to the incarnation
 * (bar a PR row that followed its run to a successor instance), unbound rows of its owning feature run,
 * every row of a PR run it owns, and parent holds retained for that PR. The cancel door reads this AFTER
 * releasing so it reports success only once the release is confirmed (PR #1330 review).
 */
export async function liveRepoLocksForProcess(data: DataLayer, processKey: string): Promise<number> {
  const db = data.open();
  const rows = await db.query<{ run_key: string; repo: string }>(
    `SELECT l."run_key", l."repo" FROM "repo_locks" l WHERE l."state" != '${RELEASED}' AND (
        (l."process_key" = ? AND NOT EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = l."run_key" AND p."process_key" IS NOT NULL AND p."process_key" != ?))
     OR (l."process_key" IS NULL AND l."run_key" IN (SELECT "feature_key" FROM "feature_runs" WHERE "process_key" = ?))
     OR l."run_key" IN (SELECT "pr_key" FROM "pull_requests" WHERE "process_key" = ?))`,
    [processKey, processKey, processKey, processKey],
  );
  // Parent holds retained for a PR this process owns count ONLY in the PR's own repo — the same scope
  // the release path frees (`releaseRetainingParents` runs per PR repo). A feature's hold in another
  // repo (e.g. its issue repo) is untouched by this cancel and is not this process's leak.
  const parents = await db.query<{ run_key: string; repo: string; pr_key: string }>(
    `SELECT l."run_key", l."repo", f."pr_key" FROM "repo_locks" l JOIN "feature_runs" f ON f."feature_key" = l."run_key"
       JOIN "pull_requests" p ON p."pr_key" = f."pr_key" WHERE l."state" != '${RELEASED}' AND p."process_key" = ?`,
    [processKey],
  );
  const seen = new Set(rows.map((r) => `${r.run_key}\u0000${r.repo}`));
  for (const pr of parents) {
    if (!prInRepo(pr.pr_key, pr.repo) || seen.has(`${pr.run_key}\u0000${pr.repo}`)) continue;
    seen.add(`${pr.run_key}\u0000${pr.repo}`);
    rows.push({ run_key: pr.run_key, repo: pr.repo });
  }
  // A parent hold deliberately RETAINED for a still-live child PR run owned by ANOTHER instance is not a
  // leak of this process (issue #1316 review): it now covers that PR and is freed when the PR settles.
  let n = 0;
  for (const { run_key, repo } of rows) {
    const child = await childPrOf(data, run_key);
    if (child && child !== run_key && prInRepo(child, repo) && (await isPrRunLive(data, child))) {
      const owner = (await db.query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [child]))[0];
      if (owner?.process_key != null && String(owner.process_key) !== processKey) continue;
    }
    n++;
  }
  return n;
}

/** Release (and confirm) every live repo lock of a delivery graph RUN, keyed by its node-qualified lock
 *  run-key prefix (`<graphRunKey>:`) rather than by an engine instance (PR #1363 review). Cleanup thus
 *  never depends on rediscovering the (possibly already-terminated) instance that took the lock, so a
 *  release left unconfirmed by an earlier pass is still found and retried. Only safe while no live
 *  incarnation of the run exists (retiring/relaunching a claim, or after the run ended). */
export async function releaseGraphRunLocksConfirmed(
  data: DataLayer,
  engine: LockEngine | null,
  graphRunKey: string,
  attempts = 3,
  processKey?: string,
): Promise<{ confirmed: boolean; error?: string }> {
  const live = async () =>
    (
      await data.open().query<{ repo: string; run_key: string; process_key: string | null }>(
        `SELECT "repo", "run_key", "process_key" FROM "repo_locks" WHERE "state" != '${RELEASED}' AND "state" != '${ADMITTED}'`,
        [],
      )
    ).filter(
      (row) =>
        isGraphNodeLockKey(graphRunKey, row.run_key) &&
        (processKey === undefined || row.process_key === null || row.process_key === processKey),
    );
  let error: string | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      for (const row of await live()) await releaseRepoLock(data, engine, { repo: row.repo, runKey: row.run_key, processKey: row.process_key });
      if ((await live()).length === 0) return { confirmed: true };
      error = "repo locks still held after release";
    } catch (err) {
      error = String(err);
    }
  }
  return { confirmed: false, ...(error !== undefined ? { error } : {}) };
}

/** True iff `lockRunKey` is exactly a node-qualified lock key `<graphRunKey>:<element>:lock` of THIS
 *  graph. BPMN element ids are NCNames (no `:`), so a key of another graph whose run key merely starts
 *  with `<graphRunKey>:` (e.g. `deploy:child:n0:lock` vs graph `deploy`) never matches. Compared in JS
 *  so no SQL/JS string-length unit mismatch (UTF-16 vs code points) can hide a row. */
/** The ONE owner derivation for a node-qualified graph-step lock key (`<graphRunKey>:<element>:lock`,
 *  element colon-free): the owning graph run key, or null when the key is not of that shape. Lets the
 *  sweep and the fence look owners up by exact key instead of scanning every historical run. */
export function graphRunKeyOfLock(lockRunKey: string): string | null {
  const suffix = ":lock";
  if (!lockRunKey.endsWith(suffix)) return null;
  const head = lockRunKey.slice(0, lockRunKey.length - suffix.length);
  const cut = head.lastIndexOf(":");
  if (cut <= 0 || cut === head.length - 1) return null;
  const owner = head.slice(0, cut);
  return isGraphNodeLockKey(owner, lockRunKey) ? owner : null;
}

export function isGraphNodeLockKey(graphRunKey: string, lockRunKey: string): boolean {
  const prefix = `${graphRunKey}:`;
  const suffix = ":lock";
  if (!lockRunKey.startsWith(prefix) || !lockRunKey.endsWith(suffix)) return false;
  const element = lockRunKey.slice(prefix.length, lockRunKey.length - suffix.length);
  return element.length > 0 && !element.includes(":");
}

/** Release the run's locks, retrying transient failures, and confirm none remain. True once confirmed. */
export async function releaseRepoLocksConfirmed(
  data: DataLayer,
  engine: LockEngine | null,
  processKey: string,
  attempts = 3,
): Promise<{ confirmed: boolean; error?: string }> {
  let error: string | undefined;
  for (let i = 0; i < attempts; i++) {
    try {
      await releaseRepoLocksForProcess(data, engine, processKey);
      if ((await liveRepoLocksForProcess(data, processKey)) === 0) return { confirmed: true };
      error = "repo locks still held after release";
    } catch (err) {
      error = String(err);
    }
  }
  return { confirmed: false, ...(error !== undefined ? { error } : {}) };
}

// ── Lock-row identity moves and the reconciler's release (issue #1319) ──────────────────────────────

/** The transaction handle `data.open().tx` passes its callback. */
type LockTx = Parameters<Parameters<ReturnType<DataLayer["open"]>["tx"]>[0]>[0];

export interface LockRowShape {
  repo: string;
  mode: string;
  state: string;
  requested_at: string;
  granted_at: string | null;
  process_key: string | null;
  rev: number;
}

const str = (v: unknown): string | null => (v == null ? null : String(v));

function minOf(vals: readonly (string | null)[]): string | null {
  const present = vals.filter((v): v is string => v != null);
  return present.length === 0 ? null : present.reduce((a, b) => (b < a ? b : a));
}

/** Merge colliding LIVE lock rows into the strongest single hold (exported for tests). */
export function coalesceLockRows(rows: readonly Omit<LockRowShape, "repo" | "rev">[]): Omit<LockRowShape, "repo" | "rev"> {
  const held = rows.filter((r) => r.state === "held");
  const isHeld = held.length > 0;
  return {
    // Mode comes from the GRANTED rows when any is held: a queued exclusive request must never be
    // promoted into a held exclusive lock that was never granted (it would break mutual exclusion).
    mode: (isHeld ? held : rows).some((r) => r.mode === "exclusive") ? "exclusive" : "shared",
    state: isHeld ? "held" : "queued",
    requested_at: minOf(rows.map((r) => r.requested_at)) ?? "",
    granted_at: isHeld ? minOf(held.map((r) => r.granted_at)) : null,
    process_key: minOf((isHeld ? held : rows).map((r) => r.process_key)),
  };
}

/** Rebind every LIVE (held/queued) lock row keyed by any of `fromKeys` onto `toKey` (a run's stable
 *  identity across a merge handoff, restart or reopen). Colliding live rows on one repo coalesce into
 *  the strongest hold ({@link coalesceLockRows}); the source rows are kept as `released` tombstones
 *  (never deleted), and admitted/released rows are never promoted into a live hold. */
export async function rebindRepoLocks(
  data: DataLayer,
  fromKeys: string | readonly string[],
  toKey: string,
  successorProcessKey?: string | null,
): Promise<void> {
  await serialTx(data.open(), (q) => rebindRepoLocksIn(q, fromKeys, toKey, successorProcessKey));
}

/** {@link rebindRepoLocks} inside a caller's transaction (atomic with the write that replaces the key).
 *  The lock's incarnation binding (`process_key`) moves WITH ownership: the rebound hold is bound to
 *  `successorProcessKey` when given, else to the target row's own binding (or unbound) — NEVER to a
 *  source's process key, so a late cancel of the replaced instance cannot release the successor's lock. */
export async function rebindRepoLocksIn(
  q: LockTx,
  fromKeys: string | readonly string[],
  toKey: string,
  successorProcessKey?: string | null,
): Promise<void> {
  const sources = [...new Set(typeof fromKeys === "string" ? [fromKeys] : fromKeys)].filter((k) => k && k !== toKey);
  if (!toKey || sources.length === 0) return;
  const keys = [toKey, ...sources];
  const rows = await q.query(
    `SELECT "repo","run_key","mode","state","requested_at","granted_at","process_key","rev" FROM "repo_locks" WHERE "run_key" IN (${keys.map(() => "?").join(",")})`,
    keys,
  );
  const byRepo = new Map<
    string,
    { spelling: string | null; live: LockRowShape[]; liveRows: { repo: string; runKey: string }[]; rev: number; ownBinding: string | null }
  >();
  for (const r of rows) {
    const repo = String(r.repo);
    const runKey = String(r.run_key);
    const g = byRepo.get(normaliseRepo(repo)) ?? { spelling: null, live: [], liveRows: [], rev: 0, ownBinding: null };
    // Prefer the target run's existing spelling so its row is updated in place.
    if (runKey === toKey) g.spelling = repo;
    const row: LockRowShape = {
      repo,
      mode: String(r.mode),
      state: String(r.state),
      requested_at: String(r.requested_at),
      granted_at: str(r.granted_at),
      process_key: str(r.process_key),
      rev: Number(r.rev ?? 0) || 0,
    };
    g.rev = Math.max(g.rev, row.rev);
    if (isLive(row.state)) {
      if (runKey === toKey && row.process_key != null) g.ownBinding = row.process_key;
      g.live.push(row);
      g.liveRows.push({ repo, runKey });
    }
    byRepo.set(normaliseRepo(repo), g);
  }
  for (const g of byRepo.values()) {
    if (!g.live.some((_, i) => g.liveRows[i]?.runKey !== toKey)) {
      // No live source row: the target already owns the hold. Still move its incarnation binding to the
      // successor, so a delayed cancel of the replaced instance cannot release the successor's lock.
      if (successorProcessKey !== undefined && g.live.some((r) => r.process_key !== successorProcessKey)) {
        await q.exec(
          `UPDATE "repo_locks" SET "process_key" = ?, "rev" = ? WHERE "run_key" = ? AND "state" IN ('held','queued') AND "repo" IN (${g.liveRows.map(() => "?").join(",")})`,
          [successorProcessKey, g.rev + 1, toKey, ...g.liveRows.map((r) => r.repo)],
        );
      }
      continue;
    }
    const m = coalesceLockRows(g.live);
    const repo = g.spelling ?? g.live[0]?.repo ?? "";
    // A fresh incarnation: any reconciler observation taken before this rebind no longer matches.
    const rev = g.rev + 1;
    for (const lr of g.liveRows) {
      if (lr.runKey === toKey && lr.repo === repo) continue;
      await q.exec(`UPDATE "repo_locks" SET "state" = '${RELEASED}', "rev" = ? WHERE "repo" = ? AND "run_key" = ?`, [rev, lr.repo, lr.runKey]);
    }
    await q.exec(
      `INSERT INTO "repo_locks"("repo","run_key","mode","state","requested_at","granted_at","process_key","rev") VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT("repo","run_key") DO UPDATE SET "mode" = excluded."mode", "state" = excluded."state", "requested_at" = excluded."requested_at",
         "granted_at" = excluded."granted_at", "process_key" = excluded."process_key", "rev" = excluded."rev"`,
      [repo, toKey, m.mode, m.state, m.requested_at, m.granted_at, successorProcessKey !== undefined ? successorProcessKey : g.ownBinding, rev],
    );
  }
}

/** Tombstone every live/admitted lock row keyed by a key a restart is about to replace (the run is
 *  terminal, so its old lock could never be released by liveness once the tracked key moves on). */
export async function releaseRepoLocksOf(data: DataLayer, keys: string | null | undefined | readonly (string | null | undefined)[]): Promise<void> {
  const ids = [...new Set((Array.isArray(keys) ? keys : [keys]).filter((k): k is string => !!k))];
  if (ids.length === 0) return;
  await serialTx(data.open(), (q) =>
      q.exec(`UPDATE "repo_locks" SET "state" = '${RELEASED}', "rev" = COALESCE("rev", 0) + 1 WHERE "state" != '${RELEASED}' AND "run_key" IN (${ids.map(() => "?").join(",")})`, ids),
    );
}

/** A live lock row as the reconciler observes it. */
export interface ObservedLockRow {
  repo: string;
  runKey: string;
  mode: LockMode;
  state: "held" | "queued";
  requestedAt: string;
  rev: number;
}

/** The LIVE (held/queued) rows of every repo — admitted and released rows are never waiters. */
export async function liveRepoLockRows(data: DataLayer): Promise<ObservedLockRow[]> {
  const rows = await data.open().query<RepoLockRow & { rev: number }>(`SELECT * FROM "repo_locks" WHERE "state" IN ('held','queued')`, []);
  return rows.map((r) => ({
    repo: r.repo,
    runKey: r.run_key,
    mode: lockModeOf(r.mode),
    state: r.state === "held" ? "held" : "queued",
    requestedAt: r.requested_at,
    rev: Number(r.rev ?? 0) || 0,
  }));
}

/** Tombstone the OBSERVED live row only (a CAS on its state, mode, request and incarnation): a no-op
 *  when the row moved since it was read, so a stale terminal observation never frees a live lock. */
export async function releaseObservedRepoLock(data: DataLayer, row: ObservedLockRow): Promise<boolean> {
  const r = await data
    .open()
    .exec(
      `UPDATE "repo_locks" SET "state" = '${RELEASED}', "rev" = "rev" + 1 WHERE "repo" = ? AND "run_key" = ? AND "mode" = ? AND "state" = ? AND "requested_at" = ? AND "rev" = ?`,
      [row.repo, row.runKey, row.mode, row.state, row.requestedAt, row.rev],
    );
  return r.changed > 0;
}

// ── In-process reconciliation fence (PR #1331 review) ───────────────────────────────────────────────
// A reopen moves a run's identity through several writes; between them the read model can still report
// the run `ended`. A fenced key is never released by the reconciler, a fenced repo is never granted in,
// and entering the fence bumps the incarnation of every row under the keys so a release planned from an
// observation taken BEFORE the fence fails its CAS.
const fenced = new Map<string, number>();
const fencedRepos = new Map<string, number>();
let fenceSeq = 0;
const repoFenceEntered = new Map<string, number>();

/** The current fence-entry sequence; capture it before reading a snapshot. */
export function lockFenceSeq(): number {
  return fenceSeq;
}

/** Is a {@link withLockFence} open on `repo` right now? */
export function isRepoLockFenced(repo: string): boolean {
  return (fencedRepos.get(normaliseRepo(repo)) ?? 0) > 0;
}

/** Has `repo` been fenced since sequence `since` (open now, or entered — and maybe left — after it)? */
export function repoFencedSince(repo: string, since: number): boolean {
  return isRepoLockFenced(repo) || (repoFenceEntered.get(normaliseRepo(repo)) ?? 0) > since;
}

/** Is `runKey` inside a {@link withLockFence} right now? */
export function isLockFenced(runKey: string): boolean {
  return (fenced.get(runKey) ?? 0) > 0;
}

function inc(m: Map<string, number>, k: string): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}
function dec(m: Map<string, number>, k: string): void {
  const n = (m.get(k) ?? 1) - 1;
  if (n <= 0) m.delete(k);
  else m.set(k, n);
}

/** Run `fn` with `keys` fenced from lock reconciliation (see {@link isLockFenced}). */
export async function withLockFence<T>(
  data: DataLayer,
  repo: string | null,
  keys: readonly (string | null | undefined)[],
  fn: () => Promise<T>,
): Promise<T> {
  const ids = [...new Set(keys.filter((k): k is string => !!k))];
  for (const k of ids) inc(fenced, k);
  const repoKey = repo ? normaliseRepo(repo) : null;
  if (repoKey) {
    inc(fencedRepos, repoKey);
    repoFenceEntered.set(repoKey, ++fenceSeq);
  }
  try {
    if (ids.length > 0) {
      await serialTx(data.open(), (q) => q.exec(`UPDATE "repo_locks" SET "rev" = COALESCE("rev", 0) + 1 WHERE "run_key" IN (${ids.map(() => "?").join(",")})`, ids));
    }
    return await fn();
  } finally {
    for (const k of ids) dec(fenced, k);
    if (repoKey) dec(fencedRepos, repoKey);
  }
}

/**
 * The live lock that already covers PR run `prKey` on behalf of its owning feature run (issue #1316):
 * a feature run with `converge` hands its PR to the convergence loop while it still HOLDS its repo lock
 * (released only after its converge cell). The PR run is that feature run's own handoff — it must not
 * queue a second request, or an exclusive feature run would deadlock waiting on its own child. Returns
 * the owning run key, or null when the PR run must lock in its own right.
 */
export async function coveringRunFor(data: DataLayer, repo: string, prKey: string): Promise<string | null> {
  return (await coveringLockFor(data, repo, prKey))?.runKey ?? null;
}

/** {@link coveringRunFor} with the covering lock's state. A cover is either the owning feature run
 *  (`feature_runs.pr_key`) or the owning plan-fanout run (`plan:<planKey>` via `plan_tasks.pr_key` /
 *  `draft_pr_key`, issue #1529): a plan slice must not queue behind an exclusive run that is itself
 *  queued behind the plan's shared hold while the plan waits for that slice to merge.  a QUEUED parent protects nothing yet, so a
 *  grant must wait until it is held (issue #1364 review). A held cover is preferred over a queued one. */
async function coveringLockFor(data: DataLayer, repo: string, prKey: string): Promise<{ runKey: string; held: boolean; mode: string } | null> {
  const rows = await data
    .open()
    .query<{ run_key: string; state: string; mode: string }>(
      `SELECT l."run_key", l."state", l."mode" FROM "repo_locks" l
        WHERE l."repo" = ? COLLATE NOCASE AND l."state" IN ('held','queued') AND l."run_key" != ?
          AND (l."run_key" IN (SELECT "feature_key" FROM "feature_runs" WHERE "pr_key" = ?)
            OR l."run_key" IN (SELECT '${PLAN_RUN_KEY_PREFIX}' || "plan_key" FROM "plan_tasks" WHERE "pr_key" = ? OR "draft_pr_key" = ?))
        ORDER BY CASE l."state" WHEN 'held' THEN 0 ELSE 1 END`,
      [normaliseRepo(repo), prKey, prKey, prKey, prKey],
    );
  const row = rows[0];
  return row ? { runKey: row.run_key, held: row.state === "held", mode: row.mode } : null;
}

/** Grant PR run `prKey`'s OWN queued row IN PLACE when a HELD cover (feature or plan parent) at least
 *  as strong already protects it (issue #1529 review): a request queued before the cover was recognised
 *  would otherwise sit behind an exclusive waiter that is itself waiting for the parent — a deadlock on
 *  merge reacquisition. The row is granted, never released: the slice keeps its own protection when the
 *  parent's hold ends first (plan completion/cancellation while the slice still converges), so a queued
 *  exclusive run is never granted alongside it. The parent is never parked or released here; an exclusive
 *  own row under a merely shared cover is kept queued. Caller holds the repo mutex. */
async function grantRowRedundantUnderCover(
  data: DataLayer,
  repo: string,
  prKey: string,
  processKey: string | null = null,
  requestedMode: LockMode | null = null,
): Promise<boolean> {
  const cover = await coveringLockFor(data, repo, prKey);
  if (!cover?.held) return false;
  // A requested exclusive mode is never satisfied by a merely shared cover (issue #1529 review).
  const coverTooWeak = requestedMode === "exclusive" && cover.mode !== "exclusive";
  const db = data.open();
  if (processKey) await adoptOwnRowForVerifiedOwner(db, repo, prKey, processKey, requestedMode);
  const own = (await liveRowsForKeys(data, repo, new Set([prKey])))[0];
  // A ROWLESS slice granted under a PLAN cover gets its own held shared row (issue #1529 review): the plan
  // is never parked for one slice, so without a row a slice entering a dependency wait has nothing to
  // park and, once the plan's hold ends, counts as a legacy holder blocking the exclusive waiter. A
  // feature parent's handoff stays rowless (its parent hold is parked with it).
  // The row keeps the REQUESTED mode; an exclusive request under a shared cover is recorded queued
  // (not granted) so it is never run alongside unrelated shared holders.
  if (!own && processKey && cover.runKey.startsWith(PLAN_RUN_KEY_PREFIX)) {
    const ts = new Date().toISOString();
    const mode: LockMode = requestedMode ?? "shared";
    await db.exec(
      `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,?,?,?,?,?)
       ON CONFLICT("repo","run_key") DO NOTHING`,
      [repo, prKey, mode, coverTooWeak ? "queued" : "held", ts, coverTooWeak ? null : ts, processKey],
    );
    return !coverTooWeak;
  }
  if (!own && coverTooWeak) return false;
  // An existing row weaker than the request (a live shared hold asked to be exclusive) is never reported
  // granted under a merely shared cover, and the live hold is neither dropped nor upgraded in place
  // (issue #1529 review): the run stays fenced until the cover or its own row can protect it.
  // An own row weaker than the request is never reported granted, REGARDLESS of cover strength (issue
  // #1529 review): the cover may end first, leaving only the weaker row. A queued row is upgraded to the
  // requested mode (it protects nothing yet); a live shared hold is neither dropped nor upgraded in place.
  if (own && requestedMode === "exclusive" && own.mode !== "exclusive") {
    if (own.state !== "queued") return false;
    await db.exec(`UPDATE "repo_locks" SET "mode" = 'exclusive' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" = 'queued'`, [repo, prKey]);
    own.mode = "exclusive";
  }
  if (own?.state !== "queued") return true;
  // An exclusive own request is NOT satisfied by a merely shared cover: report it unsatisfied so the
  // caller never reports a grant the run's own request does not have.
  if (own.mode === "exclusive" && cover.mode !== "exclusive") return false;
  await db.exec(`UPDATE "repo_locks" SET "state" = 'held', "granted_at" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" = 'queued'`, [
    new Date().toISOString(),
    repo,
    prKey,
  ]);
  return true;
}

/** Bind PR run `prKey`'s own row to its VERIFIED current owner `processKey` (caller has fenced it live,
 *  under the repo mutex). Only the fenced grant path passes an owner; the merge reacquire does not. */
async function adoptOwnRowForVerifiedOwner(
  db: ReturnType<DataLayer["open"]>,
  repo: string,
  prKey: string,
  processKey: string,
  requestedMode: LockMode | null = null,
): Promise<void> {
  // A released row is FINAL for its bound incarnation (as in acquireRepoLock), but a VERIFIED new owner
  // (a resubmission) re-requests it: otherwise the tombstone marks the run lock-aware while protecting
  // nothing, so an exclusive waiter is granted alongside the slice once the cover ends. The revived
  // request carries the NEW owner's requested mode (issue #1529 review), never the old incarnation's.
  await db.exec(
    `UPDATE "repo_locks" SET "state" = 'queued', "requested_at" = ?, "granted_at" = NULL, "process_key" = ?, "mode" = COALESCE(?, "mode")
      WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" = '${RELEASED}' AND ("process_key" IS NULL OR "process_key" != ?)`,
    [new Date().toISOString(), processKey, requestedMode, repo, prKey, processKey],
  );
  // A PARKED row left by a dependency/lane wait is likewise revived (re-queued) once the verified owner
  // has resumed work: otherwise it is excluded from the implicit holders and an exclusive waiter is
  // granted alongside the active slice once the cover ends. A slice still in a hold-parking stage keeps
  // its park (the poller's reacquire owns leaving the wait).
  const stage = (await db.query<{ status: string }>(`SELECT "status" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]))[0]?.status;
  if (stage !== undefined && !HOLD_PARKING_STAGES.has(stage)) {
    await db.exec(
      `UPDATE "repo_locks" SET "state" = 'queued', "requested_at" = ?, "granted_at" = NULL, "mode" = COALESCE(?, "mode") WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" = '${PARKED}'`,
      [new Date().toISOString(), requestedMode, repo, prKey],
    );
  }
  // The verified current owner adopts its live row (owner rollover), so its own release — which names
  // this process — finds and frees it (a still-parked row too, so its later reacquire/release follows).
  await db.exec(`UPDATE "repo_locks" SET "process_key" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" IN ('held','queued','${PARKED}')`, [
    processKey,
    repo,
    prKey,
  ]);
}

/**
 * Grant PR run `prKey` under its parent's covering lock (issue #1364 review) — the same incarnation
 * fence {@link acquireRepoLock} applies, checked UNDER the repo mutex, without creating a second lock
 * row: the cover is honoured only while `processKey` is the PR's published, live owner. Returns
 * `"granted"` (covered and owned), `"fenced"` (covered, but this instance is not — or not yet — the
 * owner: grant nothing; the run re-checks), or `"uncovered"` (lock in its own right).
 */
export async function grantCoveredPrRun(
  data: DataLayer,
  input: { repo: string; prKey: string; processKey: string | null; mode?: LockMode },
): Promise<"granted" | "fenced" | "uncovered"> {
  const repo = normaliseRepo(input.repo);
  return withRepoLock(repo, async () => {
    const cover = await coveringLockFor(data, repo, input.prKey);
    if (!cover) return "uncovered";
    // A queued parent protects nothing yet: keep the child waiting (no independent acquire either).
    if (!cover.held) return "fenced";
    if (!input.processKey) return "fenced";
    const exists = await data.open().query<{ pr_key: string }>(`SELECT "pr_key" FROM "pull_requests" WHERE "pr_key" = ?`, [input.prKey]);
    if (exists.length === 0) return "fenced";
    if (!(await isLiveIncarnation(data, input.prKey, input.processKey)).live) return "fenced";
    // A still-queued exclusive own request under a weaker (shared) cover is not protected: keep the run
    // waiting rather than reporting a grant it lacks.
    return (await grantRowRedundantUnderCover(data, repo, input.prKey, input.processKey, input.mode ?? null)) ? "granted" : "fenced";
  }, "grant-covered-pr");
}

/**
 * Hand a PR run's live lock to the instance that now owns the run (issue #1316): `startMerge` moves the
 * PR run from its convergence-loop instance to a merge-loop instance, so the lock row's incarnation
 * binding follows it — otherwise `nwf cancel` of the merge-loop instance (which releases by process key)
 * would never find the lock and it would leak. Idempotent; a released row is left released.
 */
export async function rebindRepoLock(data: DataLayer, input: { repo: string; runKey: string; processKey: string }): Promise<void> {
  const repo = normaliseRepo(input.repo);
  await withRepoLock(repo, async () => {
    await data
      .open()
      .exec(`UPDATE "repo_locks" SET "process_key" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" IN ('held','queued')`, [
        input.processKey,
        repo,
        input.runKey,
      ]);
  }, "rebind");
}

/** Release PR run `prKey`'s lock on its terminal edge (merged / abandoned — issue #1316). Incarnation-
 *  unfenced, but settledness-fenced BY DEFAULT: it re-checks under the repo mutex that the PR no longer
 *  reads active, so a resubmission that adopted the hold after the terminal write keeps it (fail closed —
 *  every caller writes the terminal status first). Pass `onlyIfPrSettled: false` only to force. A
 *  malformed key is a no-op. */
export async function releasePrRunLock(data: DataLayer, engine: EngineClient | null, prKey: string, opts: { onlyIfPrSettled?: boolean } = {}): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return false;
  return (await releaseRepoLock(data, engine, { repo: pr.repo, runKey: prKey, onlyIfPrSettled: opts.onlyIfPrSettled ?? true })).released;
}

/** The lock rows that hold the repo for PR run `prKey`: its own row plus the hold of any feature run that
 *  covers it (a feature-owned PR acquires through its parent's retained hold and has no row of its own). */
const PR_HOLD_KEYS = `("run_key" = ? OR "run_key" IN (SELECT "feature_key" FROM "feature_runs" WHERE "pr_key" = ?))`;

/** PR stages whose wait parks a shared hold (see {@link PARKED}): the dependency wait and the merge-lane wait. */
export const HOLD_PARKING_STAGES: ReadonlySet<string> = new Set(["waiting_deps", "waiting_lane"]);

/** What the parking caller observed when it decided to park (issue #1316 review): the PR stage it read
 *  and the run owner (`pull_requests.process_key`) at that moment. */
export interface ParkExpectation {
  status: string;
  processKey: string | number | null;
  /** Move the PR to this stage in the SAME critical section as the park (issue #1364 review), so no
   *  merge-work claim can slip between parking and the stage write and re-take the hold. */
  moveTo?: string;
}

/** Outcome of {@link parkPrRunSharedHold}: `parked` — a shared hold was set aside; `kept` — nothing to
 *  park (exclusive, legacy, already parked); `stale` — the PR moved on (new stage or a successor owner)
 *  since the caller read it, so nothing was touched and the caller must not act on its stale read. */
export type ParkOutcome = "parked" | "kept" | "stale";

/** Set aside PR run `prKey`'s SHARED hold — its own row and any parent feature hold covering it — while
 *  it waits on dependencies or a merge lane (see {@link PARKED}) and grant whoever is next. An exclusive
 *  hold is kept (an exclusive run must keep its protection). FENCED (issue #1316 review): under the repo
 *  mutex the PR's current stage and owner are re-read and must still match `expect`, so a delayed poller
 *  pass can never park a successor owner's (or resumed work's) active hold. Idempotent. */
export async function parkPrRunSharedHold(
  data: DataLayer,
  engine: EngineClient | null,
  prKey: string,
  expect: ParkExpectation,
  now?: string,
): Promise<ParkOutcome> {
  const pr = parsePr(prKey);
  if (!pr) return "kept";
  const repo = normaliseRepo(pr.repo);
  // Targeted eligibility check (issue #1364 review): the poller calls this every pass for every waiting
  // PR, so only take the O(repository history) snapshot when there is a shared hold that parking could
  // set aside — an already-parked (or exclusive / absent) hold never needs a regrant. The snapshot stays
  // outside the mutex (issue #1338); the fenced UPDATE below stays authoritative.
  const eligible = await data
    .open()
    .query<{ n: number }>(
      `SELECT COUNT(*) AS "n" FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE AND ${PR_HOLD_KEYS} AND "mode" = 'shared' AND "state" IN ('held','queued')`,
      [repo, prKey, prKey],
    );
  // Parking regrants (it can hand a queued exclusive the lock), so it never trusts a pass-cached
  // snapshot: a lockless PR restored/woken earlier in the pass must still count (issue #1540 review).
  let tracked: TrackedRuns | null = Number(eligible[0]?.n ?? 0) > 0 ? await scanTrackedRunsFresh(data, repo) : null;
  const home: ParkOutcome = await withRepoLock(repo, async () => {
    const db = data.open();
    const cur = (await db.query<{ status: string; process_key: string | number | null }>(`SELECT "status", "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]))[0];
    const ownerOf = (k: string | number | null | undefined): string => (k == null ? "" : String(k));
    if (!cur || cur.status !== expect.status || ownerOf(cur.process_key) !== ownerOf(expect.processKey)) return "stale";
    if (expect.moveTo !== undefined) {
      await db.exec(`UPDATE "pull_requests" SET "status" = ?, "updated_at" = ? WHERE "pr_key" = ? AND "status" = ?`, [
        expect.moveTo,
        now ?? new Date().toISOString(),
        prKey,
        expect.status,
      ]);
    }
    const res = await db.exec(
      `UPDATE "repo_locks" SET "state" = '${PARKED}', "granted_at" = NULL WHERE "repo" = ? COLLATE NOCASE AND ${PR_HOLD_KEYS} AND "mode" = 'shared' AND "state" IN ('held','queued')`,
      [repo, prKey, prKey],
    );
    if (res.changed > 0) {
      // A hold that became parkable after the eligibility check (rare race) still regrants correctly.
      tracked ??= await scanTrackedRunsFresh(data, repo);
      await regrant(data, engine, repo, now ?? new Date().toISOString(), tracked);
    }
    return res.changed > 0 ? "parked" : "kept";
  }, "park");
  return home;
}

/** Take back PR run `prKey`'s hold (its own row and any parked parent hold covering it) as it leaves a
 *  dependency wait (issue #1316 review): a parked row is re-queued (at the back — it gave up its place)
 *  and the grant rule re-run. True when every such row holds the lock now, or there is no lock-aware row
 *  to take back (a legacy run, or one already released); false while one still waits — the caller keeps
 *  the PR waiting and retries on its next pass (the request keeps its place). Idempotent, so every path
 *  that resumes work after a dependency wait (deps cleared, or a human answer after its timeout) can
 *  gate on it. */
export async function reacquireParkedPrRunLock(
  data: DataLayer,
  engine: EngineClient | null,
  prKey: string,
  now?: string,
  expect?: { status: string; processKey: string | number | null | undefined },
): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return true;
  const repo = normaliseRepo(pr.repo);
  const ts = now ?? new Date().toISOString();
  const tracked = await scanIfReacquireNeeded(data, repo, prKey); // outside the mutex (issue #1338)
  return withRepoLock(repo, async () => {
    // Observed-state fence (issue #1364 review): a poller pass that read the row before a successor
    // adopted the PR must not requeue/collapse/regrant the successor's holds. Revalidate the owner and
    // stage it observed under the repo mutex, before any lock mutation; stale → keep waiting.
    if (expect) {
      const cur = (await data.open().query<{ status: string; process_key: string | number | null }>(
        `SELECT "status", "process_key" FROM "pull_requests" WHERE "pr_key" = ?`,
        [prKey],
      ))[0];
      const ownerOf = (k: string | number | null | undefined): string => (k == null ? "" : String(k));
      if (!cur || cur.status !== expect.status || ownerOf(cur.process_key) !== ownerOf(expect.processKey)) return false;
    }
    return reacquireUnderMutex(data, engine, repo, prKey, ts, tracked);
  }, "reacquire-parked");
}

/** Claim the repo lock for merge-loop remediation work (`pr.merge-stall-probe` — issue #1316 review):
 *  like {@link reacquireParkedPrRunLock}, but refused while the PR sits in a hold-parking stage
 *  ({@link HOLD_PARKING_STAGES}), checked under the same mutex the poller parks under. Otherwise the
 *  probe could take the hold back and dispatch CI-fix / rebase work that the poller's next parking pass
 *  strips of its lock. False → keep waiting (the poller leaves the stage once the lock is back). */
export async function claimMergeWorkLock(
  data: DataLayer,
  engine: EngineClient | null,
  prKey: string,
  now?: string,
  processKey?: string | null,
): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return true;
  const repo = normaliseRepo(pr.repo);
  const ts = now ?? new Date().toISOString();
  // Ownership fence (issue #1364 review): a stale probe from a retired merge loop must not touch the
  // holds of the PR's current owner (requeue/collapse/regrant), so it is checked under the mutex
  // BEFORE any reacquisition.
  const owner = processKey == null ? null : String(processKey);
  const tracked = await scanIfReacquireNeeded(data, repo, prKey); // outside the mutex (issue #1338)
  return withRepoLock(repo, async () => {
    const cur = (await data.open().query<{ status: string; process_key: string | number | null }>(
      `SELECT "status", "process_key" FROM "pull_requests" WHERE "pr_key" = ?`,
      [prKey],
    ))[0];
    if (owner !== null && (!cur || (cur.process_key == null ? "" : String(cur.process_key)) !== owner)) return false;
    if (cur && HOLD_PARKING_STAGES.has(cur.status)) return false;
    return reacquireUnderMutex(data, engine, repo, prKey, ts, tracked);
  }, "claim-merge-work");
}

/** Commit merge-loop remediation work (`pr.merge-stall-probe` — issue #1364 review) once the probe has
 *  a work verdict (merge / CI-fix / rebase). Under the repo mutex it re-checks the stage (no
 *  hold-parking stage), the merge lane (`laneHeld`, for a merge verdict — a lane wait must not be
 *  bypassed), and the lock (still all held), then RECORDS the claim by moving `waiting_merge` →
 *  `merging` — exactly what the poller's own `merge-ready` dispatch does. The poller's parking pass is
 *  fenced on `waiting_merge`, so it can never park a hold under in-flight work; the arm re-arms
 *  (`pr.arm-merge`) back to `waiting_merge` when the work is done. False → no work, keep waiting. */
export async function commitMergeWork(
  data: DataLayer,
  engine: EngineClient | null,
  prKey: string,
  laneHeld?: () => Promise<boolean>,
  now?: string,
  processKey?: string | null,
): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return true;
  const repo = normaliseRepo(pr.repo);
  // Ownership/stage fence (issue #1364 review): only the PR's CURRENT owner may claim, and only from
  // `waiting_merge` (or an idempotent re-claim of its own `merging`). A retired merge loop's timer probe
  // must never dispatch fix-ci/rebase alongside a successor without a recorded claim.
  const owner = processKey == null ? null : String(processKey);
  const fenced = async (): Promise<boolean> => {
    const cur = (await data.open().query<{ status: string; process_key: string | number | null }>(
      `SELECT "status", "process_key" FROM "pull_requests" WHERE "pr_key" = ?`,
      [prKey],
    ))[0];
    if (!cur) return false;
    if (owner !== null && (cur.process_key == null ? "" : String(cur.process_key)) !== owner) return false;
    return cur.status === "waiting_merge" || cur.status === "merging";
  };
  if (!(await fenced())) return false;
  const tracked = await scanIfReacquireNeeded(data, repo, prKey); // outside the mutex (issue #1338)
  return withRepoLock(repo, async () => {
    const ts = now ?? new Date().toISOString();
    const db = data.open();
    if (!(await fenced())) return false;
    if (laneHeld && (await laneHeld())) return false;
    if (!(await reacquireUnderMutex(data, engine, repo, prKey, ts, tracked))) return false;
    const res = await db.exec(`UPDATE "pull_requests" SET "status" = 'merging', "updated_at" = ? WHERE "pr_key" = ? AND "status" = 'waiting_merge'`, [ts, prKey]);
    // A zero-row update is only a success when it is this owner's own (verified) idempotent claim.
    return res.changed > 0 || (await fenced());
  }, "commit-merge-work");
}

/** The repository-history scan a reacquire needs, taken ONLY when PR run `prKey`'s own row or a
 *  covering parent hold is parked or queued (issue #1364 review): a PR whose holds are already held (or
 *  that has none) regrants nothing, so the per-pass history scan is skipped. Read outside the mutex; a
 *  row that turns parked/queued after this read makes {@link reacquireUnderMutex} report "not yet" and
 *  the caller retries on its next pass, which then scans. */
async function scanIfReacquireNeeded(data: DataLayer, repo: string, prKey: string): Promise<TrackedRuns | null> {
  const pending = await data
    .open()
    .query<{ n: number }>(
      `SELECT COUNT(*) AS "n" FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE AND ${PR_HOLD_KEYS} AND "state" IN ('queued','${PARKED}')`,
      [repo, prKey, prKey],
    );
  return Number(pending[0]?.n ?? 0) > 0 ? scanTrackedRuns(data, repo) : null;
}

/** Reconcile a PR run that holds the repo TWICE — its own row plus a covering parent feature hold —
 *  into ONE effective hold (issue #1364 review). That arises when the PR acquired in its own right
 *  before `record-feature` associated it with its parent, or while its parent's hold was parked. Waiting
 *  on both rows deadlocks against an exclusive waiter queued between them (it waits on the held one, we
 *  wait on the queued one). The parent's hold covers the PR whenever its mode is at least as strong, so
 *  the PR's own row is released; an exclusive own row under a merely shared parent is kept (dropping it
 *  would weaken the PR's protection). Caller holds the repo mutex. */
/** The live (held/queued) rows of exactly `keys` in `repo` — a targeted read, never the repo's whole
 *  lock history (released tombstones included), so the per-pass reacquire stays O(own holds) under the
 *  mutex (issue #1364 review). Full-history reads are reserved for regranting. */
async function liveRowsForKeys(data: DataLayer, repo: string, keys: ReadonlySet<string>): Promise<RepoLockRow[]> {
  const ks = [...keys];
  if (ks.length === 0) return [];
  return data
    .open()
    .query<RepoLockRow>(
      `SELECT * FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE AND "state" IN ('held','queued') AND "run_key" IN (${ks.map(() => "?").join(",")})`,
      [repo, ...ks],
    );
}

async function collapseDuplicatePrHold(data: DataLayer, repo: string, prKey: string, keys: ReadonlySet<string>): Promise<void> {
  const live = await liveRowsForKeys(data, repo, keys);
  const own = live.find((r) => r.run_key === prKey);
  const parents = live.filter((r) => r.run_key !== prKey);
  if (!own || parents.length === 0) return;
  if (own.mode === "exclusive" && !parents.some((r) => r.mode === "exclusive")) return;
  await data
    .open()
    .exec(`UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'`, [repo, prKey]);
}

async function reacquireUnderMutex(
  data: DataLayer,
  engine: EngineClient | null,
  repo: string,
  prKey: string,
  ts: string,
  tracked: TrackedRuns | null,
): Promise<boolean> {
  const db = data.open();
  await db.exec(`UPDATE "repo_locks" SET "state" = 'queued', "requested_at" = ? WHERE "repo" = ? COLLATE NOCASE AND ${PR_HOLD_KEYS} AND "state" = '${PARKED}'`, [
    ts,
    repo,
    prKey,
    prKey,
  ]);
  const keys = new Set((await db.query<{ feature_key: string }>(`SELECT "feature_key" FROM "feature_runs" WHERE "pr_key" = ?`, [prKey])).map((r) => r.feature_key));
  keys.add(prKey);
  await collapseDuplicatePrHold(data, repo, prKey, keys);
  await grantRowRedundantUnderCover(data, repo, prKey);
  const mine = await liveRowsForKeys(data, repo, keys);
  if (mine.length === 0) return true;
  if (mine.some((r) => r.state === "queued")) {
    // No pre-mutex snapshot: the row turned parked/queued after the cheap pre-check — retry next pass.
    if (!tracked) return false;
    await regrant(data, engine, repo, ts, tracked, prKey);
  }
  return (await liveRowsForKeys(data, repo, keys)).every((r) => r.state === "held");
}

/** Reclaim locks a SETTLED PR run can no longer release (issue #1364 review): the PR-owned row, and a
 *  parent feature hold retained for that PR (a covered PR has no row of its own). "Settled" is read from
 *  the canonical tracking view — a PR row whose derived status is not active (merged, abandoned —
 *  including a terminated instance the view projects as abandoned — or reconciler-`orphaned`). A PR with
 *  no row yet is never treated as settled. */
async function sweepTerminalPrRunLocks(
  data: DataLayer,
  engine: LockEngine | null,
  rows: readonly { repo: string; run_key: string; process_key: string | null }[],
): Promise<number> {
  const db = data.open();
  // Candidate (repo, prKey) pairs: a PR-owned row names its PR; a feature row names its in-repo child PR.
  const featureKeys = [...new Set(rows.map((r) => r.run_key))];
  const childOf = new Map<string, string>();
  for (let i = 0; i < featureKeys.length; i += 500) {
    const chunk = featureKeys.slice(i, i + 500);
    const found = await db.query<{ feature_key: string; pr_key: string | null }>(
      `SELECT "feature_key", "pr_key" FROM "feature_runs" WHERE "feature_key" IN (${chunk.map(() => "?").join(",")}) AND "pr_key" IS NOT NULL AND "pr_key" != ''`,
      chunk,
    );
    for (const r of found) if (r.pr_key) childOf.set(r.feature_key, r.pr_key);
  }
  const pairs = new Map<string, { repo: string; prKey: string }>();
  for (const row of rows) {
    const child = childOf.get(row.run_key);
    const prKey = child && child !== row.run_key && prInRepo(child, row.repo) ? child : parsePr(row.run_key) !== null ? row.run_key : null;
    if (prKey !== null) pairs.set(`${row.repo.toLowerCase()}\u0000${prKey}`, { repo: row.repo, prKey });
  }
  const prKeys = [...new Set([...pairs.values()].map((p) => p.prKey))];
  if (prKeys.length === 0) return 0;
  const pv = trackingTargetFor("pull_requests");
  const active = new Set(activeStatusesFor("pull_requests"));
  const settled = new Set<string>();
  for (let i = 0; i < prKeys.length; i += 500) {
    const chunk = prKeys.slice(i, i + 500);
    const found = await db.query<{ pr_key: string; derived_status: string }>(
      `SELECT "pr_key", "${pv.statusColumn}" AS "derived_status" FROM "${pv.view}" WHERE "pr_key" IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    for (const r of found) if (!active.has(r.derived_status)) settled.add(r.pr_key);
  }
  let released = 0;
  for (const { repo, prKey } of pairs.values()) {
    if (!settled.has(prKey)) continue;
    // releaseRepoLock frees the PR's own row and (the PR now reading settled) any parent hold retained for it.
    if ((await releaseRepoLock(data, engine, { repo, runKey: prKey, onlyIfPrSettled: true })).released) released++;
  }
  return released;
}

/**
 * Release every live graph-step lock whose owning delivery-graph run is no longer an ACTIVE incarnation
 * (PR #1363 review). A sweep over the LOCK rows, not over `running` graph runs, so two classes of
 * stranded lock are reclaimed on the next poll pass regardless of how the run left `running`:
 *  - a run retired outside the graph poller (e.g. the instance reconciler's `orphaned` transition), and
 *  - a delayed acquire that passed its liveness fence but INSERTed only after terminal cleanup had read
 *    an empty lock set (the fence and the cleanup do not share a mutex across repos).
 * A row bound to a process key other than its run's current one (a superseded instance) is released too;
 * an unbound row of a still-active run, and a key no graph run claims, are left alone.
 * `retain` names graph runs whose owner check was INCONCLUSIVE this pass (an engine read failed before
 * a mismatch could be flagged): their locks are kept until a successful check confirms they can go
 * (issue #1494 review — fail closed, never release a lock whose gates may still be ACTIVE).
 * Returns the number of rows released.
 */
export async function sweepStrandedGraphLocks(data: DataLayer, engine: LockEngine | null, retain: ReadonlySet<string> = new Set()): Promise<number> {
  const db = data.open();
  const rows = await db.query<{ repo: string; run_key: string; process_key: string | null }>(
    `SELECT "repo", "run_key", "process_key" FROM "repo_locks" WHERE "state" != '${RELEASED}' AND "state" != '${ADMITTED}'`,
    [],
  );
  if (rows.length === 0) return 0;
  // PR-run locks (issue #1364 review): an out-of-band terminal path (abandon, out-of-band merge) frees
  // its lock only best-effort, so a failed release there would strand an exclusive waiter forever.
  // Reclaim every lock whose PR run row is terminal here, in the ONE canonical stranded-lock sweep.
  let released = await sweepTerminalPrRunLocks(data, engine, rows);
  const gv = trackingTargetFor("delivery_graph_runs");
  const active = new Set(activeStatusesFor("delivery_graph_runs"));
  // Fetch ONLY the owners the candidate locks name (terminal ones included), keyed for O(1) lookup —
  // never every historical run (completed runs are retained, so a full scan grows without bound).
  const ownerKeys = [...new Set(rows.map((r) => graphRunKeyOfLock(r.run_key)).filter((k): k is string => k !== null))];
  if (ownerKeys.length === 0) return released;
  const runs = new Map<string, { process_key: string | null; status: string }>();
  for (let i = 0; i < ownerKeys.length; i += 500) {
    const chunk = ownerKeys.slice(i, i + 500);
    const found = await db.query<{ run_key: string; process_key: string | null; status: string; derived_status: string; engine_mismatch: string | null }>(
      `SELECT "run_key", "process_key", "status", "${gv.statusColumn}" AS "derived_status", "engine_mismatch" FROM "${gv.view}" WHERE "run_key" IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    // Mismatch-aware (issue #1494 review): see isLiveGraphIncarnation.
    for (const r of found) runs.set(r.run_key, { process_key: r.process_key, status: effectiveDeliveryRunStatus(r) });
  }
  for (const row of rows) {
    const ownerKey = graphRunKeyOfLock(row.run_key);
    const owner = ownerKey === null ? undefined : runs.get(ownerKey);
    if (!owner || (ownerKey !== null && retain.has(ownerKey))) continue;
    const live = active.has(owner.status) && (row.process_key === null || row.process_key === owner.process_key);
    if (live) continue;
    if ((await releaseRepoLock(data, engine, { repo: row.repo, runKey: row.run_key, processKey: row.process_key })).released) released++;
  }
  return released;
}

/** Before a settled feature run is re-seeded (which clears its `pr_key`, the association the PR's
 *  terminal release and the sweep use to find the hold the feature retained for that PR), release that
 *  retained cover and CONFIRM it is gone (issue #1364 review). Settledness-fenced like
 *  {@link releasePrRunLock}. Returns `true` when no un-released row of `featureKey` remains in the PR's
 *  repo — i.e. clearing the association can no longer orphan a hold. A malformed key has no cover. */
export async function releaseSettledChildPrCover(data: DataLayer, engine: LockEngine | null, featureKey: string, prKey: string): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return true;
  const repo = normaliseRepo(pr.repo);
  await releaseRepoLock(data, engine, { repo, runKey: prKey, onlyIfPrSettled: true });
  const left = await data
    .open()
    .query<{ n: number }>(`SELECT COUNT(*) AS "n" FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'`, [repo, featureKey]);
  return Number(left[0]?.n ?? 0) === 0;
}
