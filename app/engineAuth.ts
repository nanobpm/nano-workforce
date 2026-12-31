// Engine authentication — the ONE source of engine auth for every engine call (issue #1122).
//
// THE PROBLEM: the main engine client (the Camunda orchestration-cluster SDK, oca-js) honours the SDK auth
// env (`CAMUNDA_AUTH_STRATEGY=BASIC|OAUTH` + credentials), but every hand-rolled engine `fetch` side
// channel (startup preflight, reconcile probes, activation/incident pollers, demand reader,
// delivery-graph progress, operations) built its own `Authorization: Bearer $CAMUNDA_TOKEN` header —
// so under Basic/OAuth they got 401 and failed quietly, and (inversely) `CAMUNDA_TOKEN`, which is not
// an SDK config key, authenticated the side channels but not the main client.
//
// THE FIX (the class, not the instance): auth is resolved ONCE, from the SDK's own config, into one
// SDK client. That client is (a) the main engine client (`main.ts` hands it to
// `createNanoSdkEngineClient` via its `client` seam) and (b) the header provider for every raw
// engine request ({@link engineFetch} / {@link engineHeaders}) — so the OAuth token cache is shared and
// no call site ever constructs an engine `Authorization` header itself. `CAMUNDA_TOKEN` is kept as an
// nwf extension and MAPPED to the SDK's native `BEARER` strategy (`CAMUNDA_BEARER_TOKEN`), so it
// authenticates the main client — REST calls AND the Falcon WebSocket upgrade — too.
//
// Issue #1486: the client is oca-js (`@camunda8/orchestration-cluster-api`) directly, not the
// `@nanobpm/nano-sdk` wrapper. oca-js ships Falcon natively and its WebSocket upgrade reuses the
// client's auth headers for EVERY strategy, so job workers run `CAMUNDA_WORKER_TRANSPORT=auto` under
// NONE, BASIC, OAUTH and BEARER alike (the old "authenticated ⇒ pin REST" rule is gone). A guard test
// (`app/engineAuth.guard.test.ts`) fails if engine auth is constructed anywhere else.

import { createCamundaClient } from "@camunda8/orchestration-cluster-api";
import type { createNanoSdkEngineClient } from "@nanobpm/urban";
import { resolveEngineAddress } from "./enginePreflight.ts";

/** The urban runtime engine-client seam `createNanoSdkEngineClient({ client })` accepts. */
type NanoSdkClient = NonNullable<Parameters<typeof createNanoSdkEngineClient>[0]["client"]>;

/** The resolved engine auth strategy. `BEARER` is the nwf `CAMUNDA_TOKEN` mapping. */
export type EngineAuthStrategy = "NONE" | "BASIC" | "OAUTH" | "BEARER";

/** An auth-header provider for raw engine requests. */
export interface EngineAuth {
  readonly strategy: EngineAuthStrategy;
  /** The auth headers to attach to an engine request (lower-cased keys; `{}` for NONE). */
  headers(): Promise<Record<string, string>>;
}

/** The SDK client shape this module needs (the full client is returned to callers untouched). */
type SdkClient = ReturnType<typeof createCamundaClient>;

/** The SDK auth keys this module forwards from the environment into the SDK config (exported for tests). */
export const SDK_AUTH_KEYS = [
  "CAMUNDA_AUTH_STRATEGY",
  "CAMUNDA_BASIC_AUTH_USERNAME",
  "CAMUNDA_BASIC_AUTH_PASSWORD",
  "CAMUNDA_CLIENT_ID",
  "CAMUNDA_CLIENT_SECRET",
  "CAMUNDA_OAUTH_URL",
  "CAMUNDA_TOKEN_AUDIENCE",
] as const;

type Env = Readonly<Record<string, string | undefined>>;

function nonBlank(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t ? t : undefined;
}

/** A credential value forwarded VERBATIM (whitespace can be significant in a password/secret);
 *  only an all-blank value counts as unset. */
function presentVerbatim(v: string | undefined): string | undefined {
  return v !== undefined && v.trim() !== "" ? v : undefined;
}

/** Pure: which strategy the environment selects. An explicit SDK strategy wins; otherwise a
 *  `CAMUNDA_TOKEN` maps to `BEARER`; otherwise `NONE`. Throws on an unknown strategy so a typo is
 *  loud at boot instead of a silent unauthenticated client. */
