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

/** Run `fn` holding the per-repo lock of `repo` (re-entrant within the same async context). */
export function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = normaliseRepo(repo);
  const held = repoHeld.getStore();
  if (held?.has(key)) return fn();
  const next = new Set(held ?? []);
  next.add(key);
  const body = () => repoHeld.run(next, fn);
  const prev = repoChains.get(key) ?? Promise.resolve();
  const run = prev.then(body, body);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  repoChains.set(key, tail);
  tail.then(() => {
    if (repoChains.get(key) === tail) repoChains.delete(key);
  });
  return run;
}

/** Run `fn` under the per-repo lock ONLY if it is free now (or held by this async context); otherwise
 *  resolve `undefined`. The reconciler uses it so a busy repo is retried next pass instead of stalling
 *  the poller behind an admission's unbounded I/O. */
export function tryRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T | undefined> {
  const key = normaliseRepo(repo);
  if (!repoHeld.getStore()?.has(key) && repoChains.has(key)) return Promise.resolve(undefined);
  return withRepoLock(repo, fn);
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

/**
 * Run keys of the runs in flight in `repo` that have NO lock row — the implicit shared ("legacy")
 * holders (issue #1290 scope addition): feature runs and PR runs started before the lock shipped. A PR
 * run whose PR belongs to a feature run that has a lock row is that feature run's own handoff, so it
 * is never counted a second time.
 */
export async function implicitHolders(data: DataLayer, repo: string, rows?: readonly RepoLockRow[]): Promise<string[]> {
  const all = rows ?? (await rowsFor(data, repo));
  // Any row (live, released tombstone, or admitted) marks its run lock-aware — never a legacy holder.
  const locked = new Set(all.map((r) => r.run_key));
  // But only a LIVE lock covers its linked PR: once released, the PR run is unprotected and counts.
  const liveLocked = new Set(all.filter((r) => isLive(r.state)).map((r) => r.run_key));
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
  const featureActive = new Set(activeStatusesFor("feature_runs"));
  const prActive = new Set(activeStatusesFor("pull_requests"));
  const ownedPrs = new Set(features.filter((f) => liveLocked.has(f.feature_key) && f.pr_key).map((f) => String(f.pr_key)));
  const out: string[] = [];
  // A lock row may be keyed by a run's process key (a rebind alias across a merge handoff/reopen).
  const aware = (key: string, pk: string | null | undefined) => locked.has(key) || (!!pk && locked.has(pk));
  for (const f of features) if (featureActive.has(f.derived_status) && !aware(f.feature_key, f.process_key)) out.push(f.feature_key);
  for (const p of prs) if (prActive.has(p.derived_status) && !aware(p.pr_key, p.process_key) && !ownedPrs.has(p.pr_key)) out.push(p.pr_key);
  return out;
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

/** Re-run the grant rule for `repo` under the per-repo lock — the ONE grant path, shared by
 *  acquire/release and the lock reconciler (issue #1319). Returns the run keys granted. */
export function regrantRepoLocks(data: DataLayer, engine: EngineClient | null, repo: string, now?: string): Promise<string[]> {
  const r = normaliseRepo(repo);
  return withRepoLock(r, () => regrant(data, engine, r, now ?? new Date().toISOString()));
}

/** Re-run the grant rule for `repo`, persist the grants, un-park the granted feature runs, and publish
 *  `lock-granted` to each. Caller holds the repo mutex. Returns the run keys granted by this pass. */
async function regrant(data: DataLayer, engine: EngineClient | null, repo: string, ts: string, self?: string): Promise<string[]> {
  const rows = await rowsFor(data, repo);
  const live = rows.filter((r) => isLive(r.state));
  const grants = planGrants(live.map(toEntry), await implicitHolders(data, repo, rows));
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
        await engine.publishMessage({ name: LOCK_GRANTED_MESSAGE, correlationKey: runKey, variables: { lockGranted: true } });
      } catch (err) {
        // The waiter's re-check timer re-acquires and finds the row held, so a lost publish only delays.
        console.warn(`[repo-lock] publish ${LOCK_GRANTED_MESSAGE} to ${runKey} failed: ${err}`);
      }
    }
  }
  return grants;
}

