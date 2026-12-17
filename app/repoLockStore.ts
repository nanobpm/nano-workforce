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
import { parsePr } from "./prParse.ts";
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

/** A shared PR-run hold set aside while its PR waits on dependencies (`waiting_deps`, issue #1316
 *  review): holding it there can deadlock (PR A holds shared waiting on PR B, an exclusive run X queues
 *  behind A, and B's convergence acquire queues behind X). Not live — the grant rule ignores it — but the
 *  row keeps the run lock-aware (never an implicit legacy holder), and only a parked row is revived by
 *  {@link reacquireParkedPrRunLock} when the dependencies clear. Any release finalises it. */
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
  const all = rows ?? (await rowsFor(data, repo));
  // Any row (live, released tombstone, or admitted) marks its run lock-aware — never a legacy holder.
  const locked = new Set(all.map((r) => r.run_key));
  // But only a LIVE lock covers its linked PR: once released, the PR run is unprotected and counts.
  // A PARKED parent hold (set aside while its PR waits on dependencies) still owns its PR: the PR run is
  // lock-aware through it and must not be counted as an implicit holder of the very hold it gave up.
  const liveLocked = new Set(all.filter((r) => isLive(r.state) || r.state === PARKED).map((r) => r.run_key));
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
  const ownedPrs = new Set(features.filter((f) => liveLocked.has(f.feature_key) && f.pr_key).map((f) => String(f.pr_key)));
  const out: string[] = [];
  for (const f of features) if (featureActive.has(f.derived_status) && !locked.has(f.feature_key)) out.push(f.feature_key);
  for (const p of prs) if (prActive.has(p.derived_status) && !locked.has(p.pr_key) && !ownedPrs.has(p.pr_key)) out.push(p.pr_key);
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

/** Re-run the grant rule for `repo`, persist the grants, un-park the granted feature runs, and publish
 *  `lock-granted` to each. Caller holds the repo mutex. Returns the run keys granted by this pass. */
