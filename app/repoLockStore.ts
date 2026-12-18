// nano-workforce — durable side of the per-repo readers-writer lock (issue #1315, on the #1290
// foundation). The grant RULE is pure (`planGrants`, app/repoLock.ts); this module persists it in
// `repo_locks` (migration 171), counts in-flight runs without a lock row as implicit shared "legacy"
// holders (issue #1290 scope addition), flips a parked feature run between `waiting_lock` and `running`,
// and publishes `lock-granted` to every run a pass grants.
//
// Every mutation re-runs the grant rule for the repo under ONE per-repo mutex, so an acquire and a
// release racing in this process can never both read the same snapshot and over-grant.
import type { DataLayer, EngineClient } from "@nanobpm/urban";
import { withKeyLock } from "./autoAccept.ts";
import { activeStatusesFor, trackingTargetFor } from "./instanceTracking.ts";
import { type LockEntry, type LockMode, planGrants } from "./repoLock.ts";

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

/** The ONE lock run key of a lock.acquire/lock.release job (issue #1317): a feature run locks on its
 *  `featureKey`; a plan-fanout run on `plan:<planKey>` — prefixed so an epic's plan can never share a
 *  `repo_locks` row (or a `lock-granted` correlation) with a feature run of the same issue key. The
 *  plan-fanout.bpmn `Message_lockGranted` correlation (`="plan:" + planKey`) mirrors this. */
export function lockRunKeyOf(vars: { featureKey?: string | null; planKey?: string | null }): string | null {
  if (vars.featureKey) return vars.featureKey;
  if (vars.planKey) return `${PLAN_RUN_KEY_PREFIX}${vars.planKey}`;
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

const lockKey = (repo: string): string => `repo-lock:${normaliseRepo(repo)}`;

async function rowsFor(data: DataLayer, repo: string): Promise<RepoLockRow[]> {
  return data.open().query<RepoLockRow>(`SELECT * FROM "repo_locks" WHERE "repo" = ? COLLATE NOCASE`, [repo]);
}

function toEntry(r: RepoLockRow): LockEntry {
  return { runKey: r.run_key, mode: lockModeOf(r.mode), state: r.state === "held" ? "held" : "queued", requestedAt: r.requested_at };
}

interface TrackedFeature {
  feature_key: string;
  pr_key: string | null;
  derived_status: string;
}
interface TrackedPr {
  pr_key: string;
  derived_status: string;
}

/** The in-flight tracked runs of a repo — the ONE repository-history scan the lock needs (issue #1338).
 *  It reads the tracking VIEWs (whose `derived_status` is a computed column, so no index can serve the
 *  status filter), so it is taken BEFORE the repo mutex, never under it: a slow history scan never
 *  serialises every other acquire/release of the repo behind it. Only active runs are returned. */
export interface TrackedRuns {
  /** Active feature runs, with the PR run each handed off to (if any). */
  features: { feature_key: string; pr_key: string | null }[];
  /** Active PR runs. */
  prs: string[];
  /** Every feature run (any status) that handed off to a PR, keyed by its PR — the ownership link. */
  prOwners: { feature_key: string; pr_key: string }[];
}

export async function scanTrackedRuns(data: DataLayer, repo: string): Promise<TrackedRuns> {
  const db = data.open();
  const fv = trackingTargetFor("feature_runs");
  const pv = trackingTargetFor("pull_requests");
  const features = await db.query<TrackedFeature>(
    `SELECT "feature_key", "pr_key", "${fv.statusColumn}" AS "derived_status" FROM "${fv.view}" WHERE "repo" = ? COLLATE NOCASE`,
    [repo],
  );
  const prs = await db.query<TrackedPr>(`SELECT "pr_key", "${pv.statusColumn}" AS "derived_status" FROM "${pv.view}" WHERE "repo" = ? COLLATE NOCASE`, [repo]);
  const featureActive = new Set(activeStatusesFor("feature_runs"));
  const prActive = new Set(activeStatusesFor("pull_requests"));
  return {
    features: features.filter((f) => featureActive.has(f.derived_status)).map((f) => ({ feature_key: f.feature_key, pr_key: f.pr_key })),
    prs: prs.filter((p) => prActive.has(p.derived_status)).map((p) => p.pr_key),
    prOwners: features.filter((f) => f.pr_key).map((f) => ({ feature_key: f.feature_key, pr_key: String(f.pr_key) })),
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
  const liveLocked = new Set(rows.filter((r) => isLive(r.state)).map((r) => r.run_key));
  const ownedPrs = new Set(tracked.prOwners.filter((o) => liveLocked.has(o.feature_key)).map((o) => o.pr_key));
  const out: string[] = [];
  for (const f of tracked.features) if (!locked.has(f.feature_key)) out.push(f.feature_key);
  for (const p of tracked.prs) if (!locked.has(p) && !ownedPrs.has(p)) out.push(p);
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
export async function wakeLockWaiter(engine: EngineClient | null, runKey: string): Promise<void> {
  if (!engine) return;
  try {
    await engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: {} });
  } catch (err) {
    console.warn(`[repo-lock] wake ${runKey} failed: ${err}`);
  }
}

/** Re-run the grant rule for `repo`, persist the grants, un-park the granted feature runs, and publish
 *  `lock-granted` to each. Caller holds the repo mutex. Returns the run keys granted by this pass. */
async function regrant(
  data: DataLayer,
  engine: EngineClient | null,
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
    await db.exec(`UPDATE "repo_locks" SET "state" = 'held', "granted_at" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" = 'queued'`, [ts, repo, runKey]);
    await db.exec(`UPDATE "feature_runs" SET "status" = 'running', "updated_at" = ? WHERE "feature_key" = ? AND "status" = ?`, [ts, runKey, WAITING_LOCK_STATUS]);
  }
  if (engine) {
    for (const runKey of grants) {
      // The acquirer learns its grant from the job result; only a parked waiter needs the message.
      if (runKey === self) continue;
      try {
        await engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: { lockGranted: true } });
      } catch (err) {
        // The waiter's re-check timer re-acquires and finds the row held, so a lost publish only delays.
        console.warn(`[repo-lock] publish ${LOCK_GRANTED_MESSAGE} to ${runKey} failed: ${err}`);
      }
    }
  }
  if (grants.length === 0) return { grants, rows };
  return { grants, rows: await rowsFor(data, repo) };
}

