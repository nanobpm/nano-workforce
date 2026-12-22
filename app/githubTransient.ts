import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleepTimer } from "node:timers/promises";

// The ONE classifier for GitHub read failures (issue #1183).
//
// A converge gate that read GitHub during a rate-limit spike used to escalate EVERY loop to a human
// at once ("could not verify the PR's review comments"), even though the token recovered minutes
// later. Every GitHub read path in app/github.ts now raises a {@link GithubReadError} (token
// transport: the HTTP status + rate-limit headers; gh transport: gh's stderr + exit info), and every
// worker that has to decide "retry or escalate?" asks {@link classifyGithubError} — a single source
// of truth for what counts as transient (rate limit, secondary rate limit, 5xx, network, timeout)
// vs permanent (non-rate-limit auth, 404, malformed output).
//
// The same module owns the token-budget side (issue #1183 operator comment): it tracks the token's
// remaining quota from every response, serves REST GETs through an ETag conditional-request cache
// (a `304 Not Modified` does not count against the primary rate limit, so an unchanged review list /
// PR head re-read every tick is free), and derives how far to space the poll loop from the remaining
// quota so ~20+ loops on one token stop outrunning 5,000 requests/hour.

import { attributedSite, graphqlCostOfText, isRateLimited, recordGithubCall, requireSite, urlPool, usedDelta } from "./githubUsage.ts";
import { classifyJobRun, discardJobLockOverrun, jobLockTimeoutMs, jobRetryDeadline, noteJobLockOverrun, recordJobLockOverrun } from "./jobLock.ts";

export type GithubFailureCause =
  | "rate-limit"
  | "secondary-rate-limit"
  | "server"
  | "network"
  | "timeout"
  | "auth"
  | "not-found"
  | "malformed"
  | "unknown";

export interface GithubFailure {
  transient: boolean;
  cause: GithubFailureCause;
  /** When the token/endpoint is expected to accept requests again (rate-limit reset / retry-after). */
  retryAt: Date | null;
  detail: string;
}

/** A GitHub read failure carrying whatever structured signal the transport had. */
export class GithubReadError extends Error {
  readonly status: number | null;
  readonly retryAt: Date | null;
  readonly rateLimitRemaining: number | null;
  readonly timedOut: boolean;
  constructor(
    message: string,
    opts: { status?: number | null; retryAt?: Date | null; rateLimitRemaining?: number | null; timedOut?: boolean } = {},
  ) {
    super(message);
    this.name = "GithubReadError";
    this.status = opts.status ?? null;
    this.retryAt = opts.retryAt ?? null;
    this.rateLimitRemaining = opts.rateLimitRemaining ?? null;
    this.timedOut = opts.timedOut ?? false;
  }
}

interface HeaderBag {
  get(name: string): string | null;
}

/** The reset instant advertised by `retry-after` (seconds), else — ONLY when the primary quota is
 * exhausted (`x-ratelimit-remaining: 0`, or the caller knows it is) — `x-ratelimit-reset` (epoch
 * seconds). The quota reset describes the primary window, not recovery from a 5xx or a secondary
 * limit, so using it for every failure would park a retry for up to an hour on a healthy token. */
export function retryAtFromHeaders(headers: HeaderBag, now: Date = new Date(), quotaExhausted = false): Date | null {
  const retryAfter = Number(headers.get("retry-after") ?? "");
  if (Number.isFinite(retryAfter) && retryAfter > 0 && (headers.get("retry-after") ?? "").trim() !== "") {
    return new Date(now.getTime() + retryAfter * 1000);
  }
  const remRaw = (headers.get("x-ratelimit-remaining") ?? "").trim();
  if (!quotaExhausted && !(remRaw !== "" && Number(remRaw) === 0)) return null;
  const reset = Number(headers.get("x-ratelimit-reset") ?? "");
  if (Number.isFinite(reset) && reset > 0) return new Date(reset * 1000);
  return null;
}

/** Build the {@link GithubReadError} for a non-OK token-transport response. */
export function githubHttpError(
  r: { status: number; statusText: string; headers: HeaderBag },
  bodyText = "",
  now: Date = new Date(),
): GithubReadError {
  const remainingRaw = r.headers.get("x-ratelimit-remaining");
  const remaining = remainingRaw === null || remainingRaw.trim() === "" ? null : Number(remainingRaw);
  const body = bodyText.slice(0, 300);
  return new GithubReadError(`github ${r.status} ${r.statusText}${body ? `: ${body}` : ""}`.trim(), {
    status: r.status,
    retryAt: retryAtFromHeaders(r.headers, now),
    rateLimitRemaining: Number.isFinite(remaining) ? remaining : null,
  });
}