async function regrant(data: DataLayer, engine: EngineClient | null, repo: string, ts: string, self?: string): Promise<string[]> {
  const rows = await rowsFor(data, repo);
  const live = rows.filter((r) => isLive(r.state));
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

/** Whether `processKey` is still the live incarnation of run `runKey` — a feature run (its
 *  `feature_runs` row) or a PR run (its `pull_requests` row, issue #1316). A run with neither row is
 *  not fenced; a terminal run, one re-seeded/handed to a different instance, or one whose key is not
 *  published yet (cleared mid-redispatch) is not live — an exact match is required, so a cancelled or
 *  superseded instance's delayed acquire can never create, requeue, or bind the lock. The new
 *  incarnation retries through its re-check timer (or the wake published once its key is bound). */
async function isLiveIncarnation(data: DataLayer, runKey: string, processKey: string): Promise<{ live: boolean; prRun: boolean }> {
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
  return { live: true, prRun: false };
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

/** The current owner (`pull_requests.process_key`) of PR run `prKey`, as a string ("" when none). */
async function prOwnerOf(data: DataLayer, prKey: string): Promise<string> {
  const cur = await data.open().query<{ process_key: string | number | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]);
  return cur[0]?.process_key == null ? "" : String(cur[0].process_key);
}

/** The OTHER repos (than `homeRepo`) on which a feature run retains a live parent hold for PR run
 *  `prKey` — a cross-repository feature PR (issue #1364 review): the parent locks the ISSUE's repo while
 *  its PR lives in another, so a release scoped to the PR's repo alone would leak that hold. */
async function crossRepoParentRepos(data: DataLayer, homeRepo: string, prKey: string): Promise<string[]> {
  const rows = await data.open().query<{ repo: string }>(
    `SELECT DISTINCT "repo" FROM "repo_locks" WHERE "state" IN ('held','queued','${PARKED}') AND "run_key" != ?
       AND "run_key" IN (SELECT "feature_key" FROM "feature_runs" WHERE "pr_key" = ?)`,
    [prKey, prKey],
  );
  const home = normaliseRepo(homeRepo).toLowerCase();
  const out = new Set<string>();
  for (const { repo } of rows) {
    const r = normaliseRepo(repo);
    if (r.toLowerCase() !== home) out.add(r);
  }
  return [...out];
}

/** Release the parent holds retained for PR run `prKey` on every repo OTHER than `homeRepo`, each under
 *  ITS repo's mutex (taken one at a time, never nested, so no lock-order deadlock), and grant whoever is
 *  next there. Same `force` semantics as {@link releaseRetainingParents}. Returns the rows released. */
async function releaseCrossRepoParents(
  data: DataLayer,
  engine: EngineClient | null,
  homeRepo: string,
  prKey: string,
  force: boolean,
  expectedOwner?: string,
): Promise<number> {
  if (!parsePr(prKey)) return 0;
  let n = 0;
  for (const repo of await crossRepoParentRepos(data, homeRepo, prKey)) {
    n += await withKeyLock(lockKey(repo), async () => {
      // Fence a forced (cancel-door) release on the PR owner INSIDE this repo's critical section
      // (issue #1364 review): a successor published while we waited for this mutex keeps its cover.
      if (expectedOwner !== undefined && (await prOwnerOf(data, prKey)) !== expectedOwner) return 0;
      const released = await releaseRetainingParents(data, repo, prKey, force);
      if (released > 0) await regrant(data, engine, repo, new Date().toISOString());
      return released;
    });
  }
  return n;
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
  return withKeyLock(lockKey(input.repo), async () => {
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
    await db.exec(
      `INSERT INTO "repo_locks" ("repo","run_key","mode","state","requested_at","granted_at","process_key") VALUES (?,?,?,'queued',?,NULL,?)
       ON CONFLICT("repo","run_key") DO UPDATE SET "mode" = excluded."mode", "state" = 'queued',
         "requested_at" = excluded."requested_at", "granted_at" = NULL, "process_key" = excluded."process_key"
       WHERE "repo_locks"."state" = '${ADMITTED}'
          -- A released row is FINAL for its bound incarnation: a delayed duplicate acquire from the same
          -- process must not revive it (e.g. while that run waits on an operator after lock-release-blocked).
          -- Only an unbound (pre-173) row, an unfenced acquire, or a NEW incarnation (below) may requeue it.
          OR ("repo_locks"."state" = '${RELEASED}' AND ("repo_locks"."process_key" IS NULL OR excluded."process_key" IS NULL))
          OR (excluded."process_key" IS NOT NULL AND "repo_locks"."process_key" IS NOT NULL AND "repo_locks"."process_key" != excluded."process_key"
              AND NOT (? AND "repo_locks"."state" IN ('held','queued')))`,
      [input.repo, input.runKey, input.mode, ts, pk, isPrRun ? 1 : 0],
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

/** Release (idempotently) `runKey`'s lock on `repo` and grant whoever is next. Returns the run keys granted.
 *
 *  `retainWhileChildPrLive` (the feature run's own `lock-release`, issue #1316 review): a feature run
 *  whose PR run is still in flight RETAINS its hold — and its mode — until that PR settles, so an
 *  exclusive feature's PR never loses exclusive protection. The PR's terminal release (below) frees it.
 *  Releasing a PR run (`runKey` a PR key) also frees any parent hold retained for it once the PR has
 *  settled. */
export async function releaseRepoLock(
  data: DataLayer,
  engine: EngineClient | null,
  input: { repo: string; runKey: string; processKey?: string | null; now?: string; retainWhileChildPrLive?: boolean; fencePrOwner?: boolean },
): Promise<{ released: boolean; granted: string[]; retained?: boolean }> {
  const ts = input.now ?? new Date().toISOString();
  input = { ...input, repo: normaliseRepo(input.repo) };
  const home = await withKeyLock(lockKey(input.repo), async () => {
    // PR-owner fence, UNDER the mutex (issue #1316 review): a PR run's lock follows the RUN, so once a
    // successor instance owns the PR its (possibly not yet adopted) hold must survive the predecessor's
    // cancel — a check made before the mutex can be overtaken by the successor's publish.
    if (input.fencePrOwner && input.processKey) {
      const owner = (await data.open().query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [input.runKey]))[0];
      if (owner && owner.process_key != null && String(owner.process_key) !== input.processKey) return { released: false, granted: [] };
    }
    if (input.retainWhileChildPrLive) {
      const child = await childPrOf(data, input.runKey);
      if (child && child !== input.runKey && (await isPrRunLive(data, child))) return { released: false, granted: [], retained: true };
    }
    // Incarnation fence: a release that names its process only clears a row it owns (or an unbound
    // one), so a superseded instance's late release never frees its replacement's lock.
    const pk = input.processKey ?? null;
    const guard = pk ? ` AND ("process_key" IS NULL OR "process_key" = ?)` : "";
    const res = await data.open().exec(
      `UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'${guard}`,
      [input.repo, input.runKey, ...(pk ? [pk] : [])],
    );
    const parents = await releaseRetainingParents(data, input.repo, input.runKey, false);
    const granted = await regrant(data, engine, input.repo, ts);
    return { released: res.changed + parents > 0, granted, proceed: true };
  });
  if (!("proceed" in home)) return home;
  // A cross-repository feature PR's parent hold lives on the issue's repo (issue #1364 review): free it
  // under that repo's own mutex once this one is dropped. Gated on the PR having settled, as above.
  const cross = await releaseCrossRepoParents(data, engine, input.repo, input.runKey, false);
  return { released: home.released || cross > 0, granted: home.granted };
}

/**
 * Release every lock held or queued by the run behind `processKey` (a feature run's `feature_key`, or a
 * PR run's `pr_key`) — the `nwf cancel` path, so a terminated instance never leaks its lock.
 */
export async function releaseRepoLocksForProcess(data: DataLayer, engine: EngineClient | null, processKey: string): Promise<number> {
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
    const n = await withKeyLock(lockKey(r), async () => {
      // Re-fence ownership UNDER the mutex: a successor may have been published (and adopted the row)
      // between the owner read above and here — its live hold and parent cover must survive.
      const cur = await db.query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]);
      if (String(cur[0]?.process_key ?? "") !== processKey) return 0;
      const own = await db.exec(`UPDATE "repo_locks" SET "state" = '${RELEASED}' WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" != '${RELEASED}'`, [r, prKey]);
      const parents = await releaseRetainingParents(data, r, prKey, true);
      await regrant(data, engine, r, new Date().toISOString());
      return own.changed + parents;
    });
    released += n;
    // Cross-repository parent cover (issue #1364 review), under each repo's own mutex. Forced like the
    // home-repo release, but fenced on this process still owning the PR run inside EACH repo's mutex.
    released += await releaseCrossRepoParents(data, engine, r, prKey, true, processKey);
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
  const rows = await db.query<{ run_key: string }>(
    `SELECT l."run_key" FROM "repo_locks" l WHERE l."state" != '${RELEASED}' AND (
        (l."process_key" = ? AND NOT EXISTS (SELECT 1 FROM "pull_requests" p WHERE p."pr_key" = l."run_key" AND p."process_key" IS NOT NULL AND p."process_key" != ?))
     OR (l."process_key" IS NULL AND l."run_key" IN (SELECT "feature_key" FROM "feature_runs" WHERE "process_key" = ?))
     OR l."run_key" IN (SELECT "pr_key" FROM "pull_requests" WHERE "process_key" = ?)
     OR l."run_key" IN (SELECT f."feature_key" FROM "feature_runs" f JOIN "pull_requests" p ON p."pr_key" = f."pr_key" WHERE p."process_key" = ?))`,
    [processKey, processKey, processKey, processKey, processKey],
  );
  // A parent hold deliberately RETAINED for a still-live child PR run owned by ANOTHER instance is not a
  // leak of this process (issue #1316 review): it now covers that PR and is freed when the PR settles.
  let n = 0;
  for (const { run_key } of rows) {
    const child = await childPrOf(data, run_key);
    if (child && child !== run_key && (await isPrRunLive(data, child))) {
      const owner = (await db.query<{ process_key: string | null }>(`SELECT "process_key" FROM "pull_requests" WHERE "pr_key" = ?`, [child]))[0];
      if (owner?.process_key != null && String(owner.process_key) !== processKey) continue;
    }
    n++;
  }
  return n;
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

/** The run a lock job acts for (issue #1316): a feature run locks under its `featureKey`; a PR run
 *  (convergence-loop / merge-loop) under its `prKey`. `featureKey` wins when both are in scope. */
export function lockRunKeyOf(vars: { featureKey?: string | null; prKey?: string | null }): string | null {
  const key = vars.featureKey || vars.prKey;
  return typeof key === "string" && key.trim() !== "" ? key : null;
}

/**
 * The live lock that already covers PR run `prKey` on behalf of its owning feature run (issue #1316):
 * a feature run with `converge` hands its PR to the convergence loop while it still HOLDS its repo lock
 * (released only after its converge cell). The PR run is that feature run's own handoff — it must not
 * queue a second request, or an exclusive feature run would deadlock waiting on its own child. Returns
 * the owning run key, or null when the PR run must lock in its own right.
 */
export async function coveringRunFor(data: DataLayer, repo: string, prKey: string): Promise<string | null> {
  const rows = await data
    .open()
    .query<{ run_key: string }>(
      `SELECT l."run_key" FROM "repo_locks" l JOIN "feature_runs" f ON f."feature_key" = l."run_key"
        WHERE l."repo" = ? COLLATE NOCASE AND l."state" IN ('held','queued') AND f."pr_key" = ? AND l."run_key" != ?`,
      [normaliseRepo(repo), prKey, prKey],
    );
  return rows[0]?.run_key ?? null;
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
  input: { repo: string; prKey: string; processKey: string | null },
): Promise<"granted" | "fenced" | "uncovered"> {
  const repo = normaliseRepo(input.repo);
  return withKeyLock(lockKey(repo), async () => {
    if (!(await coveringRunFor(data, repo, input.prKey))) return "uncovered";
    if (!input.processKey) return "fenced";
    const exists = await data.open().query<{ pr_key: string }>(`SELECT "pr_key" FROM "pull_requests" WHERE "pr_key" = ?`, [input.prKey]);
    if (exists.length === 0) return "fenced";
    return (await isLiveIncarnation(data, input.prKey, input.processKey)).live ? "granted" : "fenced";
  });
}

/**
 * Hand a PR run's live lock to the instance that now owns the run (issue #1316): `startMerge` moves the
 * PR run from its convergence-loop instance to a merge-loop instance, so the lock row's incarnation
 * binding follows it — otherwise `nwf cancel` of the merge-loop instance (which releases by process key)
 * would never find the lock and it would leak. Idempotent; a released row is left released.
 */
export async function rebindRepoLock(data: DataLayer, input: { repo: string; runKey: string; processKey: string }): Promise<void> {
  const repo = normaliseRepo(input.repo);
  await withKeyLock(lockKey(repo), async () => {
    await data
      .open()
      .exec(`UPDATE "repo_locks" SET "process_key" = ? WHERE "repo" = ? COLLATE NOCASE AND "run_key" = ? AND "state" IN ('held','queued')`, [
        input.processKey,
        repo,
        input.runKey,
      ]);
  });
}

/** Release PR run `prKey`'s lock on its terminal edge (merged / abandoned — issue #1316). Unfenced: a
 *  terminal PR run releases whichever incarnation holds it. A malformed key is a no-op. */
export async function releasePrRunLock(data: DataLayer, engine: EngineClient | null, prKey: string): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return false;
  return (await releaseRepoLock(data, engine, { repo: pr.repo, runKey: prKey })).released;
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
  const home: ParkOutcome = await withKeyLock(lockKey(repo), async () => {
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
    if (res.changed > 0) await regrant(data, engine, repo, now ?? new Date().toISOString());
    return res.changed > 0 ? "parked" : "kept";
  });
  if (home === "stale") return home;
  // A cross-repository feature PR's parent hold lives in the ISSUE's repo (issue #1364 review): park it
  // there too, under THAT repo's mutex, re-fenced on the (post-move) stage and the owner, so a waiter
  // queued behind it there is granted instead of deadlocking on the PR's dependency/lane wait.
  const stage = expect.moveTo ?? expect.status;
  const owner = expect.processKey == null ? "" : String(expect.processKey);
  let parked = home === "parked";
  for (const other of await crossRepoParentRepos(data, repo, prKey)) {
    const changed = await withKeyLock(lockKey(other), async () => {
      const db = data.open();
      const cur = (await db.query<{ status: string }>(`SELECT "status" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]))[0];
      if (!cur || cur.status !== stage || (await prOwnerOf(data, prKey)) !== owner) return 0;
      const res = await db.exec(
        `UPDATE "repo_locks" SET "state" = '${PARKED}', "granted_at" = NULL WHERE "repo" = ? COLLATE NOCASE AND ${PR_HOLD_KEYS} AND "mode" = 'shared' AND "state" IN ('held','queued')`,
        [other, prKey, prKey],
      );
      if (res.changed > 0) await regrant(data, engine, other, now ?? new Date().toISOString());
      return res.changed;
    });
    if (changed > 0) parked = true;
  }
  return parked ? "parked" : "kept";
}

/** Take back the parent holds PR run `prKey` retains in repos OTHER than `homeRepo` (a cross-repository
 *  feature PR — issue #1364 review), each under its own repo's mutex (never nested). Refused (false)
 *  while the PR sits in a hold-parking stage when `refuseParking`. True once every such row holds. */
async function reacquireCrossRepoParents(
  data: DataLayer,
  engine: EngineClient | null,
  homeRepo: string,
  prKey: string,
  ts: string,
  refuseParking: boolean,
): Promise<boolean> {
  let all = true;
  for (const other of await crossRepoParentRepos(data, homeRepo, prKey)) {
    const ok = await withKeyLock(lockKey(other), async () => {
      if (refuseParking) {
        const cur = (await data.open().query<{ status: string }>(`SELECT "status" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]))[0];
        if (cur && HOLD_PARKING_STAGES.has(cur.status)) return false;
      }
      return reacquireUnderMutex(data, engine, other, prKey, ts);
    });
    if (!ok) all = false;
  }
  return all;
}