/** The tracked base table + key that own a lock run key: a `plan:<planKey>` run is fenced on its
 *  `plans` row, every other run key on its `feature_runs` row (see {@link lockRunKeyOf}). */
function incarnationOwnerOf(runKey: string): { table: "plans" | "feature_runs"; keyColumn: string; key: string } {
  return runKey.startsWith(PLAN_RUN_KEY_PREFIX)
    ? { table: "plans", keyColumn: "plan_key", key: runKey.slice(PLAN_RUN_KEY_PREFIX.length) }
    : { table: "feature_runs", keyColumn: "feature_key", key: runKey };
}

/** Whether `processKey` is still the live incarnation of run `runKey` — a feature run (its
 *  `feature_runs` row) or a plan-fanout run (its `plans` row). A run with no tracking row is not
 *  fenced (nor is an active plan whose key is not published yet — see below); a terminal run, one re-seeded to a different instance, or one whose key is not published
 *  yet (cleared mid-redispatch) is not live — an exact match is required, so a cancelled instance's
 *  delayed acquire can never bind the lock while the key is momentarily NULL. The new incarnation
 *  retries through its re-check timer once its key is published. */
async function isLiveIncarnation(data: DataLayer, runKey: string, processKey: string): Promise<boolean> {
  const owner = incarnationOwnerOf(runKey);
  const fv = trackingTargetFor(owner.table);
  const rows = await data
    .open()
    .query<{ process_key: string | null; derived_status: string }>(
      `SELECT "process_key", "${fv.statusColumn}" AS "derived_status" FROM "${fv.view}" WHERE "${owner.keyColumn}" = ?`,
      [owner.key],
    );
  const row = rows[0];
  if (!row) return true;
  if (!new Set(activeStatusesFor(owner.table)).has(row.derived_status)) return false;
  // A plan publishes its `process_key` only AFTER `createInstance` returns (startPlan), while its
  // lock-acquire runs at the very start of the instance — so an ACTIVE plan whose key is not yet
  // published is its first incarnation's acquire, not a stale one. A published key must match exactly.
  if (owner.table === "plans" && row.process_key == null) return true;
  return row.process_key === processKey;
}