const SECONDARY_RE = /secondary rate limit|abuse detection/i;
const PRIMARY_RE = /rate limit (?:already )?exceeded|RATE_LIMITED|x-ratelimit-remaining:\s*0|\bHTTP 429\b|\bgithub 429\b|Too Many Requests/i;
const TIMEOUT_RE = /\btimed? ?out\b|ETIMEDOUT|ESOCKETTIMEDOUT|deadline exceeded|context deadline/i;
const NETWORK_RE =
  /^terminated\b|\bterminated \(cause|UND_ERR_SOCKET|other side closed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network is unreachable|connection reset|TLS handshake|unexpected EOF|could not resolve host|error connecting to|dial tcp|no such host|connection refused|broken pipe|network is down|no route to host/i;
const SERVER_RE = /\bHTTP 5\d\d\b|\bgithub 5\d\d\b|\b(502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out|500 Internal Server Error)\b|server error/i;
const NOT_FOUND_RE = /\bHTTP 404\b|\bgithub 404\b|Not Found|Could not resolve to a/i;
const AUTH_RE = /\bHTTP 401\b|\bgithub 401\b|Bad credentials|requires authentication|Resource not accessible|\bHTTP 403\b|\bgithub 403\b|must have admin rights|SAML/i;
const MALFORMED_RE = /Unexpected token|JSON|unknown flag|unknown command/i;
const RESET_RE = /(?:reset(?:s)?(?: at)?|retry after)\s*[:=]?\s*(\d{9,11})/i;

/** Build the {@link GithubReadError} for a non-OK response, CONSUMING its body first: a secondary
 * rate limit is a 403 with healthy primary quota whose only marker is the JSON `message`, so an error
 * built without the body would classify as a permanent auth failure. Every read path uses this. */
export async function githubHttpErrorFrom(
  r: { status: number; statusText: string; headers: HeaderBag; text(): Promise<string> },
  now: Date = new Date(),
): Promise<GithubReadError> {
  let body = "";
  try {
    body = await r.text();
  } catch {
    // An unreadable body still yields the status/header-based error.
  }
  return githubHttpError(r, body, now);
}

/** Throw a structured {@link GithubReadError} when a GraphQL response (HTTP 200) carries `errors`
 * — GitHub reports a GraphQL rate limit (`type: "RATE_LIMITED"`) that way, so a reader that only
 * looks for a missing `data` block would treat a transient limit as a permanent unverifiable read. */
export function throwOnGraphqlErrors(payload: unknown, headers: HeaderBag | null = null, now: Date = new Date()): void {
  if (payload === null || typeof payload !== "object") return;
  const errors = Reflect.get(payload, "errors");
  if (!Array.isArray(errors) || errors.length === 0) return;
  const parts = errors.map((e) => {
    if (e === null || typeof e !== "object") return String(e);
    const type = Reflect.get(e, "type");
    const msg = Reflect.get(e, "message");
    return `${typeof type === "string" ? `${type}: ` : ""}${typeof msg === "string" ? msg : ""}`;
  });
  const rateLimited = errors.some((e) => e !== null && typeof e === "object" && Reflect.get(e, "type") === "RATE_LIMITED");
  const remainingRaw = headers?.get("x-ratelimit-remaining") ?? null;
  const remaining = remainingRaw === null || remainingRaw.trim() === "" ? null : Number(remainingRaw);
  throw new GithubReadError(`github graphql error: ${rateLimited ? "rate limit exceeded; " : ""}${parts.join("; ")}`.slice(0, 500), {
    retryAt: headers ? retryAtFromHeaders(headers, now, rateLimited) : null,
    rateLimitRemaining: rateLimited ? 0 : Number.isFinite(remaining) ? remaining : null,
  });
}

/** An error's message plus its `cause` chain (undici reports a mid-stream disconnect as
 * `TypeError: terminated` with the socket error only in `cause`). */
function errorText(err: unknown, depth = 0): string {
  if (!(err instanceof Error)) return String(err);
  const cause = Reflect.get(err, "cause");
  if (depth >= 3 || cause === undefined || cause === null) return err.message;
  const code = typeof cause === "object" ? Reflect.get(cause, "code") : undefined;
  return `${err.message} (cause: ${typeof code === "string" ? `${code} ` : ""}${errorText(cause, depth + 1)})`;
}

/** Classify any thrown GitHub read failure as transient (retry later) or permanent (escalate). */
export function classifyGithubError(err: unknown): GithubFailure {
  const detail = errorText(err).trim().slice(0, 500);
  const structured = err instanceof GithubReadError ? err : null;
  const status = structured?.status ?? null;
  let retryAt = structured?.retryAt ?? null;
  const t = (cause: GithubFailureCause): GithubFailure => ({ transient: true, cause, retryAt, detail });
  const p = (cause: GithubFailureCause): GithubFailure => ({ transient: false, cause, retryAt: null, detail });
  // Rate limits first: GitHub reports them as 403 OR 429, so they must win over the 403 auth branch.
  // An explicit reset in the error TEXT is honoured for either limit kind (it is advertised for it).
  const textReset = (): Date | null => {
    const m = RESET_RE.exec(detail);
    return m ? new Date(Number(m[1]) * 1000) : null;
  };
  if (SECONDARY_RE.test(detail)) {
    retryAt ??= textReset();
    return t("secondary-rate-limit");
  }
  if (status === 429 || PRIMARY_RE.test(detail) || ((status === 403 || status === 429) && structured?.rateLimitRemaining === 0)) {
    // A primary limit's recovery is the quota reset: from the error itself, else the text, else the
    // most recently OBSERVED exhausted pool (a `gh` CLI error carries no headers, but the poller's
    // `gh api rate_limit` sample does) — so the gate's backoff outlasts the window instead of
    // exhausting its retries minutes before the token recovers.
    // A CONFIRMED primary limit whose cached sample still shows quota left (sampling may be paused)
    // still belongs to that sample's window: its future reset bounds the outage, so fall back to it.
    retryAt ??= textReset() ?? observedExhaustedReset() ?? observedWindowReset();
    return t("rate-limit");
  }
  // A native abort/timeout (e.g. an AbortSignal.timeout firing while a body is still streaming, after
  // the transport's own try/catch) carries only its error NAME — recognise it as a timeout too.
  const nativeTimeout = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
  if (structured?.timedOut || nativeTimeout || TIMEOUT_RE.test(detail) || /operation was aborted/i.test(detail)) return t("timeout");
  if ((status !== null && status >= 500 && status <= 599) || SERVER_RE.test(detail)) return t("server");
  if (NETWORK_RE.test(detail)) return t("network");
  if (status === 404 || NOT_FOUND_RE.test(detail)) return p("not-found");
  if (status === 401 || status === 403 || AUTH_RE.test(detail)) return p("auth");
  if (err instanceof SyntaxError || MALFORMED_RE.test(detail)) return p("malformed");
  return p("unknown");
}

/** The bounded retry delay (seconds) for a transient failure on attempt `attempt` (0-based): wait for
 * the advertised reset when there is one (plus a small margin), else exponential backoff with jitter.
 * Clamped to [30s, 1h] so a bogus reset can neither hot-loop nor park a loop for longer than the
 * whole retry budget. */
export function transientRetryDelaySeconds(f: GithubFailure, attempt: number, now: Date = new Date(), rand: () => number = Math.random): number {
  const MIN = 30;
  const MAX = 3600;
  let secs: number;
  if (f.retryAt !== null) {
    secs = Math.ceil((f.retryAt.getTime() - now.getTime()) / 1000) + 5;
  } else {
    const base = 60 * 2 ** Math.max(0, attempt);
    secs = Math.round(base * (0.75 + 0.5 * rand()));
  }
  return Math.min(MAX, Math.max(MIN, secs));
}

/** Seconds → ISO-8601 duration for a FEEL-driven BPMN timer (`PT<n>S`). */
export function isoSeconds(secs: number): string {
  return `PT${Math.max(1, Math.round(secs))}S`;
}

/** A human-readable cause line for an escalation once the retry budget is exhausted. */
export function describeGithubFailure(f: GithubFailure): string {
  const what: Record<GithubFailureCause, string> = {
    "rate-limit": "GitHub API rate limit exceeded",
    "secondary-rate-limit": "GitHub secondary rate limit",
    server: "GitHub server error (5xx)",
    network: "network error reaching GitHub",
    timeout: "GitHub request timed out",
    auth: "GitHub authentication/authorisation failure",
    "not-found": "GitHub resource not found (404)",
    malformed: "malformed GitHub output",
    unknown: "GitHub read error",
  };
  const reset = f.retryAt ? ` The token resets at ${f.retryAt.toISOString()}.` : "";
  return `${what[f.cause]}${f.transient ? " (transient)" : ""}.${reset}`;
}

// ── Token budget: quota tracking, conditional requests, poll pacing ─────────────────────────

export interface GithubQuota {
  /** The rate-limit pool (`core`, `graphql`, …) this observation belongs to. */
  resource: string;
  limit: number | null;
  remaining: number | null;
  resetAt: Date | null;
  observedAt: Date | null;
  /** Charged requests the last complete poll pass spent from this pool (null until measured). */
  passCost: number | null;
  /** Charged requests the last complete REVIEW sweep (`pollReviews`, issue #1390) spent from this pool
   * (null/absent until measured). The review loop budgets on this, never on the full-poll `passCost`. */
  reviewPassCost?: number | null;
  /** Whether polling is known to SPEND from this pool: a real response was served from it, or a
   * measured pass drew on it. `core`/`graphql` (what the readers use) count by default; a pool merely
   * sampled from `gh api rate_limit` (e.g. `search`) never throttles polling on its own. */
  consumed: boolean;
}

const POLLING_POOLS = new Set(["core", "graphql"]);

// REST `core` and GraphQL have SEPARATE quota pools; one last-response value would let a healthy REST
// pool mask an exhausted GraphQL one. Track each pool and pace on the most constrained.
const pools = new Map<string, GithubQuota>();
let passStart: Map<string, { remaining: number; resetAt: number | null }> | null = null;
let reviewPassStart: Map<string, { remaining: number; resetAt: number | null }> | null = null;
// Whether a full poll pass overlapped the in-flight review measurement: the pools are process-wide,
// so a balance delta taken across an overlapping full pass would charge its calls to the review sweep.
let reviewPassOverlapped = false;

function emptyPool(resource: string): GithubQuota {
  return { resource, limit: null, remaining: null, resetAt: null, observedAt: null, passCost: null, consumed: POLLING_POOLS.has(resource) };
}

/** Record the rate-limit headers of any GitHub response (no-op when absent). The pool comes from
 * `x-ratelimit-resource` (GitHub sends it on every response), defaulting to `core`. */
export function recordGithubQuota(headers: HeaderBag, now: Date = new Date(), sampled = false): void {
  const rem = headers.get("x-ratelimit-remaining");
  if (rem === null || rem.trim() === "") return;
  const remaining = Number(rem);
  if (!Number.isFinite(remaining)) return;
  const resource = (headers.get("x-ratelimit-resource") ?? "").trim() || "core";
  const prev = pools.get(resource) ?? emptyPool(resource);
  const limit = Number(headers.get("x-ratelimit-limit") ?? "");
  const reset = Number(headers.get("x-ratelimit-reset") ?? "");
  const resetAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : prev.resetAt;
  // Concurrent reads can deliver headers OUT OF ORDER. A response from an OLDER reset window is stale
  // and ignored; within the SAME window GitHub's remaining count only ever falls, so a late response
  // carrying a higher count must never restore capacity (e.g. un-exhaust a pool). Only a NEWER window
  // (a real reset) may raise it.
  const prevReset = prev.resetAt?.getTime() ?? null;
  const nextReset = resetAt?.getTime() ?? null;
  if (prev.remaining !== null && prevReset !== null && nextReset !== null && nextReset < prevReset) return;
  const sameWindow = prev.remaining !== null && prevReset !== null && prevReset === nextReset;
  pools.set(resource, {
    ...prev,
    limit: Number.isFinite(limit) && limit > 0 ? limit : prev.limit,
    remaining: sameWindow && prev.remaining !== null ? Math.min(prev.remaining, remaining) : remaining,
    resetAt,
    observedAt: now,
    consumed: prev.consumed || !sampled,
  });
}

/** Record quota from a `GET /rate_limit` body (`{resources:{core:{…},graphql:{…}}}`), the
 * gh-transport feed: `gh` hides response headers, so in gh mode the poller samples `gh api rate_limit`
 * (which does not itself count against the quota). EVERY pool in the body is recorded — `gh pr view`
 * and the thread reader spend GraphQL, not core. Ignores malformed bodies/pools. */
export function recordGithubQuotaFromRateLimit(body: unknown, now: Date = new Date()): void {
  const field = (o: unknown, k: string): unknown => (o !== null && typeof o === "object" ? Reflect.get(o, k) : undefined);
  const resources = field(body, "resources");
  if (resources === null || typeof resources !== "object") return;
  for (const name of Object.keys(resources)) {
    const pool = field(resources, name);
    const remaining = field(pool, "remaining");
    if (typeof remaining !== "number") continue;
    const h = new Map<string, string>([
      ["x-ratelimit-resource", name],
      ["x-ratelimit-remaining", String(remaining)],
      ["x-ratelimit-limit", String(field(pool, "limit") ?? "")],
      ["x-ratelimit-reset", String(field(pool, "reset") ?? "")],
    ]);
    recordGithubQuota({ get: (k: string) => h.get(k.toLowerCase()) ?? null }, now, true);
  }
}

/** Snapshot every pool at the start of a poll pass, so {@link endGithubQuotaPass} can measure what
 * the pass actually cost. */
export function beginGithubQuotaPass(): void {
  if (reviewPassStart !== null) reviewPassOverlapped = true;
  passStart = new Map();
  for (const [k, q] of pools) {
    if (q.remaining !== null) passStart.set(k, { remaining: q.remaining, resetAt: q.resetAt?.getTime() ?? null });
  }
}

/** Measure each pool's spend since {@link beginGithubQuotaPass} (skipped across a reset, where the
 * delta is meaningless) and keep it as that pool's per-pass cost. */
export function endGithubQuotaPass(): void {
  if (passStart === null) return;
  for (const [k, q] of pools) {
    const start = passStart.get(k);
    if (!start || q.remaining === null) continue;
    if ((q.resetAt?.getTime() ?? null) !== start.resetAt) continue;
    const spent = start.remaining - q.remaining;
    if (spent >= 0) pools.set(k, { ...q, passCost: spent, consumed: q.consumed || spent > 0 });
  }
  passStart = null;
}

/** Snapshot every pool at the start of a review sweep (issue #1390), so {@link endGithubReviewQuotaPass}
 * measures the review-only cost separately from the full-poll `passCost`. */
export function beginGithubReviewQuotaPass(): void {
  reviewPassStart = new Map();
  reviewPassOverlapped = passStart !== null;
  for (const [k, q] of pools) {
    if (q.remaining !== null) reviewPassStart.set(k, { remaining: q.remaining, resetAt: q.resetAt?.getTime() ?? null });
  }
}

/** Measure each pool's spend since {@link beginGithubReviewQuotaPass} as its `reviewPassCost`. */
export function endGithubReviewQuotaPass(): void {
  if (reviewPassStart === null) return;
  // A full pass ran concurrently: the shared-balance delta is not review-scoped, so keep the last
  // clean measurement instead of recording an inflated cost that would suppress affordable sweeps.
  if (reviewPassOverlapped || passStart !== null) {
    reviewPassStart = null;
    reviewPassOverlapped = false;
    return;
  }
  for (const [k, q] of pools) {
    const start = reviewPassStart.get(k);
    if (!start || q.remaining === null) continue;
    if ((q.resetAt?.getTime() ?? null) !== start.resetAt) continue;
    const spent = start.remaining - q.remaining;
    if (spent >= 0) pools.set(k, { ...q, reviewPassCost: spent, consumed: q.consumed || spent > 0 });
  }
  reviewPassStart = null;
}

/** The latest future reset among consumed pools observed exhausted (null when none is). */
export function observedExhaustedReset(now: Date = new Date()): Date | null {
  let best: Date | null = null;
  for (const q of pools.values()) {
    if (!q.consumed || q.remaining !== 0 || q.resetAt === null || q.resetAt.getTime() <= now.getTime()) continue;
    if (best === null || q.resetAt.getTime() > best.getTime()) best = q.resetAt;
  }
  return best;
}

/** The latest future reset among consumed pools regardless of remaining quota — the window a
 * confirmed primary-limit error (with no reset of its own) must belong to. Null when none is known. */
function observedWindowReset(now: Date = new Date()): Date | null {
  let best: Date | null = null;
  for (const q of pools.values()) {
    if (!q.consumed || q.resetAt === null || q.resetAt.getTime() <= now.getTime()) continue;
    if (best === null || q.resetAt.getTime() > best.getTime()) best = q.resetAt;
  }
  return best;
}

/** Every observed quota pool. */
export function githubQuotaPools(): GithubQuota[] {
  return [...pools.values()].map((q) => ({ ...q }));
}

/** The most constrained observed pool (the one demanding the longest poll delay at `baseMs`), or an
 * all-null `core` observation until a response was seen. */
export function githubQuota(baseMs = 60_000, now: Date = new Date()): GithubQuota {
  let worst: GithubQuota | null = null;
  let worstDelay = -1;
  for (const q of pools.values()) {
    if (!q.consumed) continue;
    const d = pollDelayForQuota(baseMs, q, now);
    if (d > worstDelay) {
      worst = q;
      worstDelay = d;
    }
  }
  return worst ? { ...worst } : emptyPool("core");
}

/** The poll delay across EVERY pool: the longest any single pool demands. */
export function pollDelayForQuotas(baseMs: number, qs: GithubQuota[], now: Date = new Date(), opts: { lowWater?: number; maxMs?: number } = {}): number {
  return qs.filter((q) => q.consumed).reduce((d, q) => Math.max(d, pollDelayForQuota(baseMs, q, now, opts)), baseMs);
}

/** The poll interval for one pool. When the per-pass cost has been MEASURED, the interval is derived
 * from it: a pass may start only as often as `remaining / passCost` passes fit before the reset, and
 * once `remaining` cannot fund another pass the loop waits for the reset. Before a cost is measured,
 * fall back to stretching the interval once the pool drops below `lowWater` of its limit (that
 * heuristic alone is capped at `maxMs`). Never later than the reset (+ margin). */
export function pollDelayForQuota(baseMs: number, q: GithubQuota, now: Date = new Date(), opts: { lowWater?: number; maxMs?: number } = {}): number {
  const lowWater = opts.lowWater ?? 0.2;
  const maxMs = opts.maxMs ?? 15 * 60_000;
  if (q.remaining === null || q.resetAt === null) return baseMs;
  const untilReset = q.resetAt.getTime() - now.getTime();
  if (untilReset <= 0) return baseMs;
  // Quota-REQUIRED waits are never truncated by `maxMs`: a pass started before the pool can fund it
  // just fails (and burns secondary-limit goodwill). `maxMs` only caps the unmeasured heuristic.
  const waitForReset = Math.max(baseMs, untilReset + 5000);
  if (q.remaining <= 0) return waitForReset;
  const cost = q.passCost ?? null;
  if (cost !== null && cost > 0) {
    if (q.remaining < cost) return waitForReset;
    const passes = Math.floor(q.remaining / cost);
    return Math.min(untilReset + 5000, Math.max(baseMs, Math.ceil(untilReset / passes)));
  }
  const limit = q.limit ?? 5000;
  if (q.remaining > limit * lowWater) return baseMs;
  // Spread what's left: the fraction of budget remaining scales the interval inversely.
  const stretch = (limit * lowWater) / Math.max(1, q.remaining);
  return Math.min(maxMs, untilReset + 5000, Math.max(baseMs, Math.round(baseMs * stretch)));
}

/** May the dedicated review-wait loop (issue #1390) spend GitHub quota now? It is scheduled
 * INDEPENDENTLY of the full pass (it may run while an unrelated full-pass stage is in flight, and is
 * not held back by the full pass's next-due deadline) but stays quota-accounted against the SAME shared
 * pools: it runs only while no consumed pool is exhausted and every pool can still fund passes at
 * `baseMs` cadence before its reset (i.e. the quota-derived delay does not exceed `baseMs`). The cost
 * is the measured REVIEW-sweep cost (`reviewPassCost`), never the full-poll `passCost`: a full poll
 * costs far more, so budgeting a review sweep on it would suppress the shorter review cadence. */
export function reviewPassAllowed(baseMs: number, qs: GithubQuota[] = githubQuotaPools(), now: Date = new Date()): boolean {
  if (qs.some((q) => q.consumed && q.remaining !== null && q.remaining <= 0 && q.resetAt !== null && q.resetAt.getTime() > now.getTime())) return false;
  const reviewCost = qs.map((q) => ({ ...q, passCost: q.reviewPassCost ?? null }));
  return pollDelayForQuotas(baseMs, reviewCost, now) <= baseMs;
}

/** When the next GitHub-consuming poll pass may run (null = now). Local/engine reconciliation keeps
 * the base cadence; only GitHub stages wait for the quota deadline (issue #1183 review). */
let nextGithubPassAt: number | null = null;
/** Per consumed pool at schedule time: its window reset and its OWN paced full-pass deadline. Once a
 * pool's window rolls over, the pacing computed for its old window is stale and the refilled window
 * belongs to the full pass FIRST (issue #1421): otherwise a review-only sweep between the reset and the
 * `reset + 5s` deadline could spend the headroom a clamped full-pass cost needs and starve it. But a
 * rollover of one pool must NOT bypass the pacing of pools that have not reset (e.g. a search reset
 * every minute must not let full passes drain core early), so each unreset pool keeps its deadline. */
let scheduledPools: { resetAt: number; deadline: number }[] = [];

/** True when the quota-paced GitHub stages are due this pass: the paced deadline has passed, or a
 * quota window has rolled over since the pass was scheduled AND every pool that has not rolled over
 * has reached its own paced deadline (full-pass priority on a new window, without pacing bypass). */
export function githubPassDue(now: Date = new Date()): boolean {
  if (nextGithubPassAt === null || now.getTime() >= nextGithubPassAt) return true;
  const t = now.getTime();
  if (!scheduledPools.some((p) => t >= p.resetAt)) return false;
  return scheduledPools.every((p) => t >= p.resetAt || t >= p.deadline);
}

/** Defer the next GitHub-consuming pass by `delayMs` from `now`. */
export function scheduleNextGithubPass(delayMs: number, now: Date = new Date()): void {
  nextGithubPassAt = now.getTime() + Math.max(0, delayMs);
  scheduledPools = [];
  for (const q of pools.values()) {
    if (!q.consumed || q.resetAt === null || q.resetAt.getTime() <= now.getTime()) continue;
    const own = fullPassDelayForQuotas(0, [q], now);
    scheduledPools.push({ resetAt: q.resetAt.getTime(), deadline: Math.min(nextGithubPassAt, now.getTime() + own) });
  }
}

interface CachedGet {
  etag: string;
  body: string;
  status: number;
  contentType: string;
  link: string | null;
}
const ETAG_CACHE_MAX = 2000;
const etagCache = new Map<string, CachedGet>();

/** Test hook: reset quota + ETag cache. */
export function resetGithubBudgetForTests(): void {
  pools.clear();
  passStart = null;
  reviewPassStart = null;
  reviewPassOverlapped = false;
  nextGithubPassAt = null;
  scheduledPools = [];
  lastReviewSweepAt = null;
  fullPassDeferredSince = null;
  etagCache.clear();
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** `RequestInit` plus the REQUIRED call-site label (issue #1345 — no default, so a new reader cannot go
 * unattributed). */
/** `deadlineMs` overrides the default cancellable deadline (issue #1406); it never disables it. */
export type GithubFetchInit = RequestInit & { readonly site: string; readonly deadlineMs?: number };

/** Record one token-transport call for quota attribution (issue #1345). Cost: a GraphQL response's
 * `rateLimit { cost }` when nwf selected it; else the pool's `x-ratelimit-used` delta; a 304 replay is
 * free. Never consumes the caller's body (reads a clone) and never throws. */
async function recordFetchCall(site: string, url: string, r: Response, replayed: boolean, started: number): Promise<void> {
  const pool = urlPool(url, r.headers.get("x-ratelimit-resource"));
  const delta = usedDelta(pool, r.headers.get("x-ratelimit-used"), r.headers.get("x-ratelimit-reset"));
  // `GET /rate_limit` is free (mirrors recordGhCall): the delta above still advances the counter
  // observation, but another client's spend since the last response must not be billed to the sampler.
  let cost: number | null = replayed || isRateLimitEndpoint(url) ? 0 : delta;
  const remaining = r.headers.get("x-ratelimit-remaining");
  let rateLimited = r.status === 429 || (r.status === 403 && remaining !== null && Number(remaining) === 0);
  if (!replayed && (!r.ok || pool === "graphql")) {
    try {
      const text = await r.clone().text();
      if (pool === "graphql" && r.ok) {
        const c = graphqlCostOfText(text);
        if (c !== null) cost = c;
        rateLimited ||= graphqlRateLimited(text);
      }
      // A secondary limit is a 403 with healthy primary quota whose only marker is the body message.
      if (!r.ok) rateLimited ||= isRateLimited(r.status, text);
    } catch {
      // keep the header-derived cost / classification
    }
  }
  recordGithubCall({
    ts: new Date(started).toISOString(),
    site: attributedSite(site),
    pool,
    transport: "token",
    status: r.status,
    rateLimited,
    cost,
    durationMs: Date.now() - started,
  });
}

/** Whether `url` is the free `GET /rate_limit` endpoint. */
function isRateLimitEndpoint(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/+$/, "") === "/rate_limit";
  } catch {
    return false;
  }
}