/** Take back PR run `prKey`'s hold (its own row and any parked parent hold covering it) as it leaves a
 *  dependency wait (issue #1316 review): a parked row is re-queued (at the back — it gave up its place)
 *  and the grant rule re-run. True when every such row holds the lock now, or there is no lock-aware row
 *  to take back (a legacy run, or one already released); false while one still waits — the caller keeps
 *  the PR waiting and retries on its next pass (the request keeps its place). Idempotent, so every path
 *  that resumes work after a dependency wait (deps cleared, or a human answer after its timeout) can
 *  gate on it. */
export async function reacquireParkedPrRunLock(data: DataLayer, engine: EngineClient | null, prKey: string, now?: string): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return true;
  const repo = normaliseRepo(pr.repo);
  const ts = now ?? new Date().toISOString();
  const cross = await reacquireCrossRepoParents(data, engine, repo, prKey, ts, false);
  const home = await withKeyLock(lockKey(repo), () => reacquireUnderMutex(data, engine, repo, prKey, ts));
  return cross && home;
}

/** Claim the repo lock for merge-loop remediation work (`pr.merge-stall-probe` — issue #1316 review):
 *  like {@link reacquireParkedPrRunLock}, but refused while the PR sits in a hold-parking stage
 *  ({@link HOLD_PARKING_STAGES}), checked under the same mutex the poller parks under. Otherwise the
 *  probe could take the hold back and dispatch CI-fix / rebase work that the poller's next parking pass
 *  strips of its lock. False → keep waiting (the poller leaves the stage once the lock is back). */
