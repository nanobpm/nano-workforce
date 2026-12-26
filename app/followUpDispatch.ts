// The ONE replay-safe follow-up dispatch loop (issue #1259), shared by the harvested follow-ups
// (app/followUps.ts) and the auto-accept follow-up (app/autoAccept.ts `pollAutoAcceptFollowUps`) —
// one implementation of backoff, claim-before-start, and replay recovery. Leaf module (it imports only
// the write queue) so both callers can depend on it without an import cycle.
import type { DataLayer } from "@nanobpm/urban";
import { serialSync } from "./serialTx.ts";

/** ONE follow-up write of a poller pass, committed through the process-wide write queue (PR #2022
 *  review): the pass shares its SQLite connection with every handler, so an unqueued write made while a
 *  `serialTx` is suspended joins that transaction and is lost when it rolls back. GitHub/engine I/O stays
 *  outside the queue. */
export function persistFollowUp(data: DataLayer, sql: string, params: Array<string | number | null>): Promise<{ changes: number }> {
  return serialSync(() => ({ changes: Number(data.source().db.run(sql, params).changes) }));
}

export interface FollowUpDispatchDeps {
  /** Start the follow-up run (admission + `startFeature`). Injectable for tests. `epicKey` is the epic
   *  the parent run belongs to (issue #1409): the started run joins it and respects its dependency gates. */
  start(issueRef: string, baseBranch: string, autoMerge: boolean, converge?: boolean, epicKey?: string | null): Promise<void>;
  /** Replay guard: has a follow-up run for `issueRef` been launched at/after `sinceIso` (a start whose
   *  `dispatched_at` stamp was lost)? When true the row is stamped dispatched instead of restarted. */
  launchedSince?(issueRef: string, sinceIso: string): Promise<boolean>;
  /** Merge probe for a PR whose row is not `merged` (e.g. a review-only run left at `converged` that the
   *  operator merged on GitHub — no merge pass scans it). Absent → only `merged` rows dispatch. */
  isMerged?(prKey: string): Promise<boolean>;
  /** Where a failed start is reported (default: console.warn). */
  log?(msg: string): void;
}

/** Upper bound on the retry backoff for a failing follow-up start. */
export const MAX_FOLLOWUP_BACKOFF_MS = 60 * 60_000;

/** Pure: how long after its last failed attempt a follow-up becomes eligible again — exponential from
 *  one minute, capped at an hour. A follow-up is NEVER parked for good: an outage of any length
 *  dispatches it once GitHub/the engine recovers (the last error stays visible on the row). */
export function followUpBackoffMs(attempts: number): number {
  if (!Number.isFinite(attempts) || attempts <= 0) return 0;
  return Math.min(MAX_FOLLOWUP_BACKOFF_MS, 60_000 * 2 ** Math.min(attempts - 1, 20));
}

/** Default bound on each per-candidate probe (`eligible`, `skip`, `launchedSince`): one slow GitHub or
 *  engine read times out, is recorded as a failed attempt (so the existing backoff paces its re-probe on
 *  a later tick), and the loop moves on to the next candidate. */
export const FOLLOWUP_PROBE_TIMEOUT_MS = 30_000;

/** Pure: a canonical `owner/repo#N` follow-up reference. Anything else (blank, a bare `#N`, a URL that
 *  slipped through) has no issue to dispatch. */
export function isFollowUpIssueRef(ref: string | null | undefined): boolean {
  return typeof ref === "string" && /^[^\s/#]+\/[^\s/#]+#\d+$/.test(ref);
}

/** Race `p` against a deadline; the timer is always cleared. */
async function withProbeTimeout<V>(p: Promise<V>, ms: number, what: string): Promise<V> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} probe timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface DispatchCandidate {
  issueRef: string;
  label: string;
  baseBranch: string;
  autoMerge: boolean;
  converge: boolean;
  /** The parent run's epic (issue #1409); null/absent when the parent is no epic member. */
  epicKey?: string | null;
  attempts: number;
  lastAttemptAt: string | null;
  claimedAt: string | null;
}

/** The shared dispatch loop: backoff on failed starts, a claim stamp before each start, and replay
 *  recovery (a run launched since the claim is stamped instead of restarted). `eligible` is checked
 *  after the backoff gate (e.g. the auto-accept merge probe); `skip` lets a caller retire a row whose
 *  issue closed or that already has a live run. */
export async function runFollowUpDispatches<T extends DispatchCandidate>(
  candidates: readonly T[],
  deps: FollowUpDispatchDeps,
  ops: {
    now: Date;
    /** Per-probe deadline (default {@link FOLLOWUP_PROBE_TIMEOUT_MS}). */
    probeTimeoutMs?: number;
    eligible?(c: T): Promise<boolean>;
    skip?(c: T): Promise<string | null>;
    /** The writes are awaited, so a caller can commit them through the write queue (`serialSync`). */
    claim(c: T): unknown;
    done(c: T): unknown;
    skipped?(c: T, reason: string): unknown;
    failed(c: T, msg: string): unknown;
  },
): Promise<number> {
  const log = deps.log ?? ((m: string) => console.warn(m));
  const ms = ops.probeTimeoutMs ?? FOLLOWUP_PROBE_TIMEOUT_MS;
  let dispatched = 0;
  for (const c of candidates) {
    // A candidate with no issue reference is not applicable: retire it via `skipped` when the caller
    // has a terminal state, else flag it ONCE (first attempt) and never retry it — it never gates or
    // delays a valid sibling and never re-fails every tick.
    if (!isFollowUpIssueRef(c.issueRef)) {
      if (ops.skipped) await ops.skipped(c, "no issue reference");
      else if (c.attempts === 0) {
        log(`${c.label}: no issue reference — not dispatched`);
        await ops.failed(c, "no issue reference");
      }
      continue;
    }
    const last = c.lastAttemptAt ? Date.parse(c.lastAttemptAt) : Number.NaN;
    if (Number.isFinite(last) && ops.now.getTime() - last < followUpBackoffMs(c.attempts)) continue;
    try {
      if (ops.eligible && !(await withProbeTimeout(ops.eligible(c), ms, "eligibility"))) continue;
      if (c.claimedAt && deps.launchedSince && (await withProbeTimeout(deps.launchedSince(c.issueRef, c.claimedAt), ms, "launch"))) {
        await ops.done(c);
        dispatched++;
        continue;
      }
      const why = ops.skip ? await withProbeTimeout(ops.skip(c), ms, "skip") : null;
      if (why !== null) {
        await ops.skipped?.(c, why);
        continue;
      }
      await ops.claim(c);
      await deps.start(c.issueRef, c.baseBranch, c.autoMerge, c.converge, c.epicKey ?? null);
      await ops.done(c);
      dispatched++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`${c.label} failed to start: ${msg}`);
      await ops.failed(c, msg);
    }
  }
  return dispatched;
}