/** Whether an HTTP-200 GraphQL body reports a `RATE_LIMITED` error (GitHub's GraphQL rate limit shape). */
function graphqlRateLimited(text: string): boolean {
  try {
    const errors: unknown = Reflect.get(Object(JSON.parse(text)), "errors");
    return Array.isArray(errors) && errors.some((e) => e !== null && typeof e === "object" && Reflect.get(e, "type") === "RATE_LIMITED");
  } catch {
    return false;
  }
}

/** The default cancellable deadline for EVERY GitHub transport call (issue #1406): a `gh` subprocess
 * is killed and a token-transport fetch is aborted after this long unless the caller passes its own
 * bound. Without it a stalled request or hung `gh` blocks the self-scheduling poller forever. */
export const GITHUB_CALL_DEADLINE_MS = 120_000;

/** A gh/fetch deadline: the caller's positive bound, else the default (never "no deadline"). */
export function githubDeadlineMs(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined && timeoutMs > 0 ? timeoutMs : GITHUB_CALL_DEADLINE_MS;
}

/** The ONE token-transport fetch for api.github.com: records quota from every response and serves
 * GETs through an ETag conditional-request cache (a 304 replays the cached body and costs no primary
 * rate-limit request). The cache is keyed by URL + authorization so two tokens never share bodies. */
