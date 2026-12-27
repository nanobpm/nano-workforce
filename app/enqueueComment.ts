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
  /** `postedAt` = when THIS command landed (the successful attempt's start, or the adopted comment's
   * own `createdAt`) — the confirmation anchor, never the original reservation time. */
  | { ok: true; id: number | null; attempts: number; adopted: boolean; postedAt: string }
  | { ok: false; attempts: number; reason: string; failure: GithubFailure; aborted?: false }
  /** `beforeRetry` vetoed a retry (e.g. the PR head moved during backoff): nothing more was posted. */
  | { ok: false; attempts: number; reason: string; aborted: true }
  /** Not retried in-job and NOT known to have failed: either GitHub's advertised retry deadline exceeds
   * the in-job wait budget (posting earlier would ignore it), or the post may have landed but the
   * comments lookup could not be read. `uncertain` = the command may be on the PR — keep the write-ahead
   * anchor for reconciliation and never repost blindly. */
  | { ok: false; attempts: number; reason: string; deferred: true; uncertain: boolean; retryAt: string | null };

/** `findPosted` answer: the landed comment, `null` (lookup read OK, no match), or `"unknown"` (the
 * lookup itself failed — NOT evidence the post is absent). */
export type PostedProbe = { id: number | null; createdAt?: string | null } | null | "unknown";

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
export function enqueueRetryDelayMs(f: GithubFailure, attempt: number, now: number, baseMs: number, maxMs: number): number | null {
  // An advertised deadline is never shortened: beyond the budget → null (defer, don't post early).
  if (f.retryAt !== null) {
    const ms = Math.max(0, f.retryAt.getTime() - now);
    return ms > maxMs ? null : ms;
  }
  return Math.min(maxMs, Math.max(0, baseMs * 2 ** Math.max(0, attempt - 1)));
}

