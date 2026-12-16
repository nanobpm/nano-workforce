// nano-workforce — leaf helpers over `repo_locks` rows (issue #1319). Kept dependency-free (no app
// imports) so intake paths (`startFeature`, `submitPr`) can call them without an import cycle.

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
  const keys = [toKey, ...sources];
  await data.open().tx(async (q) => {
    const rows = await q.query(
      `SELECT "repo","mode","state","requested_at","granted_at","notified_at","rev" FROM "repo_locks" WHERE "run_key" IN (${keys.map(() => "?").join(",")})`,
      keys,
    );
    const byRepo = new Map<string, LockRowShape[]>();
    for (const r of rows) {
      const row = toRow(r);
      byRepo.set(row.repo, [...(byRepo.get(row.repo) ?? []), row]);
    }
    for (const [repo, group] of byRepo) {
      const m = coalesceLockRows(group);
      // A fresh incarnation: any reconciler observation taken before this rebind no longer matches.
      const rev = Math.max(...group.map((g) => g.rev)) + 1;
      await q.exec(`DELETE FROM "repo_locks" WHERE "repo" = ? AND "run_key" IN (${keys.map(() => "?").join(",")})`, [repo, ...keys]);
      await q.exec(
        `INSERT INTO "repo_locks"("repo","run_key","mode","state","requested_at","granted_at","notified_at","rev") VALUES(?,?,?,?,?,?,?,?)`,
        [repo, toKey, m.mode, m.state, m.requested_at, m.granted_at, m.notified_at, rev],
      );
    }
  });
}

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