/** Ambient cancellation scope for GitHub reads (issue #1390 review): a caller that bounds a whole
 * multi-read operation with a deadline runs it inside {@link withGithubCancel}; every `githubFetch`
 * and host `gh` invocation started inside the scope is then ABORTED when the signal fires, so a timed-out
 * operation actually stops its I/O and settles instead of holding a hung request forever. */
const githubCancelScope = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` with `signal` as the ambient cancellation for every GitHub read it starts. */
export function withGithubCancel<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return githubCancelScope.run(signal, fn);
}

/** The ambient GitHub cancellation signal, if any, combined with a caller-supplied one. */
export function githubCancelSignal(own?: AbortSignal | null): AbortSignal | undefined {
  const ambient = githubCancelScope.getStore();
  if (!ambient) return own ?? undefined;
  if (!own) return ambient;
  return AbortSignal.any([ambient, own]);
}

export async function githubFetch(url: string, opts: GithubFetchInit, fetchImpl: FetchFn = fetch): Promise<Response> {
  // Inside a worker's read-retry scope an idempotent read is retried on a transient failure — a
  // thrown network/timeout error or a 5xx response (issue #1633). Writes always go through once.
  const method = (opts?.method ?? "GET").toUpperCase();
  const idempotent = isIdempotentGithubRequest(url, method, opts?.body);
  const scoped = idempotent && githubReadRetryOpts() !== null;
  return await scopedReadRetry(
    idempotent,
    // In scope, the body is consumed INSIDE the retry boundary, so a reset mid-stream is retried too.
    async (left) => {
      const r = await githubFetchOnce(url, left === undefined ? opts : { ...opts, deadlineMs: left }, fetchImpl);
      // A 4xx is returned unbuffered: it is never retried, and buffering it could turn a body reset
      // into a status-less transport error that the retry would then repeat (bypassing the
      // permanent-error / rate-limit exclusions callers classify by HTTP status).
      return scoped && !(r.status >= 400 && r.status <= 499) ? await bufferedResponse(r, method) : r;
    },
    (r) => (r.status >= 500 && r.status <= 599 ? githubHttpError(r) : null),
    opts?.signal,
    // An explicit `deadlineMs` bounds the whole invocation (every attempt + backoff).
    opts?.deadlineMs,
  );
}

/** Read `r`'s body fully and rebuild an equivalent Response (status, statusText, headers kept). A
 * bodyless response (HEAD, 204/205/304, no stream) is returned as-is. A body-read failure is a
 * transport failure ({@link GithubReadError}), so the scoped retry classifies it as transient. */
async function bufferedResponse(r: Response, method: string): Promise<Response> {
  if (method === "HEAD" || r.body === null || r.status === 204 || r.status === 205 || r.status === 304) return r;
  let body: ArrayBuffer;
  try {
    body = await r.arrayBuffer();
  } catch (err) {
    throw new GithubReadError(`github body read failed: ${errorText(err)}`, {
      timedOut: err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"),
    });
  }
  return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
}

async function githubFetchOnce(url: string, opts: GithubFetchInit, fetchImpl: FetchFn): Promise<Response> {
  const { site: rawSite, deadlineMs, ...init } = opts ?? { site: "" };
  const site = requireSite(rawSite);
  const started = Date.now();
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const cacheable = method === "GET";
  const key = `${headers.get("authorization") ?? ""} ${url}`;
  const cached = cacheable ? etagCache.get(key) : undefined;
  if (cached) headers.set("if-none-match", cached.etag);
  let r: Response;
  try {
    // A read with no caller signal gets the default cancellable deadline (issue #1406), so no
    // token-transport read can hang forever. A caller's own signal (a per-walk budget shared by every
    // page) is honoured too — combined with an explicit `deadlineMs` (e.g. the remaining job-lock
    // budget), so neither can stretch the other.
    const timeout = AbortSignal.timeout(githubDeadlineMs(deadlineMs));
    const signal = init.signal ? (deadlineMs !== undefined ? AbortSignal.any([init.signal, timeout]) : init.signal) : timeout;
    r = await fetchImpl(url, { ...init, headers, signal: githubCancelSignal(signal) });
  } catch (err) {
    recordGithubCall({ ts: new Date(started).toISOString(), site: attributedSite(site), pool: urlPool(url, null), transport: "token", status: null, rateLimited: false, cost: null, durationMs: Date.now() - started });
    throw new GithubReadError(`github fetch failed: ${errorText(err)}`, {
      timedOut: err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"),
    });
  }
  recordGithubQuota(r.headers);
  await recordFetchCall(site, url, r, cached !== undefined && r.status === 304, started);
  if (cached && r.status === 304) {
    // A 304 may carry CURRENT pagination metadata (a new page appeared): prefer its Link over the
    // cached one and retain it, so a reader never stops paging early on a stale `rel="next"`.
    const freshLink = r.headers.get("link");
    if (freshLink !== null) cached.link = freshLink;
    const h = new Headers({ "content-type": cached.contentType, etag: cached.etag });
    if (cached.link !== null) h.set("link", cached.link);
    return new Response(cached.body, { status: cached.status, headers: h });
  }
  const etag = r.headers.get("etag");
  if (cacheable && r.ok && etag) {
    let body: string;
    try {
      body = await r.text();
    } catch (err) {
      // A body-read failure (e.g. the request's timeout firing mid-stream) is a transport failure too.
      throw new GithubReadError(`github body read failed: ${errorText(err)}`, {
        timedOut: err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"),
      });
    }
    if (etagCache.size >= ETAG_CACHE_MAX) {
      const oldest = etagCache.keys().next().value;
      if (oldest !== undefined) etagCache.delete(oldest);
    }
    etagCache.set(key, {
      etag,
      body,
      status: r.status,
      contentType: r.headers.get("content-type") ?? "application/json",
      link: r.headers.get("link"),
    });
    return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
  }
  return r;
}

/** Issue #1421: the quota slice reserved for review sweeps. Full GitHub passes are paced against
 * `remaining - reserve`, so a pool a full pass can no longer fund still funds the cheap review sweep
 * that detects newly parked PRs / landed reviews — quota pacing never suppresses review detection. */
export function reviewSweepReserve(q: Pick<GithubQuota, "limit"> & { resource?: string }): number {
  // Only the pools the review sweep actually spends from (`core`/`graphql`) carry a reserve: a
  // reserve on e.g. `search` (limit 30) would exceed the whole pool and starve full passes forever.
  if (q.resource !== undefined && !POLLING_POOLS.has(q.resource)) return 0;
  return Math.max(REVIEW_SWEEP_MIN_RESERVE, Math.ceil((q.limit ?? 5000) * REVIEW_SWEEP_RESERVE_FRACTION));
}
export const REVIEW_SWEEP_RESERVE_FRACTION = 0.05;
export const REVIEW_SWEEP_MIN_RESERVE = 50;

/** The full-pass poll delay with the review-sweep reserve carved out of every pool (issue #1421). */
export function fullPassDelayForQuotas(baseMs: number, qs: GithubQuota[], now: Date = new Date()): number {
  const carved = qs.map((q) =>
    q.remaining === null
      ? q
      : { ...q, remaining: Math.max(0, q.remaining - reviewSweepReserve(q)), passCost: fundablePassCost(q) },
  );
  return pollDelayForQuotas(baseMs, carved, now);
}

/** The measured pass cost clamped to the most a full window can ever fund above the reserve
 * (`limit - reserve`). A cost measured above that (e.g. 4,800 against a 5,000 pool with a 250
 * reserve) would otherwise fail admission even right after a refill and, since no pass runs, never
 * be remeasured — wedging full passes forever. Clamped, a full window always admits one pass. */
export function fundablePassCost(q: GithubQuota): number | null {
  if (q.passCost === null) return null;
  const cap = Math.max(1, (q.limit ?? 5000) - reviewSweepReserve(q));
  return Math.min(q.passCost, cap);
}

let lastReviewSweepAt: number | null = null;

/** True when a review-only sweep should run on a tick where the full GitHub pass is NOT due (issue
 * #1421): at most once per `minIntervalMs`, and only while no consumed pool is actually exhausted in
 * its current window (the reserve is spendable; an empty pool is not). */
export function reviewSweepDue(qs: GithubQuota[], minIntervalMs: number, now: Date = new Date()): boolean {
  if (lastReviewSweepAt !== null && now.getTime() - lastReviewSweepAt < minIntervalMs) return false;
  return !qs.some(
    (q) => q.consumed && q.remaining !== null && q.remaining <= 0 && q.resetAt !== null && q.resetAt.getTime() > now.getTime(),
  );
}

/** Record that a review sweep (full or review-only) ran at `now`. */
export function markReviewSweep(now: Date = new Date()): void {
  lastReviewSweepAt = now.getTime();
}

/** Issue #1421: whether the CURRENT quota can fund a full pass without dipping into the review-sweep
 * reserve. A due full pass is deferred while any consumed pool, in its live window, has no headroom
 * above the reserve to cover the measured pass cost (review-only sweeps may have drained it since
 * the pass was scheduled). Before a cost is measured, any headroom above the reserve admits. */
export function fullPassFundable(qs: GithubQuota[], now: Date = new Date()): boolean {
  return !qs.some(
    (q) =>
      q.consumed &&
      q.remaining !== null &&
      q.remaining - reviewSweepReserve(q) < Math.max(1, fundablePassCost(q) ?? 0) &&
      q.resetAt !== null &&
      q.resetAt.getTime() > now.getTime(),
  );
}

/** Upper bound on how long a due full pass may be deferred for lack of measured-cost headroom: one
 * full quota window. Beyond it the pass is admitted on any live headroom so its cost is REMEASURED. */
export const FULL_PASS_MAX_DEFERRAL_MS = 3_600_000;
let fullPassDeferredSince: number | null = null;

/** Issue #1421: the poll loop's full-pass admission. `fullPassFundable` alone can starve forever when
 * independently-resetting pools (`core`/`graphql`) refill at offset times: each refill is spent by the
 * other pool's review sweeps before both are simultaneously full, so a large measured cost is never
 * admitted — and, since no pass runs, never remeasured. Bounded: once a due pass has been deferred
 * for `FULL_PASS_MAX_DEFERRAL_MS`, it is admitted whenever no consumed pool is exhausted in its live
 * window, and that pass remeasures the cost. Call once per tick on which the full pass is due. */
export function admitFullPass(qs: GithubQuota[], now: Date = new Date()): boolean {
  if (fullPassFundable(qs, now)) {
    fullPassDeferredSince = null;
    return true;
  }
  if (fullPassDeferredSince === null) fullPassDeferredSince = now.getTime();
  if (now.getTime() - fullPassDeferredSince < FULL_PASS_MAX_DEFERRAL_MS) return false;
  const exhausted = qs.some(
    (q) => q.consumed && q.remaining !== null && q.remaining <= 0 && q.resetAt !== null && q.resetAt.getTime() > now.getTime(),
  );
  if (exhausted) return false;
  fullPassDeferredSince = null;
  return true;
}

/** Causes a worker may retry in-process: short blips (a dial / i/o timeout, a connection reset, a
 * 5xx). Rate limits are excluded — their window outlasts any in-job backoff, so they fall through to
 * the modelled retry / incident-revival path (issue #1252). */
const IN_JOB_RETRYABLE: ReadonlySet<GithubFailureCause> = new Set(["network", "timeout", "server"]);

export interface TransientRetryOpts {
  /** Total attempts including the first (default 4). */
  attempts?: number;
  /** Base backoff in ms, doubled per retry (default 1000). */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Wall-clock instant (epoch ms) past which no further retry starts — the job's lock deadline
   *  (issue #1724), so backoff never carries a handler past its job lock into a 404 completion. */
  deadline?: number;
  /** Clock for {@link deadline} (tests). */
  now?: () => number;
  onRetry?: (failure: GithubFailure, attempt: number, delayMs: number) => void;
}

/** Run a GitHub-calling `fn`, retrying it with exponential backoff while it fails with a TRANSIENT
 * network/timeout/5xx error (classified by the ONE classifier, {@link classifyGithubError}). A
 * permanent error (4xx other than 429, a domain error) is rethrown at once; a transient error that
 * outlasts the budget is rethrown as-is (issue #1628). `fn` must be idempotent. */
export async function retryTransientGithub<T>(fn: () => Promise<T>, opts: TransientRetryOpts = {}): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseDelayMs ?? 1000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Issue #1724: inherit the worker's job-lock deadline when the caller passes none, so this explicit
  // loop and every read inside it stay bounded by the lock.
  const ambient = readRetryScope.getStore();
  const deadline = opts.deadline ?? ambient?.deadline;
  const now = opts.now ?? ambient?.now ?? Date.now;
  // The per-call retry owns this call: suspend the transport-level read retry (attempts: 1) so the two
  // budgets never multiply (issue #1633), but keep the lock deadline bounding each read's timeout.
  const call = (): Promise<T> =>
    deadline === undefined ? readRetryScope.exit(fn) : readRetryScope.run({ attempts: 1, deadline, now }, fn);
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (attempt >= attempts) throw err;
      const f = classifyGithubError(err);
      if (!f.transient || !IN_JOB_RETRYABLE.has(f.cause)) throw err;
      const delayMs = base * 2 ** (attempt - 1);
      if (deadline !== undefined && now() + delayMs >= deadline) throw err;
      opts.onRetry?.(f, attempt, delayMs);
      await sleep(delayMs);
      // A stalled event loop can oversleep the backoff past the lock: never start an attempt then.
      if (deadline !== undefined && now() >= deadline) throw err;
    }
  }
}

// ── Worker-scoped transient retry for idempotent GitHub READS (issue #1633) ─────────────────
// `retryTransientGithub` is the per-call primitive (#1628). Every GitHub-calling service worker runs
// its handler inside {@link withGithubReadRetry} (via {@link retryingGithubWorker}), and the ONE
// transport (`githubFetch` / the host `gh` runner) retries each IDEMPOTENT read started inside that
// scope — a GET/HEAD, a GraphQL query, a read-only `gh` verb — on a transient network/timeout/5xx
// failure. Writes (POST/PATCH/PUT/DELETE, GraphQL mutations, write `gh` verbs) are never retried by
// the transport: they are not idempotent, so a caller that wants one retried must check first and
// wrap the call itself (as `ensureBaseBranch` does). The poller is NOT in scope: it is already a
// self-scheduling retry loop with its own budgets, so it keeps failing fast.

const readRetryScope = new AsyncLocalStorage<TransientRetryOpts>();

/** Run `fn` with transport-level transient retry enabled for every idempotent GitHub read it starts. */
export function withGithubReadRetry<T>(fn: () => Promise<T>, opts: TransientRetryOpts = {}): Promise<T> {
  return readRetryScope.run(opts, fn);
}

/** The active read-retry options, or null outside a {@link withGithubReadRetry} scope. */
export function githubReadRetryOpts(): TransientRetryOpts | null {
  return readRetryScope.getStore() ?? null;
}

/** Wrap a service-worker job handler so every idempotent GitHub read it makes (directly or through
 * any app module) is retried on a transient failure instead of failing the job into a
 * `JOB_NO_RETRIES` incident (issue #1633). `opts` is for tests (instant sleep). */
export function retryingGithubWorker<J, A, R>(
  handler: (job: J, app: A) => R,
  opts: TransientRetryOpts = {},
): (job: J, app: A) => Promise<Awaited<R>> {
  return async (job, app): Promise<Awaited<R>> => {
    const now = opts.now ?? Date.now;
    const jobType = jobTypeOf(job);
    const startedAt = now();
    const rawKey = job !== null && typeof job === "object" ? Reflect.get(job, "jobKey") : undefined;
    const jobKey = typeof rawKey === "string" && rawKey !== "" ? rawKey : null;
    // Issue #1727: an overrun marker belongs to ONE delivery. Drop any marker an earlier delivery of
    // this key left behind, so a fast redelivery is never classified by a predecessor's overrun.
    if (jobKey !== null) discardJobLockOverrun(jobKey);
    let succeeded = false;
    try {
      const result = await withGithubReadRetry(async (): Promise<Awaited<R>> => await Promise.resolve(handler(job, app)), {
        ...opts,
        deadline: opts.deadline ?? jobRetryDeadline(jobType, startedAt),
      });
      succeeded = true;
      return result;
    } finally {
      // Issue #1724: a run past its job lock has lost the job — the engine re-activated it and this
      // completion will 404. Classify and count it so the rate is visible, not just an upstream log line.
      const elapsedMs = now() - startedAt;
      if (jobType !== null && classifyJobRun(jobType, elapsedMs) === "lock-expired") {
        const total = recordJobLockOverrun(jobType);
        // Issue #1727: let the completion seam classify this job's 404 as `lock-expired`. Only a
        // successful handler reaches the completion seam; a rejected one never completes, so its
        // marker would only leak onto a later delivery of the same key.
        if (jobKey !== null && succeeded) noteJobLockOverrun(jobKey);
        logJobLockOverrun(app, { jobType, elapsedMs, lockTimeoutMs: jobLockTimeoutMs(jobType), overrunsForType: total });
      }
    }
  };
}

function jobTypeOf(job: unknown): string | null {
  if (job === null || typeof job !== "object") return null;
  const t = Reflect.get(job, "jobType");
  return typeof t === "string" && t !== "" ? t : null;
}

function logJobLockOverrun(app: unknown, fields: Record<string, unknown>): void {
  const log = app !== null && typeof app === "object" ? Reflect.get(app, "log") : undefined;
  const warn = log !== null && typeof log === "object" ? Reflect.get(log, "warn") : undefined;
  const msg = "job handler overran its job lock; the engine re-activated the job and its completion will 404";
  if (typeof warn === "function") Reflect.apply(warn, log, [msg, fields]);
  else console.warn(msg, fields);
}

/** True only when a GraphQL document provably performs no write: the UNMODIFIED document contains no
 * `mutation`/`subscription` keyword ANYWHERE (fail closed — a mixed document whose `operationName`
 * selects a later mutation is never a read). Comments are deliberately NOT stripped: a `#` inside a
 * quoted string is not a comment, so stripping could hide a real mutation. A keyword in a comment or
 * string literal also fails closed, which only forgoes a retry. */