export async function claimMergeWorkLock(data: DataLayer, engine: EngineClient | null, prKey: string, now?: string): Promise<boolean> {
  const pr = parsePr(prKey);
  if (!pr) return true;
  const repo = normaliseRepo(pr.repo);
  const ts = now ?? new Date().toISOString();
  if (!(await reacquireCrossRepoParents(data, engine, repo, prKey, ts, true))) return false;
  return withKeyLock(lockKey(repo), async () => {
    const cur = (await data.open().query<{ status: string }>(`SELECT "status" FROM "pull_requests" WHERE "pr_key" = ?`, [prKey]))[0];
    if (cur && HOLD_PARKING_STAGES.has(cur.status)) return false;
    return reacquireUnderMutex(data, engine, repo, prKey, ts);
  });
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
  if (!(await reacquireCrossRepoParents(data, engine, repo, prKey, now ?? new Date().toISOString(), true))) return false;
  return withKeyLock(lockKey(repo), async () => {
    const ts = now ?? new Date().toISOString();
    const db = data.open();
    if (!(await fenced())) return false;
    if (laneHeld && (await laneHeld())) return false;
    if (!(await reacquireUnderMutex(data, engine, repo, prKey, ts))) return false;
    const res = await db.exec(`UPDATE "pull_requests" SET "status" = 'merging', "updated_at" = ? WHERE "pr_key" = ? AND "status" = 'waiting_merge'`, [ts, prKey]);
    // A zero-row update is only a success when it is this owner's own (verified) idempotent claim.
    return res.changed > 0 || (await fenced());
  });
}

async function reacquireUnderMutex(data: DataLayer, engine: EngineClient | null, repo: string, prKey: string, ts: string): Promise<boolean> {
  const db = data.open();
  await db.exec(`UPDATE "repo_locks" SET "state" = 'queued', "requested_at" = ? WHERE "repo" = ? COLLATE NOCASE AND ${PR_HOLD_KEYS} AND "state" = '${PARKED}'`, [
    ts,
    repo,
    prKey,
    prKey,
  ]);
  const keys = new Set((await db.query<{ feature_key: string }>(`SELECT "feature_key" FROM "feature_runs" WHERE "pr_key" = ?`, [prKey])).map((r) => r.feature_key));
  keys.add(prKey);
  const mine = (await rowsFor(data, repo)).filter((r) => keys.has(r.run_key) && isLive(r.state));
  if (mine.length === 0) return true;
  if (mine.some((r) => r.state === "queued")) await regrant(data, engine, repo, ts, prKey);
  return (await rowsFor(data, repo)).filter((r) => keys.has(r.run_key) && isLive(r.state)).every((r) => r.state === "held");
}