/** Whether `processKey` is still the live incarnation of feature run `runKey`. A run with no
 *  feature row is not fenced; a terminal run, one re-seeded to a different instance, or one whose
 *  key is not published yet (cleared mid-redispatch) is not live — an exact match is required, so a
 *  cancelled instance's delayed acquire can never bind the lock while the key is momentarily NULL.
 *  The new incarnation retries through its re-check timer once its key is published. */
async function isLiveIncarnation(data: DataLayer, runKey: string, processKey: string): Promise<boolean> {
  const fv = trackingTargetFor("feature_runs");
  const rows = await data
    .open()
    .query<{ process_key: string | null; derived_status: string }>(
      `SELECT "process_key", "${fv.statusColumn}" AS "derived_status" FROM "${fv.view}" WHERE "feature_key" = ?`,
      [runKey],
    );
  const row = rows[0];
  if (!row) return true;
  if (!new Set(activeStatusesFor("feature_runs")).has(row.derived_status)) return false;
  return row.process_key === processKey;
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
  return withRepoLock(input.repo, async () => {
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
  input: { repo: string; runKey: string; processKey?: string | null; now?: string },
): Promise<{ released: boolean; granted: string[] }> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  return withRepoLock(input.repo, async () => {
    // Incarnation fence: a release that names its process only clears a row it owns (or an unbound
    // one), so a superseded instance's late release never frees its replacement's lock.
    const pk = input.processKey ?? null;
    const guard = pk ? ` AND ("process_key" IS NULL OR "process_key" = ?)` : "";
    const res = await data.open().exec(
      `UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'${guard}`,
      [input.repo, input.runKey, ...(pk ? [pk] : [])],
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
export async function rebindRepoLocks(data: DataLayer, fromKeys: string | readonly string[], toKey: string): Promise<void> {
  await data.open().tx((q) => rebindRepoLocksIn(q, fromKeys, toKey));
}

/** {@link rebindRepoLocks} inside a caller's transaction (atomic with the write that replaces the key). */
export async function rebindRepoLocksIn(q: LockTx, fromKeys: string | readonly string[], toKey: string): Promise<void> {
  const sources = [...new Set(typeof fromKeys === "string" ? [fromKeys] : fromKeys)].filter((k) => k && k !== toKey);
  if (!toKey || sources.length === 0) return;
  const keys = [toKey, ...sources];
  const rows = await q.query(
    `SELECT "repo","run_key","mode","state","requested_at","granted_at","process_key","rev" FROM "repo_locks" WHERE "run_key" IN (${keys.map(() => "?").join(",")})`,
    keys,
  );
  const byRepo = new Map<string, { spelling: string | null; live: LockRowShape[]; liveRows: { repo: string; runKey: string }[]; rev: number }>();
  for (const r of rows) {
    const repo = String(r.repo);
    const runKey = String(r.run_key);
    const g = byRepo.get(normaliseRepo(repo)) ?? { spelling: null, live: [], liveRows: [], rev: 0 };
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
      g.live.push(row);
      g.liveRows.push({ repo, runKey });
    }
    byRepo.set(normaliseRepo(repo), g);
  }
  for (const g of byRepo.values()) {
    if (!g.live.some((_, i) => g.liveRows[i]?.runKey !== toKey)) continue; // nothing live to move here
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
      [repo, toKey, m.mode, m.state, m.requested_at, m.granted_at, m.process_key, rev],
    );
  }
}

/** Tombstone every live/admitted lock row keyed by a key a restart is about to replace (the run is
 *  terminal, so its old lock could never be released by liveness once the tracked key moves on). */
export async function releaseRepoLocksOf(data: DataLayer, keys: string | null | undefined | readonly (string | null | undefined)[]): Promise<void> {
  const ids = [...new Set((Array.isArray(keys) ? keys : [keys]).filter((k): k is string => !!k))];
  if (ids.length === 0) return;
  await data
    .open()
    .tx((q) =>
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
      await data
        .open()
        .tx((q) => q.exec(`UPDATE "repo_locks" SET "rev" = COALESCE("rev", 0) + 1 WHERE "run_key" IN (${ids.map(() => "?").join(",")})`, ids));
    }
    return await fn();
  } finally {
    for (const k of ids) dec(fenced, k);
    if (repoKey) dec(fencedRepos, repoKey);
  }
}