/** Mark a freshly (re)started feature run as lock-aware before it reaches `lock-acquire` (see
 *  {@link ADMITTED}). Idempotent and non-destructive: an existing row (a prior incarnation's hold or
 *  tombstone) is left alone — the new incarnation's fenced acquire takes it over. */
export async function admitRepoLock(data: DataLayer, input: { repo: string; runKey: string; now?: string }): Promise<void> {
  const ts = input.now ?? new Date().toISOString();
  const repo = normaliseRepo(input.repo);
  await withKeyLock(lockKey(repo), async () => {
    await data
      .open()
      .exec(
        `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,'shared','${ADMITTED}',?,NULL,NULL) ON CONFLICT("repo","run_key") DO NOTHING`,
        [repo, input.runKey, ts],
      );
  });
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
  engine: EngineClient | null,
  input: { repo: string; runKey: string; mode: LockMode; processKey?: string | null; now?: string },
): Promise<AcquireResult> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  // The repository-history scan runs OUTSIDE the mutex (issue #1338). A run that turns active between
  // this snapshot and the grant is no worse off than one that starts just after it: PR runs never
  // take the repo mutex to start, so the snapshot was never a fence against them.
  const tracked = await scanTrackedRuns(data, input.repo);
  return withKeyLock(lockKey(input.repo), async () => {
    const db = data.open();
    const pk = input.processKey ?? null;
    // Cancellation/supersession fence, UNDER the repo mutex: a cancel records the terminal state
    // before it releases (operations/cancelInstance.ts), so an acquire that was waiting on the mutex
    // sees the terminated (or replaced) incarnation here and creates/requeues nothing for it.
    if (pk && !(await isLiveIncarnation(data, input.runKey, pk))) {
      return { granted: false, mode: input.mode };
    }
    await db.exec(
      `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,?,'queued',?,NULL,?)
       ON CONFLICT("repo","run_key") DO UPDATE SET "mode" = excluded."mode", "state" = 'queued',
         "requested_at" = excluded."requested_at", "granted_at" = NULL, "process_key" = excluded."process_key"
       WHERE "repo_locks"."state" = '${ADMITTED}'
          -- A released row is FINAL for its bound incarnation: a delayed duplicate acquire from the same
          -- process must not revive it (e.g. while that run waits on an operator after lock-release-blocked).
          -- Only an unbound (pre-173) row, an unfenced acquire, or a NEW incarnation (below) may requeue it.
          OR ("repo_locks"."state" = '${RELEASED}' AND ("repo_locks"."process_key" IS NULL OR excluded."process_key" IS NULL))
          OR (excluded."process_key" IS NOT NULL AND "repo_locks"."process_key" IS NOT NULL AND "repo_locks"."process_key" != excluded."process_key")`,
      [input.repo, input.runKey, input.mode, ts, pk],
    );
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
    if (!granted) {
      const guard = input.processKey ? ` AND "process_key" = ?` : "";
      await db.exec(
        `UPDATE "feature_runs" SET "status" = ?, "updated_at" = ? WHERE "feature_key" = ? AND "status" IN ('running', ?)${guard}`,
        [WAITING_LOCK_STATUS, ts, input.runKey, WAITING_LOCK_STATUS, ...(input.processKey ? [input.processKey] : [])],
      );
    }
    return { granted, mode: lockModeOf(mine?.mode ?? input.mode) };
  });
}

