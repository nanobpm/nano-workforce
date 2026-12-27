// pr.mark-merged — the PR has landed (directly or via the merge queue). Record the terminal
// `merged` state; the merge audit trail is written by pr.merge, so this only closes the row out.
//
// Verify-before-terminal (issue #1221): every path into this task (direct merge, `merge-landed`,
// the landed-probe) converges here, so this is the ONE gate that refuses to record `merged` for a
// PR GitHub still reports as not merged. A definite "not merged" read throws — an engine incident
// on the merge loop (retryable once the PR really lands) instead of a silently orphaned open PR.
// An UNREADABLE state (transport hiccup / no transport) ALSO refuses (issue #1222): `merged` is
// written only on explicit GitHub confirmation. Issue #1713: a null read is retried in-worker with
// backoff and then fails the job as retryable; a false is re-read once (read-after-merge lag).
import type { AppJobHandler } from "@nanobpm/urban";
import { confirmMergedOnGitHub } from "../../app/github.ts";
import { retryingGithubWorker } from "../../app/githubTransient.ts";
import { recordMergeVerified } from "../../app/mergedTruth.ts";
import { parsePr } from "../../app/prParse.ts";
import { type ClosingIssuesLookup, wakeOnMerge } from "../../app/readinessWake.ts";
import { releasePrRunLock } from "../../app/repoLockStore.ts";
import { maybeStartRetro } from "../../app/retro.ts";
import type { WorkerInputs } from "../../nano-generated/worker-io.d.ts";

// Input typed off the model data envelope (`MarkMergedIn` in merge-loop.bpmn) — ADR 0040.
type In = WorkerInputs["pr.mark-merged"];

export type ConfirmMerged = (repo: string, number: number, token: string) => Promise<boolean | null>;

export interface ConfirmRetryOpts {
  /** Total reads while the result is unreadable (`null`) — default 3. */
  nullAttempts?: number;
  /** Backoff before the n-th null re-read: `nullBaseDelayMs * 2^(n-1)` — default 20s (20s + 40s ≈ 1 min). */
  nullBaseDelayMs?: number;
  /** Delay before the single re-read after a definite `false` (read-after-merge lag) — default 10s. */
  notMergedRecheckDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** Worst-case total backoff `confirmWithRetry` can sleep for under `opts` (one false-recheck plus every
 * null backoff). The job's `timeoutMs` in nano.app.json must exceed this plus the reads themselves, or
 * the lease expires mid-handler and the job is re-activated concurrently (issue #1713 review). */
export function worstCaseSleepMs(opts: ConfirmRetryOpts = {}): number {
  const nullAttempts = Math.max(1, opts.nullAttempts ?? 3);
  const base = opts.nullBaseDelayMs ?? 20_000;
  let total = opts.notMergedRecheckDelayMs ?? 10_000;
  for (let n = 1; n < nullAttempts; n++) total += base * 2 ** (n - 1);
  return total;
}

/** Ask GitHub whether the PR merged, telling an unreadable answer from a definite one (issue #1713):
 * `null` (read failed/lagged) is re-read with backoff; a definite `false` is re-read ONCE after a
 * short delay to ride out read-after-merge lag. Returns the final verdict. */
export async function confirmWithRetry(
  confirm: ConfirmMerged,
  repo: string,
  number: number,
  token: string,
  opts: ConfirmRetryOpts = {},
): Promise<boolean | null> {
  const nullAttempts = Math.max(1, opts.nullAttempts ?? 3);
  const base = opts.nullBaseDelayMs ?? 20_000;
  const recheck = opts.notMergedRecheckDelayMs ?? 10_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let falseRechecked = false;
  let nullTries = 0;
  for (;;) {
    const v = await confirm(repo, number, token);
    if (v === true) return true;
    if (v === false) {
      if (falseRechecked) return false;
      falseRechecked = true;
      await sleep(recheck);
      continue;
    }
    nullTries++;
    if (nullTries >= nullAttempts) return null;
    await sleep(base * 2 ** (nullTries - 1));
  }
}

/** Thrown when GitHub could not be read: a transient failure (the job fails with retries left and
 * the engine re-runs it), never a verdict that the PR did not merge. */
export class MergeStateUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeStateUnreadableError";
  }
}

