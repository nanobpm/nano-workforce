// nano-workforce — read model of the per-repo lock for `nwf lock status` / `nwf status` (issue #1320).
//
// A pure projection over the ONE lock table (`repo_locks`, app/repoLockStore.ts) plus the implicit
// (legacy) shared holders the grant rule already counts (`implicitHolders`). It never writes and never
// re-implements the grant rule: queue positions are the FIFO order the rule uses (request time, then
// run key), and "waiting for" is the mode-aware blocker set (`lockBlockers`, beside the grant rule).

import type { DataLayer } from "@nanobpm/urban";
import { type LockMode, lockBlockers } from "./repoLock.ts";
import { implicitHolders, lockModeOf, normaliseRepo } from "./repoLockStore.ts";

export interface RepoLockHolderView {
  runKey: string;
  mode: LockMode;
  /** `true` for a run started before the lock shipped (no lock row): counted as a shared holder. */
  implicit: boolean;
  since: string | null;
  processInstanceKey: string | null;
}

export interface RepoLockWaiterView {
  runKey: string;
  mode: LockMode;
  /** 1-based FIFO queue position on the repo. */
  position: number;
  since: string;
  processInstanceKey: string | null;
  /** The run keys blocking this waiter: conflicting holders and conflicting requests queued ahead. */
  waitingFor: string[];
}

export interface RepoLockView {
  repo: string;
  holders: RepoLockHolderView[];
  queue: RepoLockWaiterView[];
  /** The exclusive request at the head of the repo (held or queued), or null. */
  exclusivePending: string | null;
  /** How many OTHER runs still hold the repo while `exclusivePending` waits (0 when none). */
  draining: number;
  /** One-line operator summary, e.g. `exclusive pending: o/r#12, draining 4 runs`. */
  summary: string;
}

interface Row {
  repo: string;
  run_key: string;
  mode: string;
  state: string;
  requested_at: string;
  granted_at: string | null;
  process_key: string | null;
}

const byFifo = (a: Row, b: Row): number =>
  a.requested_at !== b.requested_at ? (a.requested_at < b.requested_at ? -1 : 1) : a.run_key < b.run_key ? -1 : a.run_key > b.run_key ? 1 : 0;

/** Pure: build one repo's view from its live rows and its implicit holders. */
export function buildRepoLockView(repo: string, rows: readonly Row[], implicit: readonly string[]): RepoLockView {
  const live = rows.filter((r) => r.state === "held" || r.state === "queued");
  const withRow = new Set(live.map((r) => r.run_key));
  const held = live.filter((r) => r.state === "held").sort(byFifo);
  const holders: RepoLockHolderView[] = [
    ...held.map((r) => ({ runKey: r.run_key, mode: lockModeOf(r.mode), implicit: false, since: r.granted_at ?? r.requested_at, processInstanceKey: r.process_key ?? null })),
    ...implicit
      .filter((k) => !withRow.has(k))
      .map((k) => ({ runKey: k, mode: "shared" as const, implicit: true, since: null, processInstanceKey: null })),
  ];
  const blockers = lockBlockers(
    live.map((r) => ({ runKey: r.run_key, mode: lockModeOf(r.mode), state: r.state === "held" ? ("held" as const) : ("queued" as const), requestedAt: r.requested_at })),
    implicit,
  );
  const queue = live
    .filter((r) => r.state === "queued")
    .sort(byFifo)
    .map((r, i) => ({
      runKey: r.run_key,
      mode: lockModeOf(r.mode),
      position: i + 1,
      since: r.requested_at,
      processInstanceKey: r.process_key ?? null,
      waitingFor: blockers.get(r.run_key) ?? [],
    }));
  const heldExclusive = holders.find((h) => h.mode === "exclusive");
  const queuedExclusive = queue.find((q) => q.mode === "exclusive");
  const exclusivePending = heldExclusive ? null : (queuedExclusive?.runKey ?? null);
  const draining = exclusivePending ? holders.length : 0;
  const summary = heldExclusive
    ? `exclusive held: ${heldExclusive.runKey}${queue.length ? `, ${queue.length} queued` : ""}`
    : exclusivePending
      ? `exclusive pending: ${exclusivePending}, draining ${draining} run${draining === 1 ? "" : "s"}`
      : `${holders.length} shared holder${holders.length === 1 ? "" : "s"}${queue.length ? `, ${queue.length} queued` : ""}`;
  return { repo, holders, queue, exclusivePending, draining, summary };
}

/** Every repo with a live lock row (or only `repo`), sorted by repo. A repo with only implicit holders
 *  and no lock row is not listed (nothing contends for it). */
export async function repoLockViews(data: DataLayer, repo?: string | null): Promise<RepoLockView[]> {
  const filter = repo ? normaliseRepo(repo) : null;
  const rows = await data
    .open()
    .query<Row>(
      `SELECT "repo","run_key","mode","state","requested_at","granted_at","process_key" FROM "repo_locks" WHERE "state" IN ('held','queued')${filter ? ` AND "repo" = ? COLLATE NOCASE` : ""}`,
      filter ? [filter] : [],
    );
  const byRepo = new Map<string, Row[]>();
  for (const r of rows) {
    const k = normaliseRepo(r.repo);
    byRepo.set(k, [...(byRepo.get(k) ?? []), r]);
  }
  const out: RepoLockView[] = [];
  for (const [k, rs] of [...byRepo].sort(([a], [b]) => a.localeCompare(b))) {
    out.push(buildRepoLockView(k, rs, await implicitHolders(data, k)));
  }
  return out;
}