export function resolveEngineAuthStrategy(env: Env = process.env): EngineAuthStrategy {
  const raw = nonBlank(env.CAMUNDA_AUTH_STRATEGY)?.toUpperCase();
  if (raw === "BASIC" || raw === "OAUTH") return raw;
  if (raw !== undefined && raw !== "NONE") {
    throw new Error(`CAMUNDA_AUTH_STRATEGY="${env.CAMUNDA_AUTH_STRATEGY}" is not one of NONE, BASIC, OAUTH`);
  }
  return nonBlank(env.CAMUNDA_TOKEN) ? "BEARER" : "NONE";
}

function lowerKeys(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = v;
  return out;
}

/** The oca-js job-worker transports (`CAMUNDA_WORKER_TRANSPORT`). */
export type EngineWorkerTransport = "auto" | "falcon" | "rest";

/** Pure: the job-worker transport. Every auth strategy gets the requested transport (default
 *  `auto`: Falcon when the engine offers it, else REST) — oca-js authenticates the Falcon upgrade
 *  with the client's own auth headers, so there is no longer an auth-driven REST pin (issue #1486).
 *  Throws on an unknown value so a typo is loud at boot. */
export function resolveEngineTransport(requested: string | undefined): EngineWorkerTransport {
  const t = nonBlank(requested)?.toLowerCase() ?? "auto";
  if (t === "auto" || t === "falcon" || t === "rest") return t;
  throw new Error(`CAMUNDA_TRANSPORT="${requested}" is not one of auto, falcon, rest`);
}

export interface EngineClientOptions {
  restAddress: string;
  transport?: string;
  env?: Env;
  /** The fetch the client sends REST requests through — urban's measuring fetch, so paged searches
   *  report transport-measured `responseBytes` (#1536). Defaults to the global fetch. */
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}

/** Pure: the oca-js config for a strategy + environment (exported for tests). */
export function engineClientConfig(opts: EngineClientOptions): Record<string, string> {
  const env = opts.env ?? process.env;
  const strategy = resolveEngineAuthStrategy(env);
  const config: Record<string, string> = {
    CAMUNDA_REST_ADDRESS: opts.restAddress,
    CAMUNDA_WORKER_TRANSPORT: resolveEngineTransport(opts.transport),
    CAMUNDA_AUTH_STRATEGY: strategy,
  };
  if (strategy === "BASIC" || strategy === "OAUTH") {
    for (const k of SDK_AUTH_KEYS) {
      const v = presentVerbatim(env[k]);
      if (v !== undefined && k !== "CAMUNDA_AUTH_STRATEGY") config[k] = v;
    }
  }
  if (strategy === "BEARER") {
    // oca-js's native static-bearer strategy: `Authorization: Bearer <token>` on every REST request
    // and on the Falcon upgrade, via the same auth-header path as BASIC/OAUTH.
    const bearer = presentVerbatim(env.CAMUNDA_TOKEN);
    if (bearer !== undefined) config.CAMUNDA_BEARER_TOKEN = bearer;
  }
  return config;
}

/** The environment the SDK hydrates its remaining settings from, without BLANK auth keys: its
 *  required-key check reads `env[k] ?? config[k]`, so an exported-but-empty credential would shadow
 *  the one we resolved and fail the client with CONFIG_MISSING_REQUIRED. */
function sdkEnv(source: Env): Env {
  const env: Record<string, string | undefined> = { ...source };
  for (const k of [...SDK_AUTH_KEYS, "CAMUNDA_BEARER_TOKEN"]) {
    if (nonBlank(env[k]) === undefined) delete env[k];
  }
  return env;
}

/** Build THE engine SDK client with auth resolved from the environment, plus its header provider. */
export function createAuthenticatedEngineClient(opts: EngineClientOptions): { client: SdkClient; auth: EngineAuth } {
  const strategy = resolveEngineAuthStrategy(opts.env ?? process.env);
  // An explicit `opts.env` is the WHOLE environment: hand it to oca-js too, or it hydrates from
  // process.env and a host's ambient CAMUNDA_* values leak into (and break) the derived config.
  const client = decrementRetriesOnFail(
    createCamundaClient({
      config: engineClientConfig(opts),
      env: sdkEnv(opts.env ?? process.env),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    }),
    resolveEngineTransport(opts.transport) === "rest",
  );
  const auth: EngineAuth = {
    strategy,
    headers: async () => lowerKeys(await client.getAuthHeaders()),
  };
  return { client, auth };
}