export function isReadOnlyGraphqlDocument(doc: string): boolean {
  return doc.trim() !== "" && !/\b(mutation|subscription)\b/.test(doc);
}

/** True for a fetch that is an idempotent read: GET/HEAD, or a GraphQL POST whose document is read-only. */
export function isIdempotentGithubRequest(url: string, method: string, body: unknown): boolean {
  if (method === "GET" || method === "HEAD") return true;
  if (method !== "POST" || !/\/graphql$/.test(url) || typeof body !== "string") return false;
  try {
    const q = Reflect.get(JSON.parse(body), "query");
    return typeof q === "string" && isReadOnlyGraphqlDocument(q);
  } catch {
    return false;
  }
}

const GH_READ_VERBS: ReadonlySet<string> = new Set(["view", "list", "checks", "diff", "status"]);

/** The value of a `gh api` field argument at `rest[i]` (`-f k=v`, `-fk=v`, `--field k=v`,
 * `--raw-field=k=v`, …) plus how many args it spans, or null when `rest[i]` is not a field flag. */
function ghFieldAt(rest: readonly string[], i: number): { value: string; span: number } | null {
  const a = rest[i] ?? "";
  if (/^(-f|-F|--field|--raw-field)$/.test(a)) return { value: rest[i + 1] ?? "", span: 2 };
  const long = /^--(?:field|raw-field)=(.*)$/s.exec(a);
  if (long) return { value: long[1] ?? "", span: 1 };
  const short = /^-[fF](.+)$/s.exec(a);
  if (short) return { value: short[1] ?? "", span: 1 };
  return null;
}