/** Whole-read bound for each default confirmation read (all transport retries + backoff included), so
 * `MAX_CONFIRM_READS * CONFIRM_READ_TIMEOUT_MS + worstCaseSleepMs()` fits inside the job lease. Without
 * it a stalled read could spend minutes in transport retries and outlive the lease (issue #1713 review). */
export const CONFIRM_READ_TIMEOUT_MS = 30_000;

/** Most reads `confirmWithRetry` can issue under `opts`: one false-recheck read plus every null attempt. */
export function maxConfirmReads(opts: ConfirmRetryOpts = {}): number {
  return 1 + Math.max(1, opts.nullAttempts ?? 3);
}

/** The default confirmer: GitHub's merge state with an explicit whole-read timeout. */
export const boundedConfirmMerged: ConfirmMerged = (repo, number, token) =>
  confirmMergedOnGitHub(repo, number, token, { timeoutMs: CONFIRM_READ_TIMEOUT_MS });

/** Injectable side effects beyond the merge confirmation (issue #1872): tests pass a stub so the
 * handler never reads GitHub's closing-issue references over the network. */
export interface MarkMergedDeps {
  closingIssues?: ClosingIssuesLookup;
}

export function makeHandler(confirm: ConfirmMerged = boundedConfirmMerged, retry: ConfirmRetryOpts = {}, deps: MarkMergedDeps = {}): AppJobHandler<In> {
  return async (job, app) => {
    const prKey = job.variables.prKey;
    const pr = parsePr(prKey);
    if (pr !== null) {
      const confirmed = await confirmWithRetry(confirm, pr.repo, pr.number, process.env.GITHUB_TOKEN ?? "", retry);
      if (confirmed === null) {
        // Unreadable after the in-worker backoff: fail the job (the engine retries it) — this is not a
        // "not merged" answer, so it must not read as one (issue #1713).
        throw new MergeStateUnreadableError(
          `could not read ${prKey}'s merge state from GitHub (read: null after retries; issue #1713). The job will be retried.`,
        );
      }
      if (confirmed !== true) {
        throw new Error(
          `refusing to mark ${prKey} merged: GitHub does not confirm it MERGED with a mergedAt (read: ${String(confirmed)}; issues #1221/#1222). ` +
            "Retry this incident once the PR has actually landed.",
        );
      }
    }
    const now = new Date().toISOString();
    if (pr !== null) await recordMergeVerified(app.data, prKey, now);
    await app.data.table("pull_requests", "pr_key").update(prKey, {
      status: "merged",
      merged_at: now,
      updated_at: now,
    });

    // If this PR was the last of its epic to land, kick off the retrospective. Best-effort: a
    // failure here (or no epic) must never fail marking the PR merged — the retro is advisory.
    await maybeStartRetro(app.data, app.engine, prKey, app.log);

    // The PR run's terminal edge (issue #1316): free the repo lock it carried from the convergence
    // loop into the merge stage, and grant the next waiter. Idempotent (no row → no-op).
    await releasePrRunLock(app.data, app.engine, prKey);

    // Issue #1808: wake every run waiting on this PR (or the issue it closed) now, instead of on its
    // next backed-off probe. Last, after the lock release: its closing-issue lookup is a GitHub read
    // that must never delay freeing the repo lock. Best-effort: the probe timer stays the backstop.
    await wakeOnMerge(app.data, app.engine, prKey, (m) => app.log.warn(m), deps.closingIssues);

    return {};
  };
}

const handler = makeHandler();
export default retryingGithubWorker(handler);