/** urban's `createClient` seam options (the measuring `fetch` among them). */
type CreateClientSeam = NonNullable<Parameters<typeof createNanoSdkEngineClient>[0]["createClient"]>;

/** THE boot path's client factory for urban's `createClient` seam (#1536): builds the ONE
 *  authenticated client over urban's measuring fetch (so paged searches report `responseBytes`),
 *  installs its auth as the process-wide header provider, and returns `wrap(client)` (e.g. worker
 *  transport tracking). Throws when the wrapped client no longer satisfies urban's seam. */
export function meteredEngineClientFactory(opts: Omit<EngineClientOptions, "fetch">, wrap: (client: SdkClient) => unknown = (c) => c): CreateClientSeam {
  return ({ fetch }) => {
    const oauthUrl = (opts.env ?? process.env).CAMUNDA_OAUTH_URL;
    const unmetered = oauthUrl ? [oauthUrl] : [];
    const built = createAuthenticatedEngineClient(
      fetch ? { ...opts, fetch: gatewayOnlyFetch(opts.restAddress, fetch, undefined, unmetered) } : opts,
    );
    const client = wrap(built.client);
    if (!isNanoSdkClient(client)) throw new Error("engine SDK client does not implement the urban NanoSdkClient seam");
    setEngineAuth(built.auth);
    return client;
  };
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Route ONLY engine-gateway requests (URLs under `restAddress`) through the measuring fetch; any
 *  other request the SDK sends through the injected fetch — the OAuth token endpoint above all —
 *  goes through the unmetered global fetch, so it never charges the gateway byte budget (#1536).
 *  `unmeteredUrls` (the configured OAuth token URL) are excluded FIRST, so a token endpoint a reverse
 *  proxy serves under the gateway prefix (e.g. `/v2/oauth/token`) is still never metered. */
export function gatewayOnlyFetch(
  restAddress: string,
  metered: FetchFn,
  plain: FetchFn = (i, n) => globalThis.fetch(i, n),
  unmeteredUrls: readonly string[] = [],
): FetchFn {
  const base = restAddress.replace(/\/+$/, "");
  const stripQuery = (u: string) => u.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const excluded = new Set(unmeteredUrls.map(stripQuery).filter((u) => u !== ""));
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (excluded.has(stripQuery(url))) return plain(input, init);
    const onGateway = url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);
    return onGateway ? metered(input, init) : plain(input, init);
  };
}

/** Urban's job adapter fails a job WITHOUT a retry count and relies on the SDK to decrement the
 *  job's remaining retries (the nano-sdk contract). oca-js's `job.fail` sends the body verbatim, and
 *  the REST API treats an omitted `retries` as 0 — a transient handler failure would raise an
 *  incident at once instead of being redelivered. Restore the decrement on every worker's jobs: an
 *  explicit `retries` (e.g. urban's `0` for a BPMN error) is kept as-is.
 *
 *  A retry-later failure carries `retryBackOff` and the job's undiminished retries (issue #2084). Unless
 *  the transport is REST (`keepRetries`), it spends a retry too: were the back-off dropped on the way, the
 *  job would otherwise run again at once, without end. */
export function decrementRetriesOnFail<C extends { createJobWorker: SdkClient["createJobWorker"] }>(client: C, keepRetries = false): C {
  const original = client.createJobWorker.bind(client);
  const wrapped: SdkClient["createJobWorker"] = (config) =>
    original({
      ...config,
      jobHandler: (job) => {
        const fail = job.fail.bind(job);
        job.fail = (reason) => {
          const spent = Math.max(0, (job.retries ?? 1) - 1);
          if (reason.retries === undefined) return fail({ ...reason, retries: spent });
          return fail(reason.retryBackOff && !keepRetries ? { ...reason, retries: Math.min(reason.retries, spent) } : reason);
        };
        return config.jobHandler(job);
      },
    });
  Object.defineProperty(client, "createJobWorker", { value: wrapped, configurable: true, writable: true });
  return client;
}

let current: EngineAuth | undefined;

/** Install the process-wide engine auth (called once by `main.ts` with the main client's provider). */
export function setEngineAuth(auth: EngineAuth): void {
  current = auth;
}

/** The process-wide engine auth. Lazily resolved from the environment when `main.ts` has not
 *  installed one (operations run in-process with the app, so this is the same resolution). */