/** True for a `gh` invocation that only reads: a read porcelain verb, a REST `api` call that is a GET
 * (no method override, no fields/input — gh POSTs when given fields), or an `api graphql` query whose
 * inline document is provably read-only (fail closed: a `query=@file` or missing document is a write). */
export function isReadOnlyGhCommand(args: readonly string[]): boolean {
  const first = args[0] ?? "";
  if (first !== "api") return GH_READ_VERBS.has(args[1] ?? "");
  const rest = args.slice(1);
  if (rest.includes("graphql")) {
    if (rest.some((a) => a === "--input" || a.startsWith("--input="))) return false;
    let doc: string | null = null;
    for (let i = 0; i < rest.length; i++) {
      const f = ghFieldAt(rest, i);
      if (!f) continue;
      if (f.value.startsWith("query=")) {
        if (doc !== null) return false;
        doc = f.value.slice("query=".length);
      }
      i += f.span - 1;
    }
    return doc !== null && !doc.startsWith("@") && isReadOnlyGraphqlDocument(doc);
  }
  const pinnedGet = rest.some((x, j) => ((x === "-X" || x === "--method") && (rest[j + 1] ?? "").toUpperCase() === "GET") || /^(--method=|-X)GET$/i.test(x));
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    if (a === "-X" || a === "--method") {
      if ((rest[i + 1] ?? "").toUpperCase() !== "GET") return false;
      i++;
    } else if (/^--method=/.test(a)) {
      if (a.slice("--method=".length).toUpperCase() !== "GET") return false;
    } else if (/^-X./.test(a)) {
      if (a.slice(2).toUpperCase() !== "GET") return false;
    } else if (a === "--input" || /^--input=/.test(a) || ghFieldAt(rest, i) !== null) {
      // gh switches to POST when fields are given unless the method is pinned to GET.
      if (!pinnedGet) return false;
      if (ghFieldAt(rest, i)?.span === 2 || a === "--input") i++;
    }
  }
  return true;
}

