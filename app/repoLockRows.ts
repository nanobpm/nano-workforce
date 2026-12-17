// nano-workforce — leaf helpers over `repo_locks` rows (issue #1319). Kept dependency-free (no app
// imports) so intake paths (`startFeature`, `submitPr`) can call them without an import cycle.

import { AsyncLocalStorage } from "node:async_hooks";
import type { DataLayer } from "@nanobpm/urban";

/** Rebind every lock row keyed by any of `fromKeys` (a process key that is about to be replaced by the
 *  merge handoff, or a feature key a restart re-seeds) onto the run's stable identity `toKey`, so the
 *  reconciler can still resolve its liveness afterwards. Colliding rows on the same repo are COALESCED,
 *  never dropped: the surviving row keeps the strongest hold of all of them — `exclusive` if any was
 *  exclusive, `held` if any was held (with the earliest request/grant and a held row's delivery mark) —
 *  so a rebind can never weaken an in-flight exclusive hold into a shared or queued one. */
export async function rebindRepoLocks(data: DataLayer, fromKeys: string | readonly string[], toKey: string): Promise<void> {
  const sources = [...new Set(typeof fromKeys === "string" ? [fromKeys] : fromKeys)].filter((k) => k && k !== toKey);
  if (!toKey || sources.length === 0) return;
  await data.open().tx((q) => rebindRepoLocksIn(q, sources, toKey));
}

/** {@link rebindRepoLocks} inside a caller's transaction, so a caller can commit the rebind atomically
 *  with the write that replaces the old key (PR #1331 review: no crash window between the two). */
export async function rebindRepoLocksIn(q: LockTx, fromKeys: string | readonly string[], toKey: string): Promise<void> {
  const sources = [...new Set(typeof fromKeys === "string" ? [fromKeys] : fromKeys)].filter((k) => k && k !== toKey);
  if (!toKey || sources.length === 0) return;
  const keys = [toKey, ...sources];
  {
    const rows = await q.query(
      `SELECT "repo","run_key","mode","state","requested_at","granted_at","notified_at","rev" FROM "repo_locks" WHERE "run_key" IN (${keys.map(() => "?").join(",")})`,
      keys,
    );
    // Group by the case-folded repo identity, not the stored spelling: `O/R` and `o/r` are one
    // repository, so two spellings must coalesce into ONE row (else the reconciler sees two holds for
    // one runKey and a shared entry can shadow an exclusive one).
    const byRepo = new Map<string, { spelling: string; rows: LockRowShape[]; spellings: Set<string> }>();
    for (const r of rows) {
      const row = toRow(r);
      const k = repoLockKey(row.repo);
      const g = byRepo.get(k) ?? { spelling: row.repo, rows: [], spellings: new Set<string>() };
      // Prefer the target run's existing spelling so a rebind never renames the surviving row.
      if (String(r.run_key) === toKey) g.spelling = row.repo;
      g.rows.push(row);
      g.spellings.add(row.repo);
      byRepo.set(k, g);
    }
    for (const { spelling: repo, rows: group, spellings } of byRepo.values()) {
      const m = coalesceLockRows(group);
      // A fresh incarnation: any reconciler observation taken before this rebind no longer matches.
      const rev = Math.max(...group.map((g) => g.rev)) + 1;
      for (const sp of spellings) {
        await q.exec(`DELETE FROM "repo_locks" WHERE "repo" = ? AND "run_key" IN (${keys.map(() => "?").join(",")})`, [sp, ...keys]);
      }
      await q.exec(
        `INSERT INTO "repo_locks"("repo","run_key","mode","state","requested_at","granted_at","notified_at","rev") VALUES(?,?,?,?,?,?,?,?)`,
        [repo, toKey, m.mode, m.state, m.requested_at, m.granted_at, m.notified_at, rev],
      );
    }
  }
}

/** The transaction handle `data.open().tx` passes its callback. */
type LockTx = Parameters<Parameters<ReturnType<DataLayer["open"]>["tx"]>[0]>[0];

interface LockRowShape {
  repo: string;
  mode: string;
  state: string;
  requested_at: string;
  granted_at: string | null;
  notified_at: string | null;
  rev: number;
}

function str(v: unknown): string | null {
  return v == null ? null : String(v);
}

function toRow(r: Record<string, unknown>): LockRowShape {
  return {
    repo: String(r.repo),
    mode: String(r.mode),
    state: String(r.state),
    requested_at: String(r.requested_at),
    granted_at: str(r.granted_at),
    notified_at: str(r.notified_at),
    rev: Number(r.rev ?? 0) || 0,
  };
}

function minOf(vals: readonly (string | null)[]): string | null {
  const present = vals.filter((v): v is string => v != null);
  return present.length === 0 ? null : present.reduce((a, b) => (b < a ? b : a));
}

/** Merge colliding lock rows into the strongest single hold (exported for tests). */
export function coalesceLockRows(rows: readonly LockRowShape[]): Omit<LockRowShape, "repo" | "rev"> {
  const held = rows.filter((r) => r.state === "held");
  const isHeld = held.length > 0;
  return {
    // Mode comes from the GRANTED rows when any is held: a queued exclusive request must never be
    // promoted into a held exclusive lock that was never granted (it would break mutual exclusion).
    mode: (isHeld ? held : rows).some((r) => r.mode === "exclusive") ? "exclusive" : "shared",
    state: isHeld ? "held" : "queued",
    requested_at: minOf(rows.map((r) => r.requested_at)) ?? "",
    granted_at: isHeld ? minOf(held.map((r) => r.granted_at)) : null,
    // A merged hold is "delivered" if any held row was; a queued merge carries no delivery mark.
    notified_at: isHeld ? minOf(held.map((r) => r.notified_at)) : null,
  };
}