export function engineAuth(): EngineAuth {
  if (!current) {
    current = createAuthenticatedEngineClient({ restAddress: resolveEngineAddress().restAddress, transport: "rest" }).auth;
  }
  return current;
}

/** Test seam: forget the installed provider. */
export function resetEngineAuthForTest(): void {
  current = undefined;
  authBackoff = new WeakMap();
  authGeneration = new WeakMap();
}

/** A static header provider (tests, or a caller that already holds headers). */
export function staticEngineAuth(headers: Record<string, string>, strategy: EngineAuthStrategy = "NONE"): EngineAuth {
  return { strategy, headers: async () => lowerKeys(headers) };
}

let lastHeaderError: string | undefined;

/** Auth-outage backoff (issue #1122). After a provider failure, further header requests skip the
 *  provider (and its up-to-{@link ENGINE_AUTH_HEADER_TIMEOUT_MS} wait) until a retry time, so an
 *  outage cannot stretch every poll pass to N requests × timeout. The delay doubles from
 *  {@link ENGINE_AUTH_BACKOFF_MIN_MS} and is CAPPED at {@link ENGINE_AUTH_BACKOFF_MAX_MS}, so recovery
 *  is noticed within a minute; the first success resets it. Keyed per provider. */
export const ENGINE_AUTH_BACKOFF_MIN_MS = 1_000;
export const ENGINE_AUTH_BACKOFF_MAX_MS = 60_000;
interface AuthBackoff {
  delayMs: number;
  retryAt: number;
}
let authBackoff = new WeakMap<EngineAuth, AuthBackoff>();
/** Per-provider recovery generation: bumped on every success so a failure from an attempt that
 *  STARTED before the latest success cannot resurrect a backoff that success cleared. */
let authGeneration = new WeakMap<EngineAuth, number>();
let clock: () => number = Date.now;

/** Test seam: override the backoff clock (pass nothing to restore `Date.now`) and clear backoff state. */
export function setEngineAuthClockForTest(now?: () => number): void {
  clock = now ?? Date.now;
  authBackoff = new WeakMap();
  authGeneration = new WeakMap();
  lastHeaderError = undefined;
}

/** The current backoff state for a provider (undefined when healthy) — for tests and diagnostics. */
export function engineAuthBackoff(auth?: EngineAuth): Readonly<AuthBackoff> | undefined {
  return authBackoff.get(auth ?? engineAuth());
}

/** The default deadline for resolving auth headers when the caller supplies no abort signal. */
export const ENGINE_AUTH_HEADER_TIMEOUT_MS = 30_000;

/** Headers for a sequence of engine requests: either a fixed map (tests) or a resolver called PER
 *  REQUEST, so a long multi-page sweep never reuses an OAuth token that expired mid-sweep. */
export type EngineHeaderSource = Record<string, string> | (() => Promise<Record<string, string>>);

/** A per-request header source over the engine auth provider (see {@link EngineHeaderSource}). */
export function engineHeaderSource(base: Record<string, string> = {}, auth?: EngineAuth): EngineHeaderSource {
  return () => engineHeaders(base, auth);
}

/** Resolve an {@link EngineHeaderSource} for ONE request. */
export async function resolveEngineHeaders(source: EngineHeaderSource): Promise<Record<string, string>> {
  return typeof source === "function" ? source() : source;
}

/** The headers for a raw engine request: `base` merged with the auth provider's headers.
 *
 *  FAILS SOFT: a provider failure (e.g. the OAuth token endpoint is down or credentials are wrong)
 *  never throws here. It is logged (once per distinct message) and `base` is returned
 *  unauthenticated, so the request itself fails (401) INSIDE the caller's best-effort transport
 *  handling — the pollers' "a transport failure leaves state untouched and the next pass retries"
 *  contract holds, and one failing provider cannot starve the later passes of a poll cycle. */