export async function postEnqueueCommentWithRetry(opts: {
  post: () => Promise<EnqueuePostAttempt>;
  /** Did a previous (failed/timed-out) attempt actually land? Returns the comment id, or null. A
   * probe failure (`"unknown"` or a throw) is NOT "not found": the helper defers without reposting. */
  findPosted: () => Promise<PostedProbe>;
  /** Re-validate preconditions before each RETRY post (not the first): return null to proceed, or a
   * reason to abort without posting (e.g. the PR head moved during the backoff). A throw aborts too. */
  beforeRetry?: () => Promise<string | null>;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Time left (ms) in the caller's ABSOLUTE job budget, shared across every attempt, backoff and
   * probe. A backoff that would not fit is not slept: the helper probes and defers instead, so the
   * whole retry loop can never outlive the job lease (no overlap with a redelivery). */
  remainingMs?: () => number;
}): Promise<EnqueuePostOutcome> {
  const max = Math.max(1, opts.maxAttempts ?? ENQUEUE_POST_MAX_ATTEMPTS);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  let attempt = 0;
  let firstAttemptAt = "";
  const budget = (): number => (opts.remainingMs ? opts.remainingMs() : Number.POSITIVE_INFINITY);
  // Every external call (post, probe, precondition re-check) is raced against the shared deadline, so
  // a stalled request can never outlive the job lease (review #1240). A timed-out call resolves to
  // the TIMED_OUT sentinel; the underlying request may still complete, which is why a timed-out POST
  // is reported `uncertain` (the write-ahead anchor is kept for reconciliation).
  const TIMED_OUT = Symbol("timed-out");
  const bounded = async <T>(op: () => Promise<T>): Promise<T | typeof TIMED_OUT> => {
    const ms = budget();
    if (!(ms > 0)) return TIMED_OUT;
    if (!Number.isFinite(ms)) return op();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([op(), new Promise<typeof TIMED_OUT>((r) => (timer = setTimeout(() => r(TIMED_OUT), ms)))]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const adopt = (landed: { id: number | null; createdAt?: string | null }): EnqueuePostOutcome => ({
    ok: true,
    id: landed.id,
    attempts: attempt,
    adopted: true,
    postedAt: landed.createdAt && Number.isFinite(Date.parse(landed.createdAt)) ? landed.createdAt : firstAttemptAt,
  });
  for (;;) {
    attempt++;
    const attemptAt = new Date(now()).toISOString();
    if (attempt === 1) firstAttemptAt = attemptAt;
    let res: EnqueuePostAttempt | typeof TIMED_OUT;
    try {
      res = await bounded(opts.post);
    } catch (error) {
      res = { ok: false, error };
    }
    if (res === TIMED_OUT) {
      return {
        ok: false,
        attempts: attempt,
        reason: "the enqueue post did not complete within the job's remaining time budget; it may have landed",
        deferred: true,
        uncertain: true,
        retryAt: null,
      };
    }
    if (res.ok) return { ok: true, id: res.id, attempts: attempt, adopted: false, postedAt: attemptAt };
    const failure = classifyGithubError(res.error);
    const reason = enqueueFailureReason(res.error);
    const probe = async (): Promise<PostedProbe> => {
      const r = await bounded(opts.findPosted).catch((): PostedProbe => "unknown");
      return r === TIMED_OUT ? "unknown" : r;
    };
    const uncertain = (): EnqueuePostOutcome => ({
      ok: false,
      attempts: attempt,
      reason: `${reason} — and the PR comments could not be read to check whether the post landed`,
      deferred: true,
      uncertain: true,
      retryAt: failure.retryAt ? failure.retryAt.toISOString() : null,
    });
    if (!failure.transient || attempt >= max) {
      // Even on the last/permanent failure a timed-out post may have landed: adopt it rather than block.
      if (failure.transient) {
        const landed = await probe();
        if (landed === "unknown") return uncertain();
        if (landed) return adopt(landed);
      }
      return {
        ok: false,
        attempts: attempt,
        reason: failure.transient ? `${reason} (gave up after ${attempt} attempts)` : reason,
        failure,
      };
    }
    const maxDelay = opts.maxDelayMs ?? ENQUEUE_POST_MAX_DELAY_MS;
    const delay = enqueueRetryDelayMs(failure, attempt, now(), opts.baseDelayMs ?? ENQUEUE_POST_BASE_DELAY_MS, maxDelay);
    const overBudget = delay !== null && opts.remainingMs !== undefined && delay >= opts.remainingMs();
    if (delay === null || overBudget) {
      const landed = await probe();
      if (landed === "unknown") return uncertain();
      if (landed) return adopt(landed);
      return {
        ok: false,
        attempts: attempt,
        reason: overBudget
          ? `${reason} — the next retry would exceed the job's remaining time budget; deferring`
          : `${reason} — GitHub's retry deadline exceeds the in-job wait budget (${maxDelay} ms); deferring`,
        deferred: true,
        uncertain: false,
        retryAt: failure.retryAt ? failure.retryAt.toISOString() : null,
      };
    }
    await sleep(delay);
    const landed = await probe();
    if (landed === "unknown") return uncertain();
    if (landed) return adopt(landed);
    if (opts.beforeRetry) {
      const check = opts.beforeRetry;
      const veto = await bounded(check).catch((e: unknown) => `precondition re-check failed: ${String(e)}`);
      if (veto === TIMED_OUT) {
        return { ok: false, attempts: attempt, reason: "precondition re-check did not complete within the job's remaining time budget", aborted: true };
      }
      if (veto !== null) return { ok: false, attempts: attempt, reason: veto, aborted: true };
    }
    // Re-check the shared deadline immediately before the retry POST: the backoff, probe and head
    // re-check may have consumed it, and a post started past the deadline could outlive the lease.
    if (!(budget() > 0)) {
      return {
        ok: false,
        attempts: attempt,
        reason: `${reason} — the job's remaining time budget was exhausted before the retry post; deferring`,
        deferred: true,
        uncertain: false,
        retryAt: failure.retryAt ? failure.retryAt.toISOString() : null,
      };
    }
  }
}

/** The complete command, optionally followed only by whitespace and HTML comments (attribution markers). */
export function isExactCommand(body: string, command: string): boolean {
  const b = body.trim();
  const want = command.trim();
  if (want === "" || !b.startsWith(want)) return false;
  return /^(?:\s*<!--[\s\S]*?-->)*\s*$/.test(b.slice(want.length));
}

/** Find `command` posted at/after `postedAt` (a 5 s clock-skew allowance) among PR comments.
 * `null` comments (an unreadable lookup) → `"unknown"`, never "not posted". */
export function findPostedCommand(
  comments: ReadonlyArray<{ id: number; body: string; createdAt: string }> | null,
  command: string,
  postedAt: string,
): PostedProbe {
  if (!comments) return "unknown";
  const since = Date.parse(postedAt) - 5_000;
  const hit = comments.find((c) => {
    const at = Date.parse(c.createdAt);
    return Number.isFinite(at) && at >= since && isExactCommand(c.body, command);
  });
  return hit ? { id: Number.isSafeInteger(hit.id) && hit.id > 0 ? hit.id : null, createdAt: hit.createdAt } : null;
}

/** A deferred enqueue's persisted GitHub retry deadline (`retry-at=<iso>` in its audit detail). */
export const RETRY_AT_TOKEN = "retry-at=";
export function retryAtToken(iso: string | null): string {
  return iso ? ` ${RETRY_AT_TOKEN}${iso}` : "";
}
export function parseRetryAt(detail: string | null): number | null {
  const m = /\bretry-at=(\S+)/.exec(detail ?? "");
  const t = m ? Date.parse(m[1]) : Number.NaN;
  return Number.isFinite(t) ? t : null;
}
