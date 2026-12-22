// Shared in-process keep-alive GitHub REST client (issue #1858).
//
// The submit path used to spawn one `gh` subprocess per GitHub read, and each subprocess opened a new
// TCP+TLS connection. When the host's new connections to the API are intermittently dropped, every one
// of those connects was separately exposed to a 1/3/7 s SYN retransmit, so a submit could take 10 s+.
// This client keeps connections alive and reuses them across reads, abandons a connect that does not
// complete within a short connect timeout (separate from the overall request deadline), and retries it
// a bounded number of times — but only when the request is known NOT to have been sent, or is an
// idempotent read.
//
// Token handling (issue #1858 "Token handling"): the token comes from `GITHUB_TOKEN` when set, else from
// `gh auth token` (stdout captured directly, never logged). It lives only in a private field of the
// client: it is never written to `process.env`, a file, the database, a process variable or a command
// argument, and no method returns it. It is sent only to the client's own API origin; a redirect to any
// other host drops it. A 401 discards the cached token, fetches it once more and retries once.

import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { readEnv } from "./contracts.ts";
import { GithubReadError, githubHttpError, recordGithubQuota } from "./githubTransient.ts";
import { attributedSite, recordGithubCall, requireSite, urlPool } from "./githubUsage.ts";

/** Default connect timeout: a dropped SYN is abandoned after ~1 s instead of waiting out TCP retransmits. */
export const GITHUB_CONNECT_TIMEOUT_MS = 1_000;
/** Connect attempts after the first one (bounded). */
export const GITHUB_CONNECT_RETRIES = 2;
const MAX_REDIRECTS = 3;

/** Reads the token. Must never log or include the token in an error. `null` = no token available. */
export type TokenSource = () => Promise<string | null>;

/** The default token source: `GITHUB_TOKEN` when set, else `gh auth token` (output captured, never logged). */
const defaultTokenSource: TokenSource = async () => {
  const env = readEnv("GITHUB_TOKEN");
  if (env) return env;
  return await new Promise<string | null>((resolve) => {
    // No token in argv or env; the child inherits the app env, which holds no token here.
    execFile("gh", ["auth", "token"], { timeout: 10_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) {
        // Deliberately not including stdout/stderr: either could carry the credential.
        console.warn("[github-client] could not read a token from gh (exit non-zero) — falling back to gh subprocess reads");
        resolve(null);
        return;
      }
      const t = String(stdout).trim();
      resolve(t === "" ? null : t);
    });
  });
};

/** A request failure whose request is known not to have reached the server (connect did not complete). */
class NotSentError extends Error {
  readonly timedOut: boolean;
  constructor(message: string, timedOut: boolean) {
    super(message);
    this.name = "NotSentError";
    this.timedOut = timedOut;
  }
}

export interface GithubHttpResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: { get(name: string): string | null };
  readonly body: string;
}

export interface GithubRequest {
  readonly method?: string;
  /** API path (e.g. `repos/o/r/pulls/1`) or an absolute URL on the client's origin. */
  readonly path: string;
  readonly site: string;
  readonly body?: string;
  readonly accept?: string;
  /** Overall deadline for the whole call (every attempt). 0/absent = none. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface GithubHttpClientOptions {
  /** Origin of the API (default `https://api.github.com`). Tests point it at a local fake server. */
  readonly baseUrl?: string;
  readonly connectTimeoutMs?: number;
  readonly connectRetries?: number;
  readonly tokenSource?: TokenSource;
  /** Test seam: wraps the agent's connection factory (e.g. to simulate a connect that hangs). */
  readonly createConnection?: (opts: http.ClientRequestArgs, fallback: () => import("node:net").Socket) => import("node:stream").Duplex;
}

const IDEMPOTENT = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"]);

export class GithubHttpClient {
  readonly #base: URL;
  readonly #agent: http.Agent;
  readonly #connectTimeoutMs: number;
  readonly #connectRetries: number;
  readonly #tokenSource: TokenSource;
  #token: Promise<string | null> | null = null;
  readonly #connected = new WeakSet<object>();

  constructor(opts: GithubHttpClientOptions = {}) {
    this.#base = new URL(opts.baseUrl ?? "https://api.github.com");
    this.#connectTimeoutMs = opts.connectTimeoutMs ?? GITHUB_CONNECT_TIMEOUT_MS;
    this.#connectRetries = opts.connectRetries ?? GITHUB_CONNECT_RETRIES;
    this.#tokenSource = opts.tokenSource ?? defaultTokenSource;
    const agentOpts = { keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 16, maxFreeSockets: 4, scheduling: "lifo" as const };
    const agent = this.#base.protocol === "http:" ? new http.Agent(agentOpts) : new https.Agent(agentOpts);
    const hook = opts.createConnection;
    if (hook) {
      // biome-ignore lint/plugin: node:http Agent#createConnection is untyped on the instance
      const original = (agent as unknown as { createConnection: (o: http.ClientRequestArgs, cb?: unknown) => import("node:net").Socket }).createConnection.bind(agent);
      Object.defineProperty(agent, "createConnection", { value: (o: http.ClientRequestArgs) => hook(o, () => original(o)) });
    }
    this.#agent = agent;
  }

