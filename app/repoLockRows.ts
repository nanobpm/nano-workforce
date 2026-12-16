// nano-workforce — leaf helpers over `repo_locks` rows (issue #1319). Kept dependency-free (no app
// imports) so intake paths (`startFeature`, `submitPr`) can call them without an import cycle.

import type { DataLayer } from "@nanobpm/urban";

/** Rebind every lock row keyed by a process key that is about to be replaced (the merge handoff
 *  re-points `pull_requests.process_key`) onto the run's stable identity, so the reconciler can still
 *  resolve its liveness afterwards. A row already present under `toKey` on the same repo wins. */
export async function rebindRepoLocks(data: DataLayer, fromKey: string, toKey: string): Promise<void> {
  if (!fromKey || fromKey === toKey) return;
  await data.open().tx(async (q) => {
    await q.exec(`UPDATE OR IGNORE "repo_locks" SET "run_key" = ? WHERE "run_key" = ?`, [toKey, fromKey]);
    await q.exec(`DELETE FROM "repo_locks" WHERE "run_key" = ?`, [fromKey]);
  });
}

/** Release every lock row keyed by a process key that a restart is about to replace. The restarted run
 *  is terminal (that is what allows the restart), so its old-instance lock can never be released by
 *  liveness once the tracked key moves on — it would resolve `unknown` and block the repo forever. */
export async function releaseRepoLocksOf(data: DataLayer, processKey: string | null | undefined): Promise<void> {
  if (!processKey) return;
  await data.open().tx((q) => q.exec(`DELETE FROM "repo_locks" WHERE "run_key" = ?`, [processKey]));
}