/** Release (idempotently) `runKey`'s lock on `repo` and grant whoever is next. Returns the run keys granted. */
export async function releaseRepoLock(
  data: DataLayer,
  engine: EngineClient | null,
  input: { repo: string; runKey: string; processKey?: string | null; now?: string },
): Promise<{ released: boolean; granted: string[] }> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  const tracked = await scanTrackedRuns(data, input.repo); // outside the mutex (issue #1338)
  return withKeyLock(lockKey(input.repo), async () => {
    // Incarnation fence: a release that names its process only clears a row it owns (or an unbound
    // one), so a superseded instance's late release never frees its replacement's lock.
    const pk = input.processKey ?? null;
    const guard = pk ? ` AND ("process_key" IS NULL OR "process_key" = ?)` : "";
    const res = await data.open().exec(
      `UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'${guard}`,
      [input.repo, input.runKey, ...(pk ? [pk] : [])],
    );
    const { grants: granted } = await regrant(data, engine, input.repo, ts, tracked);
    return { released: res.changed > 0, granted };
  });
}

/**
 * Release every lock held or queued by the run behind `processKey` (a feature run's `feature_key`, or a
 * PR run's `pr_key`) — the `nwf cancel` path, so a terminated instance never leaks its lock.
 */
export async function releaseRepoLocksForProcess(data: DataLayer, engine: EngineClient | null, processKey: string): Promise<number> {
  const db = data.open();
  const owners = [
    ...(await db.query<{ k: string }>(`SELECT "feature_key" AS k FROM "feature_runs" WHERE "process_key" = ?`, [processKey])),
    ...(await db.query<{ k: string }>(`SELECT "pr_key" AS k FROM "pull_requests" WHERE "process_key" = ?`, [processKey])),
  ].map((r) => r.k);
  let released = 0;
  // A bound lock is found directly by its owning incarnation, so a redispatch that cleared/replaced
  // the run's `process_key` before this cancel ran can never strand the cancelled process's lock.
  const bound = await db.query<{ repo: string; run_key: string }>(
    `SELECT "repo", "run_key" FROM "repo_locks" WHERE "process_key" = ? AND "state" != '${RELEASED}'`,
    [processKey],
  );
  for (const { repo, run_key } of bound) {
    if ((await releaseRepoLock(data, engine, { repo, runKey: run_key, processKey })).released) released++;
  }
  // The aggregate owner lookup now only covers unbound (legacy/admitted) rows.
  for (const runKey of owners) {
    const held = await db.query<{ repo: string }>(`SELECT "repo" FROM "repo_locks" WHERE "run_key" = ? AND "state" != '${RELEASED}' AND "process_key" IS NULL`, [runKey]);
    for (const { repo } of held) {
      if ((await releaseRepoLock(data, engine, { repo, runKey, processKey })).released) released++;
    }
  }
  return released;
}

/**
 * The locks still live (not released) for the run behind `processKey`: rows bound to the incarnation,
 * plus unbound (legacy/admitted) rows of its owning feature/PR run. The cancel door reads this AFTER
 * releasing so it reports success only once the release is confirmed (PR #1330 review).
 */
export async function liveRepoLocksForProcess(data: DataLayer, processKey: string): Promise<number> {
  const db = data.open();
  const rows = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM "repo_locks" WHERE "state" != '${RELEASED}' AND ("process_key" = ? OR ("process_key" IS NULL AND "run_key" IN (
       SELECT "feature_key" FROM "feature_runs" WHERE "process_key" = ? UNION SELECT "pr_key" FROM "pull_requests" WHERE "process_key" = ?)))`,
    [processKey, processKey, processKey],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Release the run's locks, retrying transient failures, and confirm none remain. True once confirmed. */
export async function releaseRepoLocksConfirmed(
  data: DataLayer,
  engine: EngineClient | null,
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