/** Release every lock row keyed by a process key that a restart is about to replace. The restarted run
 *  is terminal (that is what allows the restart), so its old-instance lock can never be released by
 *  liveness once the tracked key moves on — it would resolve `unknown` and block the repo forever. */
export async function releaseRepoLocksOf(data: DataLayer, keys: string | null | undefined | readonly (string | null | undefined)[]): Promise<void> {
  const ids = [...new Set((Array.isArray(keys) ? keys : [keys]).filter((k): k is string => !!k))];
  if (ids.length === 0) return;
  await data.open().tx((q) => q.exec(`DELETE FROM "repo_locks" WHERE "run_key" IN (${ids.map(() => "?").join(",")})`, ids));
}

// In-process reconciliation fence (PR #1331 review). A reopen moves a run's identity through several
// writes (owner reset → lock rebind → false-landing retraction); between them the read model can still
// report the run `ended` (terminal row, or a `merged` audit not yet retracted). A fenced key is never
// released or granted against by the reconciler, and entering the fence bumps the incarnation of every
// row under the keys, so a release planned from an observation taken BEFORE the fence fails its CAS.
const fenced = new Map<string, number>();
// Repos with an open fence. A reopening run may hold NO lock row (an implicit legacy holder) yet read
// as `ended`/`merged` mid-reopen, so the reconciler plans no grants in a fenced repo at all.
const fencedRepos = new Map<string, number>();
// Fence-entry sequence (PR #1331 review): every repo fence entry stamps the repo with a fresh, monotonic
// sequence number, so a reconciler pass can tell a fence that started AND finished while it awaited
// (no longer open, but its snapshot is stale) from a quiet repo.
let fenceSeq = 0;
const repoFenceEntered = new Map<string, number>();

/** The current fence-entry sequence; capture it before reading a snapshot. */
export function lockFenceSeq(): number {
  return fenceSeq;
}

/** Has `repo` been fenced since sequence `since` (open now, or entered — and maybe left — after it)? */
export function repoFencedSince(repo: string, since: number): boolean {
  return isRepoLockFenced(repo) || (repoFenceEntered.get(repoLockKey(repo)) ?? 0) > since;
}

function inc(m: Map<string, number>, k: string): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}
function dec(m: Map<string, number>, k: string): void {
  const n = (m.get(k) ?? 1) - 1;
  if (n <= 0) m.delete(k);
  else m.set(k, n);
}

/** Is a {@link withLockFence} open on `repo` right now? */
export function isRepoLockFenced(repo: string): boolean {
  return (fencedRepos.get(repoLockKey(repo)) ?? 0) > 0;
}

/** Is `runKey` inside a {@link withLockFence} right now? */
export function isLockFenced(runKey: string): boolean {
  return (fenced.get(runKey) ?? 0) > 0;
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
  const repoKey = repo ? repoLockKey(repo) : null;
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

// Per-repo ADMISSION mutex (PR #1331 review, operator decision): every path that admits a run into a
// repo (submitPr, startFeature, a reopen) and every reconciler grant decision for that repo run under
// ONE in-process mutex keyed on the case-insensitive repo identity. So no run can be admitted between
// the reconciler reading a repo's in-flight set and committing a grant from it, and a reopen's whole
// window (instance creation → owner reset → rebind → fence) is atomic to the reconciler.
const admissionChains = new Map<string, Promise<void>>();
const admissionHeld = new AsyncLocalStorage<ReadonlySet<string>>();

/** The ONE repository identity for lock grouping, fences and admission: `owner/name`, case-folded. */
export function repoLockKey(repo: string): string {
  return repo.trim().toLowerCase();
}

/** Run `fn` holding the admission mutex of `repo` (re-entrant within the same async context). */
export function withRepoAdmission<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = repoLockKey(repo);
  const held = admissionHeld.getStore();
  if (held?.has(key)) return fn();
  const next = new Set(held ?? []);
  next.add(key);
  const body = () => admissionHeld.run(next, fn);
  const prev = admissionChains.get(key) ?? Promise.resolve();
  const run = prev.then(body, body);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  admissionChains.set(key, tail);
  tail.then(() => {
    if (admissionChains.get(key) === tail) admissionChains.delete(key);
  });
  return run;
}

/** Run `fn` under the admission mutex of `repo` ONLY if it is free right now (or already held by this
 *  async context); otherwise skip it and resolve `undefined`. The reconciler uses this so a busy repo is
 *  retried on the next pass instead of blocking the poller behind an admission's unbounded I/O. */
export function tryRepoAdmission<T>(repo: string, fn: () => Promise<T>): Promise<T | undefined> {
  const key = repoLockKey(repo);
  if (!admissionHeld.getStore()?.has(key) && admissionChains.has(key)) return Promise.resolve(undefined);
  return withRepoAdmission(repo, fn);
}
