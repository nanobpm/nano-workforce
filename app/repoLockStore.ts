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

interface RepoLockRow {
  repo: string;
  run_key: string;
  mode: string;
  state: string;
  requested_at: string;
  granted_at: string | null;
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

/**
 * Run keys of the runs in flight in `repo` that have NO lock row — the implicit shared ("legacy")
 * holders (issue #1290 scope addition): feature runs and PR runs started before the lock shipped. A PR
 * run whose PR belongs to a feature run that has a lock row is that feature run's own handoff, so it
 * is never counted a second time.
 */
export async function implicitHolders(data: DataLayer, repo: string, rows?: readonly RepoLockRow[]): Promise<string[]> {
  const locked = new Set((rows ?? (await rowsFor(data, repo))).map((r) => r.run_key));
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
  const ownedPrs = new Set(features.filter((f) => locked.has(f.feature_key) && f.pr_key).map((f) => String(f.pr_key)));
  const out: string[] = [];
  for (const f of features) if (featureActive.has(f.derived_status) && !locked.has(f.feature_key)) out.push(f.feature_key);
  for (const p of prs) if (prActive.has(p.derived_status) && !locked.has(p.pr_key) && !ownedPrs.has(p.pr_key)) out.push(p.pr_key);
  return out;
}

/** Re-run the grant rule for `repo`, persist the grants, un-park the granted feature runs, and publish
 *  `lock-granted` to each. Caller holds the repo mutex. Returns the run keys granted by this pass. */
async function regrant(data: DataLayer, engine: EngineClient | null, repo: string, ts: string, self?: string): Promise<string[]> {
  const rows = await rowsFor(data, repo);
  const live = rows.filter((r) => r.state !== RELEASED);
  const grants = planGrants(live.map(toEntry), await implicitHolders(data, repo, rows));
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
  return grants;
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
  return withKeyLock(lockKey(input.repo), async () => {
    const db = data.open();
    await db.exec(
      `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at") VALUES (?,?,?,'queued',?,NULL)
       ON CONFLICT("repo","run_key") DO UPDATE SET "mode" = excluded."mode", "state" = 'queued',
         "requested_at" = excluded."requested_at", "granted_at" = NULL WHERE "repo_locks"."state" = '${RELEASED}'`,
      [input.repo, input.runKey, input.mode, ts],
    );
    await regrant(data, engine, input.repo, ts, input.runKey);
    const mine = (await rowsFor(data, input.repo)).find((r) => r.run_key === input.runKey);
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
  input: { repo: string; runKey: string; now?: string },
): Promise<{ released: boolean; granted: string[] }> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  return withKeyLock(lockKey(input.repo), async () => {
    const res = await data.open().exec(
      `UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'`,
      [input.repo, input.runKey],
    );
    const granted = await regrant(data, engine, input.repo, ts);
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
  for (const runKey of owners) {
    const held = await db.query<{ repo: string }>(`SELECT "repo" FROM "repo_locks" WHERE "run_key" = ? AND "state" != '${RELEASED}'`, [runKey]);
    for (const { repo } of held) {
      if ((await releaseRepoLock(data, engine, { repo, runKey })).released) released++;
    }
  }
  return released;
}
