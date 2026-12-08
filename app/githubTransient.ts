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

/** The reset instant advertised by `retry-after` (seconds) or `x-ratelimit-reset` (epoch seconds). */
export function retryAtFromHeaders(headers: HeaderBag, now: Date = new Date()): Date | null {
  const retryAfter = Number(headers.get("retry-after") ?? "");
  if (Number.isFinite(retryAfter) && retryAfter > 0 && (headers.get("retry-after") ?? "").trim() !== "") {
    return new Date(now.getTime() + retryAfter * 1000);
  }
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
const PRIMARY_RE = /api rate limit exceeded|rate limit exceeded|RATE_LIMITED|x-ratelimit-remaining:\s*0|\bHTTP 429\b|\bgithub 429\b|Too Many Requests/i;
const TIMEOUT_RE = /\btimed? ?out\b|ETIMEDOUT|ESOCKETTIMEDOUT|deadline exceeded|context deadline/i;
const NETWORK_RE =
  /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network is unreachable|connection reset|TLS handshake|unexpected EOF|could not resolve host|error connecting to/i;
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
    retryAt: headers ? retryAtFromHeaders(headers, now) : null,
    rateLimitRemaining: rateLimited ? 0 : Number.isFinite(remaining) ? remaining : null,
  });
}

/** Classify any thrown GitHub read failure as transient (retry later) or permanent (escalate). */
export function classifyGithubError(err: unknown): GithubFailure {
  const detail = (err instanceof Error ? err.message : String(err)).trim().slice(0, 500);
  const structured = err instanceof GithubReadError ? err : null;
  const status = structured?.status ?? null;
  let retryAt = structured?.retryAt ?? null;
  if (retryAt === null) {
    const m = RESET_RE.exec(detail);
    if (m) retryAt = new Date(Number(m[1]) * 1000);
  }
  const t = (cause: GithubFailureCause): GithubFailure => ({ transient: true, cause, retryAt, detail });
  const p = (cause: GithubFailureCause): GithubFailure => ({ transient: false, cause, retryAt: null, detail });
  // Rate limits first: GitHub reports them as 403 OR 429, so they must win over the 403 auth branch.
  if (SECONDARY_RE.test(detail)) return t("secondary-rate-limit");
  if (status === 429 || PRIMARY_RE.test(detail) || ((status === 403 || status === 429) && structured?.rateLimitRemaining === 0)) {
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
}

// REST `core` and GraphQL have SEPARATE quota pools; one last-response value would let a healthy REST
// pool mask an exhausted GraphQL one. Track each pool and pace on the most constrained.
const pools = new Map<string, GithubQuota>();
let passStart: Map<string, { remaining: number; resetAt: number | null }> | null = null;

function emptyPool(resource: string): GithubQuota {
  return { resource, limit: null, remaining: null, resetAt: null, observedAt: null, passCost: null };
}

/** Record the rate-limit headers of any GitHub response (no-op when absent). The pool comes from
 * `x-ratelimit-resource` (GitHub sends it on every response), defaulting to `core`. */
export function recordGithubQuota(headers: HeaderBag, now: Date = new Date()): void {
  const rem = headers.get("x-ratelimit-remaining");
  if (rem === null || rem.trim() === "") return;
  const remaining = Number(rem);
  if (!Number.isFinite(remaining)) return;
  const resource = (headers.get("x-ratelimit-resource") ?? "").trim() || "core";
  const prev = pools.get(resource) ?? emptyPool(resource);
  const limit = Number(headers.get("x-ratelimit-limit") ?? "");
  const reset = Number(headers.get("x-ratelimit-reset") ?? "");
  pools.set(resource, {
    ...prev,
    limit: Number.isFinite(limit) && limit > 0 ? limit : prev.limit,
    remaining,
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : prev.resetAt,
    observedAt: now,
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
    recordGithubQuota({ get: (k: string) => h.get(k.toLowerCase()) ?? null }, now);
  }
}

/** Snapshot every pool at the start of a poll pass, so {@link endGithubQuotaPass} can measure what
 * the pass actually cost. */
export function beginGithubQuotaPass(): void {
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
    if (spent >= 0) pools.set(k, { ...q, passCost: spent });
  }
  passStart = null;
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
  return qs.reduce((d, q) => Math.max(d, pollDelayForQuota(baseMs, q, now, opts)), baseMs);
}

/** The poll interval for one pool. When the per-pass cost has been MEASURED, the interval is derived
 * from it: a pass may start only as often as `remaining / passCost` passes fit before the reset, and
 * once `remaining` cannot fund another pass the loop waits for the reset. Before a cost is measured,
 * fall back to stretching the interval once the pool drops below `lowWater` of its limit. Capped at
 * the time until reset (+ margin) and `maxMs`. */
export function pollDelayForQuota(baseMs: number, q: GithubQuota, now: Date = new Date(), opts: { lowWater?: number; maxMs?: number } = {}): number {
  const lowWater = opts.lowWater ?? 0.2;
  const maxMs = opts.maxMs ?? 15 * 60_000;
  if (q.remaining === null || q.resetAt === null) return baseMs;
  const untilReset = q.resetAt.getTime() - now.getTime();
  if (untilReset <= 0) return baseMs;
  const waitForReset = Math.min(maxMs, Math.max(baseMs, untilReset + 5000));
  if (q.remaining <= 0) return waitForReset;
  const cost = q.passCost ?? null;
  if (cost !== null && cost > 0) {
    if (q.remaining < cost) return waitForReset;
    const passes = Math.floor(q.remaining / cost);
    return Math.min(maxMs, untilReset + 5000, Math.max(baseMs, Math.ceil(untilReset / passes)));
  }
  const limit = q.limit ?? 5000;
  if (q.remaining > limit * lowWater) return baseMs;
  // Spread what's left: the fraction of budget remaining scales the interval inversely.
  const stretch = (limit * lowWater) / Math.max(1, q.remaining);
  return Math.min(maxMs, untilReset + 5000, Math.max(baseMs, Math.round(baseMs * stretch)));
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
  etagCache.clear();
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/** The ONE token-transport fetch for api.github.com: records quota from every response and serves
 * GETs through an ETag conditional-request cache (a 304 replays the cached body and costs no primary
 * rate-limit request). The cache is keyed by URL + authorization so two tokens never share bodies. */
export async function githubFetch(url: string, init: RequestInit = {}, fetchImpl: FetchFn = fetch): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const cacheable = method === "GET";
  const key = `${headers.get("authorization") ?? ""} ${url}`;
  const cached = cacheable ? etagCache.get(key) : undefined;
  if (cached) headers.set("if-none-match", cached.etag);
  let r: Response;
  try {
    r = await fetchImpl(url, { ...init, headers });
  } catch (err) {
    throw new GithubReadError(`github fetch failed: ${err instanceof Error ? err.message : String(err)}`, {
      timedOut: err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"),
    });
  }
  recordGithubQuota(r.headers);
  if (cached && r.status === 304) {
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
      throw new GithubReadError(`github body read failed: ${err instanceof Error ? err.message : String(err)}`, {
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
