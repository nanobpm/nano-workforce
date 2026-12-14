// Issue #1239: post a merge-queue enqueue comment (e.g. `@mergifyio queue`) with a bounded retry of
// TRANSIENT failures and a reported reason on failure. The transport (`enqueueViaComment`,
// app/github.ts) returns the structured error instead of swallowing it; classification reuses the ONE
// canonical classifier (`classifyGithubError`, app/githubTransient.ts) — no parallel taxonomy.
//
// A post that timed out may still have landed, so before every retry the caller-supplied
// `findPosted` probe looks for the comment on the PR: a found comment is adopted (its id returned)
// instead of posting a second queue command.

import { classifyGithubError, type GithubFailure } from "./githubTransient.ts";

/** What the enqueue transport reports for one post attempt. */
export type EnqueuePostAttempt = { ok: true; id: number | null } | { ok: false; error: unknown };

export type EnqueuePostOutcome =
  | { ok: true; id: number | null; attempts: number; adopted: boolean }
  | { ok: false; attempts: number; reason: string; failure: GithubFailure; aborted?: false }
  /** `beforeRetry` vetoed a retry (e.g. the PR head moved during backoff): nothing more was posted. */
  | { ok: false; attempts: number; reason: string; aborted: true };

export const ENQUEUE_POST_MAX_ATTEMPTS = 4;
export const ENQUEUE_POST_BASE_DELAY_MS = 2_000;
export const ENQUEUE_POST_MAX_DELAY_MS = 60_000;

/** The operator-facing reason for a failed post: HTTP status (when known) plus the first line of the
 * GitHub message / gh stderr. */
export function enqueueFailureReason(err: unknown): string {
  const f = classifyGithubError(err);
  const status = err !== null && typeof err === "object" ? Reflect.get(err, "status") : null;
  const firstLine = (f.detail.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 300);
  const statusPart = typeof status === "number" && !firstLine.includes(String(status)) ? `HTTP ${status}: ` : "";
  return `${f.cause}${f.transient ? " (transient)" : ""} — ${statusPart}${firstLine || "no error detail"}`;
}

/** Backoff before retry `attempt` (1-based count of failures so far): an advertised `retry-after` /
 * reset wins, else exponential; clamped so an in-job retry stays bounded. */
export function enqueueRetryDelayMs(f: GithubFailure, attempt: number, now: number, baseMs: number, maxMs: number): number {
  const ms = f.retryAt !== null ? f.retryAt.getTime() - now : baseMs * 2 ** Math.max(0, attempt - 1);
  return Math.min(maxMs, Math.max(0, ms));
}

export async function postEnqueueCommentWithRetry(opts: {
  post: () => Promise<EnqueuePostAttempt>;
  /** Did a previous (failed/timed-out) attempt actually land? Returns the comment id, or null. A
   * probe failure is treated as "not found" (the retry then proceeds). */
  findPosted: () => Promise<{ id: number | null } | null>;
  /** Re-validate preconditions before each RETRY post (not the first): return null to proceed, or a
   * reason to abort without posting (e.g. the PR head moved during the backoff). A throw aborts too. */
  beforeRetry?: () => Promise<string | null>;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<EnqueuePostOutcome> {
  const max = Math.max(1, opts.maxAttempts ?? ENQUEUE_POST_MAX_ATTEMPTS);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  let attempt = 0;
  for (;;) {
    attempt++;
    let res: EnqueuePostAttempt;
    try {
      res = await opts.post();
    } catch (error) {
      res = { ok: false, error };
    }
    if (res.ok) return { ok: true, id: res.id, attempts: attempt, adopted: false };
    const failure = classifyGithubError(res.error);
    const reason = enqueueFailureReason(res.error);
    if (!failure.transient || attempt >= max) {
      // Even on the last/permanent failure a timed-out post may have landed: adopt it rather than block.
      if (failure.transient) {
        const landed = await opts.findPosted().catch(() => null);
        if (landed) return { ok: true, id: landed.id, attempts: attempt, adopted: true };
      }
      return {
        ok: false,
        attempts: attempt,
        reason: failure.transient ? `${reason} (gave up after ${attempt} attempts)` : reason,
        failure,
      };
    }
    await sleep(enqueueRetryDelayMs(failure, attempt, now(), opts.baseDelayMs ?? ENQUEUE_POST_BASE_DELAY_MS, opts.maxDelayMs ?? ENQUEUE_POST_MAX_DELAY_MS));
    const landed = await opts.findPosted().catch(() => null);
    if (landed) return { ok: true, id: landed.id, attempts: attempt, adopted: true };
    if (opts.beforeRetry) {
      const veto = await opts.beforeRetry().catch((e: unknown) => `precondition re-check failed: ${String(e)}`);
      if (veto !== null) return { ok: false, attempts: attempt, reason: veto, aborted: true };
    }
  }
}

/** Find `command` posted at/after `postedAt` (a 5 s clock-skew allowance) among PR comments. */
export function findPostedCommand(
  comments: ReadonlyArray<{ id: number; body: string; createdAt: string }> | null,
  command: string,
  postedAt: string,
): { id: number | null } | null {
  if (!comments) return null;
  const since = Date.parse(postedAt) - 5_000;
  const want = command.trim();
  const hit = comments.find((c) => {
    const at = Date.parse(c.createdAt);
    return Number.isFinite(at) && at >= since && c.body.trim().startsWith(want);
  });
  return hit ? { id: Number.isSafeInteger(hit.id) && hit.id > 0 ? hit.id : null } : null;
}