/** Sleep `ms`, rejecting early with the signal's reason when any of `signals` aborts. */
function abortableSleep(sleep: (ms: number) => Promise<void>, ms: number, signals: (AbortSignal | null | undefined)[]): Promise<void> {
  const live = signals.filter((x): x is AbortSignal => x !== null && x !== undefined);
  if (live.length === 0) return sleep(ms);
  const sig = live.length === 1 ? live[0] : AbortSignal.any(live);
  if (sig === undefined) return sleep(ms);
  if (sig.aborted) return Promise.reject(sig.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(sig.reason);
    sig.addEventListener("abort", onAbort, { once: true });
    sleep(ms).then(
      () => {
        sig.removeEventListener("abort", onAbort);
        resolve();
      },
      (e: unknown) => {
        sig.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Run one idempotent read with the scoped transient retry (no-op outside a scope or for a write).
 * `retryable` additionally retries a NON-throwing outcome (e.g. a 5xx `Response`) except on the last attempt.
 * `budgetMs` (a caller's explicit timeout) bounds the WHOLE invocation — every attempt plus backoff —
 * and `fn` receives the remaining budget for its attempt. Cancellation (the caller's `signal` or the
 * ambient {@link withGithubCancel} scope) stops further attempts and interrupts the backoff. */
export async function scopedReadRetry<T>(
  idempotent: boolean,
  fn: (remainingMs?: number) => Promise<T>,
  retryable: (v: T) => Error | null = () => null,
  signal?: AbortSignal | null,
  budgetMs?: number,
): Promise<T> {
  const opts = readRetryScope.getStore();
  if (!opts || !idempotent) return await fn(budgetMs);
  const deadline = budgetMs !== undefined && budgetMs > 0 ? Date.now() + budgetMs : null;
  const lockNow = opts.now ?? Date.now;
  // Each attempt is bounded by the tighter of the caller's budget and the job-lock deadline, so a
  // read started before the lock expires cannot run past it.
  const remaining = () => {
    const budgets: number[] = [];
    if (deadline !== null) budgets.push(deadline - Date.now());
    if (opts.deadline !== undefined) {
      budgets.push(opts.deadline - lockNow());
      // Without a caller budget the lock must never WIDEN the transport's default per-call deadline.
      if (deadline === null) budgets.push(GITHUB_CALL_DEADLINE_MS);
    }
    return budgets.length === 0 ? undefined : Math.max(1, Math.min(...budgets));
  };
  const cancelled = () => signal?.aborted === true || githubCancelSignal()?.aborted === true;
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseDelayMs ?? 1000;
  // The default backoff timer is cleared on cancellation, so an abort never leaves a pending timer.
  const sleep = opts.sleep ?? ((ms: number) => sleepTimer(ms, undefined, { signal: githubCancelSignal(signal) }));
  for (let attempt = 1; ; attempt++) {
    const delayMs = base * 2 ** (attempt - 1);
    // No further attempt when this is the last one, the caller cancelled, or the budget cannot fund
    // the backoff plus another attempt.
    const lockOk = () => opts.deadline === undefined || lockNow() + delayMs < opts.deadline;
    const canRetry = () => attempt < attempts && !cancelled() && lockOk() && (deadline === null || Date.now() + delayMs < deadline);
    let failure: GithubFailure;
    let lastErr: unknown;
    try {
      const v = await fn(remaining());
      if (!canRetry()) return v;
      const err = retryable(v);
      if (err === null) return v;
      lastErr = err;
      failure = classifyGithubError(err);
      if (!failure.transient || !IN_JOB_RETRYABLE.has(failure.cause)) return v;
    } catch (err) {
      // A caller-owned deadline/abort that fired is the caller's decision, not a blip to retry.
      if (!canRetry()) throw err;
      lastErr = err;
      failure = classifyGithubError(err);
      if (!failure.transient || !IN_JOB_RETRYABLE.has(failure.cause)) throw err;
    }
    opts.onRetry?.(failure, attempt, delayMs);
    await abortableSleep(sleep, delayMs, [signal, githubCancelSignal()]);
    if (cancelled()) throw signal?.aborted ? signal.reason : githubCancelSignal()?.reason;
    if (opts.deadline !== undefined && lockNow() >= opts.deadline) throw lastErr;
  }
}