  /** Never reveal the credential through inspection or serialisation. */
  toJSON(): object {
    return { baseUrl: this.#base.origin };
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `GithubHttpClient(${this.#base.origin})`;
  }

  /** Whether a token is available (resolves it once). Never returns the token itself. */
  async hasToken(signal?: AbortSignal): Promise<boolean> {
    return (await this.#awaitToken(signal)) !== null;
  }

  /** Wait for the shared token lookup, bounded by THIS caller's signal: an abort rejects only this
   *  caller's wait (as a timed-out {@link GithubReadError}) and never cancels the shared lookup. */
  #awaitToken(signal: AbortSignal | undefined): Promise<string | null> {
    const lookup = this.#getToken();
    if (!signal) return lookup;
    const aborted = (): GithubReadError => new GithubReadError("github request aborted: token lookup", { timedOut: true });
    if (signal.aborted) return Promise.reject(aborted());
    return new Promise((resolve, reject) => {
      const onAbort = (): void => reject(aborted());
      signal.addEventListener("abort", onAbort, { once: true });
      lookup.then(
        (t) => {
          signal.removeEventListener("abort", onAbort);
          resolve(t);
        },
        (e: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  }

  /** Close idle keep-alive sockets (tests / shutdown). */
  close(): void {
    this.#agent.destroy();
  }

  #getToken(): Promise<string | null> {
    if (!this.#token) {
      const lookup: Promise<string | null> = this.#tokenSource()
        .catch(() => null)
        .then((t) => {
          // Never cache a failed lookup: one failed `gh auth token` must not disable the client
          // for the life of the process. The next request looks the token up again.
          if (t === null && this.#token === lookup) this.#token = null;
          return t;
        });
      this.#token = lookup;
    }
    return this.#token;
  }

  /** Perform a request; a non-2xx status is returned, not thrown (callers classify it). Throws a
   *  {@link GithubReadError} on a transport failure. */
  async request(req: GithubRequest): Promise<GithubHttpResponse> {
    const site = requireSite(req.site);
    const deadline = req.timeoutMs && req.timeoutMs > 0 ? AbortSignal.timeout(req.timeoutMs) : undefined;
    const signal = deadline && req.signal ? AbortSignal.any([deadline, req.signal]) : (deadline ?? req.signal);
    const started = Date.now();
    let token = await this.#awaitToken(signal);
    let refreshed = false;
    let url = req.path.startsWith("http://") || req.path.startsWith("https://") ? new URL(req.path) : new URL(req.path.replace(/^\/+/, ""), `${this.#base.origin}/`);
    let method = (req.method ?? "GET").toUpperCase();
    let body = req.body;
    for (let hops = 0; ; ) {
      const sameOrigin = url.origin === this.#base.origin;
      let res: GithubHttpResponse;
      try {
        res = await this.#withConnectRetry(url, method, body, sameOrigin ? token : null, req.accept, signal);
      } catch (err) {
        // A transport failure (connect timeout, socket error, abort) is still a call: record it
        // once, with no status, exactly as githubFetchOnce does, then rethrow.
        recordGithubCall({ ts: new Date(started).toISOString(), site: attributedSite(site), pool: urlPool(url.href, null), transport: "token", status: null, rateLimited: false, cost: null, durationMs: Date.now() - started });
        throw err;
      }
      if (sameOrigin) recordGithubQuota(res.headers);
      if (res.status === 401 && sameOrigin && token !== null && !refreshed) {
        // Discard the cached token, fetch it once more, retry once.
        refreshed = true;
        this.#token = null;
        token = await this.#awaitToken(signal);
        continue;
      }
      const location = res.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(res.status) && location && hops < MAX_REDIRECTS) {
        hops++;
        url = new URL(location, url);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        continue;
      }
      recordGithubCall({
        ts: new Date(started).toISOString(),
        site: attributedSite(site),
        pool: urlPool(url.href, res.headers.get("x-ratelimit-resource")),
        transport: "token",
        status: res.status,
        rateLimited: res.status === 403 || res.status === 429 ? (res.headers.get("x-ratelimit-remaining") ?? "").trim() === "0" || res.headers.get("retry-after") !== null : false,
        cost: null,
        durationMs: Date.now() - started,
      });
      return res;
    }
  }

  /** GET a JSON document; throws a {@link GithubReadError} on a non-2xx status. */
  async getJson(path: string, opts: { site: string; timeoutMs?: number; signal?: AbortSignal; accept?: string }): Promise<unknown> {
    const r = await this.request({ path, ...opts });
    if (r.status < 200 || r.status > 299) throw githubHttpError(r, r.body);
    try {
      return JSON.parse(r.body);
    } catch (err) {
      throw new GithubReadError(`github malformed JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async #withConnectRetry(url: URL, method: string, body: string | undefined, token: string | null, accept: string | undefined, signal: AbortSignal | undefined): Promise<GithubHttpResponse> {
    const idempotent = IDEMPOTENT.has(method);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(url, method, body, token, accept, signal);
      } catch (err) {
        if (signal?.aborted) throw new GithubReadError(`github request aborted: ${method} ${url.pathname}`, { timedOut: true });
        const retriable = attempt < this.#connectRetries && (err instanceof NotSentError || idempotent);
        if (!retriable) {
          if (err instanceof GithubReadError) throw err;
          throw new GithubReadError(`github transport error: ${method} ${url.pathname}: ${errorText(err)}`, {
            timedOut: err instanceof NotSentError && err.timedOut,
          });
        }
      }
    }
  }

  #once(url: URL, method: string, body: string | undefined, token: string | null, accept: string | undefined, signal: AbortSignal | undefined): Promise<GithubHttpResponse> {
    const headers: Record<string, string> = {
      accept: accept ?? "application/vnd.github+json",
      "user-agent": "nano-workforce",
      "x-github-api-version": "2022-11-28",
      // GitHub (not engine) credential: only ever passed for the client's own API origin (see request()).
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(body));
    }
    const mod = url.protocol === "http:" ? http : https;
    return new Promise<GithubHttpResponse>((resolve, reject) => {
      let connectTimer: NodeJS.Timeout | null = null;
      let connected = false;
      const req = mod.request(url, { method, headers, agent: this.#agent, ...(signal ? { signal } : {}) }, (res) => {
        const chunks: Buffer[] = [];
        const h = res.headers;
        const status = res.statusCode ?? 0;
        const settle = (): void =>
          resolve({
            status,
            statusText: res.statusMessage ?? "",
            headers: {
              get: (name: string) => {
                const v = h[name.toLowerCase()];
                return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v;
              },
            },
            body: Buffer.concat(chunks).toString("utf8"),
          });
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (e) => {
          // A non-2xx status and its headers (Retry-After, rate-limit quota) are already received:
          // keep them so the caller records quota and honours Retry-After, instead of turning the
          // response into a status-less transport error that is retried at once. The error body
          // is best-effort only. A 2xx body that fails is still an error (its data is incomplete).
          if (status < 200 || status > 299) settle();
          else reject(new GithubReadError(`github body read failed: ${errorText(e)}`));
        });
        res.on("end", settle);
      });
      const clear = () => {
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = null;
      };
      req.on("socket", (socket) => {
        // On https the connection is only established once the TLS handshake completes, so a socket
        // whose TCP connect finished but whose handshake has not is NOT reused/connected.
        const tls = url.protocol === "https:";
        const reused =
          this.#connected.has(socket) ||
          (!tls && "connecting" in socket && socket.connecting === false && typeof socket.remoteAddress === "string");
        if (reused) {
          connected = true;
          return;
        }
        connectTimer = setTimeout(() => {
          req.destroy(new NotSentError(`connect to ${url.host} timed out after ${this.#connectTimeoutMs}ms`, true));
        }, this.#connectTimeoutMs);
        // https: the connect timer covers the TLS handshake too — a stalled handshake is abandoned at
        // the connect timeout and (having sent nothing) is retried like a dropped SYN.
        socket.once(tls ? "secureConnect" : "connect", () => {
          connected = true;
          this.#connected.add(socket);
          clear();
        });
      });
      req.on("error", (err) => {
        clear();
        // Only an error BEFORE the connection is established proves the request was not sent.
        if (err instanceof NotSentError) reject(err);
        else if (!connected) reject(new NotSentError(err.message, false));
        else reject(err);
      });
      req.on("close", clear);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}

let shared: GithubHttpClient | null = null;

/** Whether the shared client is enabled (`NANO_PR_GITHUB_HTTP_CLIENT`, default on). */
export function githubHttpClientEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (readEnv("NANO_PR_GITHUB_HTTP_CLIENT", env) ?? "on").toLowerCase();
  return !(v === "off" || v === "0" || v === "false");
}

/** The ONE process-wide client (so every read shares its keep-alive pool). */
export function sharedGithubHttpClient(): GithubHttpClient {
  shared ??= new GithubHttpClient();
  return shared;
}

/** Test seam: replace (or reset with `null`) the shared client. */
export function setSharedGithubHttpClientForTests(client: GithubHttpClient | null): void {
  shared?.close();
  shared = client;
}

/** An error's message plus its node network `code` (e.g. `aborted (ECONNRESET)`), so a wrapped
 *  transport failure stays classifiable as transient by `classifyGithubError`. */
export function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const code = "code" in err && typeof err.code === "string" ? err.code : "";
  return code && !err.message.includes(code) ? `${err.message} (${code})` : err.message;
}
