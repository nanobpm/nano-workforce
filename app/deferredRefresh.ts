// Periodic refresh of the Deferred read model (issue #2025). `refreshDeferredRepo` is the ONE
// list-and-sync step: the release gate's collect step and the poller's periodic pass both use it.
import { withKeyLock } from "./autoAccept.ts";
import { type DeferredIssue, deferredRevision, syncDeferredFollowUps } from "./deferredFollowUp.ts";
import { serialSync } from "./serialTx.ts";

/** The DB surface the refresh needs (`data.source().db`). */
export interface DeferredRefreshDb {
  run(sql: string, params?: unknown[]): unknown;
  all<T>(sql: string, params?: unknown[]): T[];
}

/** List a repo's open deferred follow-ups and reconcile its rows, under the per-repo
 *  `deferred-sync:` lock. The write revision is taken BEFORE the read, so a follow-up recorded while
 *  the list is in flight stays open. A failed listing throws before any row is touched. The revision
 *  read and the sync each run through the process-wide `serialSync` queue (GitHub I/O stays outside
 *  it), so neither can join — and be rolled back with — another handler's suspended `serialTx`. */
export async function refreshDeferredRepo(
  db: DeferredRefreshDb,
  github: { listOpenDeferred(repo: string): Promise<DeferredIssue[]> },
  repo: string,
): Promise<DeferredIssue[]> {
  return withKeyLock(`deferred-sync:${repo.trim().toLowerCase()}`, async () => {
    const asOfRev = await serialSync(() => deferredRevision(db));
    const listed = await github.listOpenDeferred(repo);
    await serialSync(() => syncDeferredFollowUps(db, repo, listed, asOfRev));
    return listed;
  });
}

/** How often the poller refreshes the Deferred page (one list call per repo with any row). */
export const DEFERRED_REFRESH_INTERVAL_MS = 30 * 60_000;

let lastRefreshAt: number | null = null;

/** Test hook: forget the last refresh so the next pass runs. */
export function resetDeferredRefreshForTests(): void {
  lastRefreshAt = null;
}

/** Refresh every repo with any row (open or closed, so an issue reopened on GitHub returns even
 *  after its repo's last open row closed), at most once per {@link DEFERRED_REFRESH_INTERVAL_MS} (the
 *  first pass after boot runs at once, so stale rows clear after a deployment). One repo failing
 *  leaves its rows unchanged and never stops the others. Returns the repos that failed, or null when
 *  the pass was not due. */
export async function pollDeferredRefresh(
  db: DeferredRefreshDb,
  github: { listOpenDeferred(repo: string): Promise<DeferredIssue[]> },
  now: number = Date.now(),
): Promise<{ refreshed: string[]; failed: string[] } | null> {
  if (lastRefreshAt !== null && now - lastRefreshAt < DEFERRED_REFRESH_INTERVAL_MS) return null;
  lastRefreshAt = now;
  const repos = db.all<{ repo: string }>("SELECT DISTINCT lower(repo) AS repo FROM deferred_followups ORDER BY 1").map((r) => r.repo);
  const refreshed: string[] = [];
  const failed: string[] = [];
  for (const repo of repos) {
    try {
      await refreshDeferredRepo(db, github, repo);
      refreshed.push(repo);
    } catch (err) {
      failed.push(repo);
      console.warn(`[deferred] refresh of ${repo} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { refreshed, failed };
}