export async function engineHeaders(
  base: Record<string, string> = {},
  auth?: EngineAuth,
  signal?: AbortSignal | null,
  timeoutMs: number = ENGINE_AUTH_HEADER_TIMEOUT_MS,
): Promise<Record<string, string>> {
  // Honour the caller's deadline while awaiting the provider: race it against the signal WITHOUT
  // cancelling the (shared) provider work, so a stalled OAuth token fetch cannot outlast the
  // caller's timeout. An abort rejects with the signal's reason, like `fetch` itself would.
  signal?.throwIfAborted();
  // With no caller signal, bound the wait with a finite default deadline: a stalled OAuth provider
  // must never hang a poll pass (and, because `main.ts` schedules the next pass only after this one
  // settles, every future pass). That deadline is a SOFT provider failure (logged, sent
  // unauthenticated), unlike a caller abort, which still rejects with the caller's reason.
  const provider = auth ?? engineAuth();
  const backoff = authBackoff.get(provider);
  // Inside an outage backoff window: fail soft immediately instead of waiting on a provider that just
  // failed. The request goes out unauthenticated and fails fast in the caller's best-effort handling.
  if (backoff && clock() < backoff.retryAt) return { ...base };
  const deadline = signal ?? AbortSignal.timeout(timeoutMs);
  const startGeneration = authGeneration.get(provider) ?? 0;
  try {
    const authHeaders = await raceAbort(provider.headers(), deadline);
    const headers = { ...base, ...authHeaders };
    lastHeaderError = undefined;
    authBackoff.delete(provider); // first success resets the backoff
    authGeneration.set(provider, (authGeneration.get(provider) ?? 0) + 1);
    return headers;
  } catch (err) {
    // Every failure — a provider rejection, the default deadline, AND a caller's deadline expiring
    // while the provider had not answered — counts toward the same capped backoff (issue #1127).
    // Otherwise a stalled provider plus callers that always pass a signal would bypass the backoff
    // and every pass would wait out its full (e.g. 3 s) deadline again.
    // Read the CURRENT backoff (not the pre-await snapshot) so overlapping failures each count toward
    // doubling, and ignore a failure from an attempt that predates the latest success.
    if ((authGeneration.get(provider) ?? 0) === startGeneration) {
      const latest = authBackoff.get(provider);
      const delayMs = latest ? Math.min(latest.delayMs * 2, ENGINE_AUTH_BACKOFF_MAX_MS) : ENGINE_AUTH_BACKOFF_MIN_MS;
      authBackoff.set(provider, { delayMs, retryAt: clock() + delayMs });
    }
    if (signal?.aborted && err === signal.reason) throw err;
    const msg =
      !signal && deadline.aborted && err === deadline.reason
        ? `auth provider did not answer within ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
    if (msg !== lastHeaderError) {
      lastHeaderError = msg;
      console.error(`[engine-auth] could not resolve engine auth headers (request sent unauthenticated): ${msg}`);
    }
    return { ...base };
  }
}

function raceAbort<T>(p: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** THE way to `fetch` an engine REST URL. Every raw engine request goes through here so its
 *  `Authorization` comes from the one provider. */
export async function engineFetch(
  url: string,
  init: RequestInit = {},
  opts: { auth?: EngineAuth; fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const base: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => {
    base[k] = v;
  });
  return fetchImpl(url, { ...init, headers: await engineHeaders(base, opts.auth, init.signal) });
}

/** One-line description of the resolved strategy, for boot logs and auth-failure hints. */
export function describeEngineAuth(strategy: EngineAuthStrategy): string {
  switch (strategy) {
    case "BASIC":
      return "Basic auth (CAMUNDA_AUTH_STRATEGY=BASIC, CAMUNDA_BASIC_AUTH_USERNAME/CAMUNDA_BASIC_AUTH_PASSWORD)";
    case "OAUTH":
      return "OAuth (CAMUNDA_AUTH_STRATEGY=OAUTH, CAMUNDA_CLIENT_ID/CAMUNDA_CLIENT_SECRET/CAMUNDA_OAUTH_URL)";
    case "BEARER":
      return "static bearer token (CAMUNDA_TOKEN)";
    default:
      return "no authentication (set CAMUNDA_AUTH_STRATEGY=BASIC|OAUTH, or CAMUNDA_TOKEN)";
  }
}

/** The raw-REST engine context threaded to pollers/probes: the address plus (optionally) an explicit
 *  auth provider. Omit `auth` to use the process-wide provider ({@link engineAuth}). */
export interface EngineRest {
  restAddress: string;
  auth?: EngineAuth;
}

/** Narrow the authenticated SDK client to the urban runtime's `NanoSdkClient` seam (the SDK's typed
 *  deployment result has no index signature, so the structural types disagree only nominally). */
export function isNanoSdkClient(client: unknown): client is NanoSdkClient {
  return (
    typeof client === "object" &&
    client !== null &&
    "createDeployment" in client &&
    typeof client.createDeployment === "function" &&
    "createProcessInstance" in client &&
    typeof client.createProcessInstance === "function"
  );
}
