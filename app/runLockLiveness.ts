// nano-workforce — the ONE run-liveness predicates for the repo lock (issue #1319, hoisted in #1366).
//
// Both lock decisions read them: stale-lock release (app/repoLockReconciler.ts) and the implicit
// legacy-holder snapshot the grant rule plans against (app/repoLockStore.ts `scanTrackedRuns`). Kept in
// a leaf module (no service.ts import) so the store can use them without an init-order cycle.
import type { DataLayer } from "@nanobpm/urban";
import { isFeatureDismissableTerminal } from "./featureReadModel.ts";
import { activeStatusesFor } from "./instanceTracking.ts";
import { DEQUEUED_OUTCOME, outstandingQueueEntry } from "./mergeAudit.ts";
import { OWNER_TERMINATED_COLUMN } from "./prTrackingReadModel.ts";
import { ORPHANED_STATUS } from "./reconcile.ts";

/** A run's liveness in the read model: `unknown` (no tracked record) is never released. */
export type RunLiveness = "live" | "ended" | "unknown";

const FEATURE_ACTIVE: readonly string[] = activeStatusesFor("feature_runs");
const PR_ACTIVE: readonly string[] = activeStatusesFor("pull_requests");

/** The PR-run fields {@link prLockLiveness} reads. */
export type PrLivenessRow = { derived_status: string; status?: string | null; [OWNER_TERMINATED_COLUMN]?: unknown };

/** The ONE feature-run liveness predicate (shared by stale-lock release and legacy-holder counting).
 *  Live while the instance is active, or while its handed-off PR is. With no tracked PR, a run is
 *  `ended` only when it is dismissable-terminal by the canonical {@link isFeatureDismissableTerminal}
 *  predicate; anything else — `converging`, or an `opened` run whose engine instance is not yet known
 *  settled (no `engine_completed_at`, issue #810) — is an unresolved handoff → `unknown` (never released
 *  without terminal evidence). Pass `pr` only when the PR is in the repo being decided (issue #1366): a
 *  cross-repository child PR locks its own repo and never keeps the parent's hold elsewhere alive; pass
 *  `foreignHandoff` when the run's `pr_key` names such a cross-repository PR. */
export function featureRunLiveness(
  run: { derived_status: string; pr_key?: string | null; converge?: unknown; engine_completed_at?: string | null },
  pr: PrLivenessRow | undefined,
  prQueued = false,
  foreignHandoff = false,
): RunLiveness {
  if (FEATURE_ACTIVE.includes(run.derived_status)) return "live";
  if (pr) return prLockLiveness(pr, prQueued);
  // A KNOWN handoff to a PR in ANOTHER repository (issue #1366 review) is not missing enrollment: once
  // the feature's own engine instance has completed, its local work in THIS repo has ended — the
  // foreign PR locks its own repo — so a `converging` row must not stay an implicit holder here.
  if (foreignHandoff && run.engine_completed_at != null) return "ended";
  // `orphaned` (engine reset / vanished instance, app/reconcile.ts) is an explicit terminal too.
  if (run.derived_status === ORPHANED_STATUS) return "ended";
  return isFeatureDismissableTerminal(run) ? "ended" : "unknown";
}

/** The ONE PR liveness predicate for lock release and legacy counting: live while the PR loop is
 *  active OR while its external landing-queue entry is still outstanding per the `merges` ledger — a
 *  cancelled/escalated PR can derive a terminal status while it still sits in the merge queue and can
 *  land, so its exclusive hold must survive until withdrawal. */
export function prLockLiveness(pr: PrLivenessRow, queued: boolean): RunLiveness {
  if (PR_ACTIVE.includes(pr.derived_status) || queued) return "live";
  // A reopened PR whose landing audit could not be retracted (unreadable GitHub state at reopen) derives
  // `merged` from the stale `merges` row while its base row is a fresh, active loop: the current
  // incarnation is unresolved, so it keeps its lock until the poller repairs the landing evidence.
  // A TERMINATED owner is no fresh loop: a PR that landed and whose loop was cancelled before
  // `pr.mark-merged` also keeps an active base status (`merging`), and with no queue entry outstanding
  // its hold would otherwise never be released, blocking every exclusive waiter on the repo.
  if (pr.derived_status === "merged" && !pr[OWNER_TERMINATED_COLUMN] && pr.status != null && PR_ACTIVE.includes(String(pr.status))) return "live";
  return "ended";
}

/** The PR keys among `prKeys` with an outstanding landing-queue entry (the `merges` ledger read
 *  {@link outstandingQueueEntry} applies, with no native-arm probe). Batched: a cheap SQL pre-filter
 *  (a queue attempt newer than the last landing) picks candidates, verified exactly in JS.
 *  A PR GitHub confirmed merged (`pr_merge_verifications`) is never queued: a queue landing is recorded
 *  there by `pr.mark-merged`, with no `merged` row in `merges` (issue #2099). */
export async function queuedPrKeys(data: DataLayer, prKeys: readonly string[], nowMs: number = Date.now()): Promise<Set<string>> {
  const out = new Set<string>();
  const db = data.open();
  const keys = [...new Set(prKeys)];
  for (let i = 0; i < keys.length; i += 500) {
    const chunk = keys.slice(i, i + 500);
    const ph = chunk.map(() => "?").join(",");
    const candidates = await db.query<{ pr_key: string }>(
      `SELECT "pr_key" FROM "merges" WHERE "pr_key" IN (${ph}) AND "pr_key" NOT IN (SELECT "pr_key" FROM "pr_merge_verifications") GROUP BY "pr_key"
         HAVING MAX(CASE WHEN "outcome" IN ('queued','enqueue-posted') THEN "id" END) > COALESCE(MAX(CASE WHEN "outcome" = 'merged' THEN "id" END), -1)`,
      chunk,
    );
    if (candidates.length === 0) continue;
    const cks = candidates.map((c) => c.pr_key);
    const rows = await db.query<{ id: unknown; pr_key: string; outcome: unknown; at: unknown; detail: unknown }>(
      `SELECT "id","pr_key","outcome","at","detail" FROM "merges" WHERE "pr_key" IN (${cks.map(() => "?").join(",")}) AND "outcome" IN ('queued','enqueue-posted','merged','${DEQUEUED_OUTCOME}')`,
      cks,
    );
    // Group once (PR #1613 review): each candidate reads only its own history, not the whole batch.
    const byPr = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byPr.get(r.pr_key);
      if (list) list.push(r);
      else byPr.set(r.pr_key, [r]);
    }
    for (const k of cks) {
      if (outstandingQueueEntry(byPr.get(k) ?? [], nowMs, { reclaimExpired: false }) !== null) out.add(k);
    }
  }
  return out;
}
