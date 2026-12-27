// GitHub quota spend: per pool, per nwf call site and per agent command (issue #1345).
//
// nwf, every worker's agents (through the supervisor's `gh` broker) and the operator's own `gh` all
// spend ONE user's GitHub quota pools, and GitHub reports no per-client usage. This module makes the
// spend visible and attributable:
//
//   1. POOL SAMPLES — {@link recordRateLimitSamples} stores a `GET /rate_limit` body (free: it does not
//      count against the quota) change-only per pool, like `capacity_samples`. That is the TRUE burn of
//      every client together.
//   2. NWF CALLS — the two transports (`runGh` in app/github.ts, `githubFetch` in app/githubTransient.ts)
//      call {@link recordGithubCall} once per call with a REQUIRED `site` label ({@link requireSite}
//      throws without one, so a new reader can never go unattributed). Records buffer in memory and
//      the poller flushes them ({@link flushGithubCalls}) — the transports have no DB handle.
//   3. AGENT CALLS — the supervisor broker POSTs batches of {@link AgentGithubCall} records
//      (`ingestGithubAgentCalls`, wire contract `githubUsage.agentCalls` in app/contracts.ts);
//      {@link validateAgentCall} rejects a bad record without breaking the batch.
//   4. ROLLUP — {@link rollupGithubUsage} folds complete hours into `github_pool_hourly` and
//      `github_usage_hourly` (idempotent upserts, catch-up after downtime), then prunes raw rows older
//      than 48h and hourly rows older than a year — the same behaviour as app/capacity.ts.
//   5. SUMMARY — {@link githubUsageSummary} is the ONE read the Velocity "GitHub quota" panel and the
//      `getGithubUsage` operation share.
//
// Cost of an nwf call, in order of preference: the `rateLimit { cost }` nwf selects in its own GraphQL
// queries ({@link withRateLimitCost}); else the `x-ratelimit-used` delta when the transport sees
// headers (token transport); else null — counted, not costed (`gh pr view` & co. hide headers).
//
// Advisory only (ADR 0056): nothing here gates a flow or touches the engine.
import { AsyncLocalStorage } from "node:async_hooks";
import type { SqliteDb } from "@nanobpm/agentic/presence";
import type {
  GithubUsageAlert,
  GithubUsageKeyTotal,
  GithubUsagePoint,
  GithubUsageSummary,
} from "../nano-generated/api-io.d.ts";

/** Raw samples and call rows are kept this long. */
export const USAGE_RAW_RETENTION_MS = 48 * 3_600_000;
/** Hourly rollup rows are kept this long. */
export const USAGE_HOURLY_RETENTION_MS = 365 * 86_400_000;
const HOUR_MS = 3_600_000;
/** GitHub's rate-limit reset window: each window opens one hour before its `reset_at`. */
const RATE_WINDOW_MS = HOUR_MS;
/** The in-memory buffer bound between poller flushes (oldest records are dropped beyond it). */
const BUFFER_MAX = 20_000;

// ── Site labels ─────────────────────────────────────────────────────────────────────────────────

const SITE_RE = /^[a-z0-9][a-z0-9._:/-]*$/;

/** Validate a call-site label. Every transport call MUST carry one — there is deliberately no default,
 * so a new reader cannot go unattributed. Throws on a missing/blank/malformed label. */
export function requireSite(site: unknown): string {
  if (typeof site !== "string" || !SITE_RE.test(site)) {
    throw new Error(`GitHub transport called without a valid site label (got ${JSON.stringify(site)}) — issue #1345`);
  }
  return site;
}

const stageStore = new AsyncLocalStorage<string>();

/** Run `fn` with a calling-stage prefix (e.g. a poller pass or a worker), so every GitHub call inside
 * it is attributed as `<stage>:<site>` — the stage that caused the read, not just the helper. */
export function withGithubStage<T>(stage: string, fn: () => T): T {
  const outer = stageStore.getStore();
  return stageStore.run(outer ? `${outer}>${requireSite(stage)}` : requireSite(stage), fn);
}

/** The attribution key for a call made at `site` in the current stage context. */
export function attributedSite(site: string): string {
  const stage = stageStore.getStore();
  return stage ? `${stage}:${site}` : site;
}

// ── Command / pool classification ───────────────────────────────────────────────────────────────

/** Normalise a `gh` argument vector to a command CLASS — never raw args (they carry repos, bodies and
 * tokens). `api graphql` vs `api rest`; otherwise `<group> <verb>` (e.g. `pr view`, `issue comment`). */
export function ghCommandClass(args: readonly string[]): string {
  const first = args[0] ?? "";
  if (first === "" || first.startsWith("-")) return first === "--version" ? "version" : "other";
  if (first === "api") return args.slice(1).some((a) => a === "graphql") ? "api graphql" : "api rest";
  const verb = args[1];
  return verb && !verb.startsWith("-") ? `${first} ${verb}` : first;
}

/** `gh` command groups whose porcelain is REST-backed (core pool) for every verb except the
 * `GRAPHQL_COMMANDS` exceptions below: Actions (`run`,
 * `workflow`, `cache`), releases, gists, repo secrets/variables, rulesets, keys, attestations. */
const REST_GROUPS: ReadonlySet<string> = new Set([
  "run", "workflow", "cache", "release", "gist", "secret", "variable", "ruleset",
  "ssh-key", "gpg-key", "attestation", "codespace",
]);

/** Individual `<group> <verb>` classes that hit REST although their group is mostly GraphQL. */
const REST_COMMANDS: ReadonlySet<string> = new Set(["pr diff"]);

/** Individual `<group> <verb>` classes that run on GraphQL although their group is otherwise REST-backed:
 * `release list` (`RepositoryReleaseList`), `gist list` (`GistList`) and `ruleset list` (its ruleset
 * listing query) query GraphQL in gh. Every `list` verb of a REST_GROUPS group was audited against gh. */
const GRAPHQL_COMMANDS: ReadonlySet<string> = new Set(["release list", "gist list", "ruleset list"]);

/** The quota pool a `gh` command class spends — the ONE per-command-class pool table (issue #1429).
 * `api rest` and the REST-backed porcelain above → core; everything else gh does (pr/issue/repo verbs,
 * `api graphql`) runs on GraphQL, the default. `version`/`other` touch no pool. */
export function ghCommandPool(command: string): string {
  if (command === "version" || command === "other") return "none";
  if (command === "api rest" || REST_COMMANDS.has(command)) return "core";
  if (GRAPHQL_COMMANDS.has(command)) return "graphql";
  const group = command.split(" ")[0] ?? "";
  return REST_GROUPS.has(group) ? "core" : "graphql";
}

/** The pool a token-transport request spends: the `x-ratelimit-resource` header when present, else by URL. */
export function urlPool(url: string, resourceHeader: string | null): string {
  const h = (resourceHeader ?? "").trim();
  if (h) return h;
  return /\/graphql(\?|$)/.test(url) ? "graphql" : "core";
}

/** Add `rateLimit { cost }` to a GraphQL QUERY so its point cost comes back with the data. Mutations are
 * returned unchanged (rateLimit is a Query field). Idempotent. */
export function withRateLimitCost(query: string): string {
  const q = query.trimStart();
  if (!q.startsWith("query") && !q.startsWith("{")) return query;
  if (/\brateLimit\s*\{/.test(query)) return query;
  // The selection set opens at the first `{` after the (optional) variable list.
  let i = 0;
  if (q.startsWith("query")) {
    const paren = q.indexOf("(");
    const brace = q.indexOf("{");
    if (paren !== -1 && paren < brace) {
      let depth = 0;
      for (i = paren; i < q.length; i++) {
        if (q[i] === "(") depth++;
        else if (q[i] === ")" && --depth === 0) break;
      }
    }
  }
  const open = q.indexOf("{", i);
  if (open === -1) return query;
  return `${q.slice(0, open + 1)}rateLimit{cost} ${q.slice(open + 1)}`;
}

/** The summed `data.rateLimit.cost` of a GraphQL response body (one object, or a `--slurp` page array);
 * null when no page carries one. */
export function graphqlCostOf(payload: unknown): number | null {
  const pages = Array.isArray(payload) ? payload : [payload];
  let total: number | null = null;
  for (const p of pages) {
    const data = p !== null && typeof p === "object" ? Reflect.get(p, "data") : undefined;
    const rl = data !== null && typeof data === "object" ? Reflect.get(data, "rateLimit") : undefined;
    const cost = rl !== null && typeof rl === "object" ? Reflect.get(rl, "cost") : undefined;
    if (typeof cost === "number" && Number.isFinite(cost)) total = (total ?? 0) + cost;
  }
  return total;
}

/** Parse a gh stdout and return its GraphQL cost, or null (non-JSON / no rateLimit selected). */
export function graphqlCostOfText(text: string): number | null {
  if (!text.includes("rateLimit")) return null;
  try {
    return graphqlCostOf(JSON.parse(text));
  } catch {
    return null;
  }
}

// `x-ratelimit-used` deltas per pool within one reset window (token transport).
const lastUsed = new Map<string, { used: number; reset: string }>();

/** The `x-ratelimit-used` delta since the previous response from the same pool and window; null on the
 * first observation, across a reset, or without headers. Concurrent responses can arrive out of order,
 * so a non-positive delta is reported as 0 (the window total stays exact in the pool samples). */
export function usedDelta(pool: string, used: string | null, reset: string | null): number | null {
  if (used === null || reset === null) return null;
  const u = Number(used);
  if (!Number.isFinite(u)) return null;
  const prev = lastUsed.get(pool);
  if (!prev || u >= prev.used || prev.reset !== reset) lastUsed.set(pool, { used: u, reset });
  if (!prev || prev.reset !== reset) return null;
  return Math.max(0, u - prev.used);
}

// ── nwf call buffer ─────────────────────────────────────────────────────────────────────────────

/** One nwf GitHub call. */
export interface NwfGithubCall {
  readonly ts: string;
  readonly site: string;
  readonly pool: string;
  readonly transport: "gh" | "token";
  /** HTTP status (token) or exit code (gh, 0 = ok). */
  readonly status: number | null;
  readonly rateLimited: boolean;
  readonly cost: number | null;
  readonly durationMs?: number;
}

const buffer: NwfGithubCall[] = [];
let dropped = 0;

/** Record one nwf call (called by the transports). The site is validated here too. */
export function recordGithubCall(call: NwfGithubCall): void {
  requireSite(call.site.split(/[:>]/).pop());
  if (call.pool === "none") return;
  if (buffer.length >= BUFFER_MAX) {
    buffer.shift();
    dropped++;
  }
  buffer.push(call);
}

/** Drain the buffered calls (tests and the flusher). */
export function drainGithubCalls(): NwfGithubCall[] {
  return buffer.splice(0, buffer.length);
}

/** Test hook. */
export function resetGithubUsageForTests(): void {
  buffer.length = 0;
  dropped = 0;
  lastUsed.clear();
}

/** Whether a failure text / status indicates a rate limit. */
export function isRateLimited(status: number | null, text = ""): boolean {
  // "rate limit" (primary/secondary prose), GraphQL's `RATE_LIMITED` type, and abuse detection.
  return status === 429 || /rate[ _]limit|abuse detection/i.test(text);
}

/** Run `fn` in a transaction this unit OWNS on the shared connection. While another unit (an async
 * worker) holds one, writing would JOIN it and vanish on its rollback — so defer instead (`ran: false`,
 * nothing written). Every github-usage write goes through here. */
export function inOwnTransaction<T>(db: SqliteDb, fn: () => T): { ran: true; value: T } | { ran: false } {
  if (!tryBegin(db)) return { ran: false };
  try {
    const value = fn();
    db.run("COMMIT");
    return { ran: true, value };
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}

/** Persist the buffered nwf calls in an owned transaction; the buffer is trimmed only AFTER the
 * commit, so a deferral or a failed write keeps the calls for the next flush. Returns rows written
 * (0 when deferred). */
export function flushGithubCalls(db: SqliteDb): number {
  const calls = buffer.slice();
  const r = inOwnTransaction(db, () => {
    for (const c of calls) {
      db.run(
        "INSERT INTO github_calls (ts, source, key, pool, transport, status, rate_limited, cost, duration_ms) VALUES (?, 'nwf', ?, ?, ?, ?, ?, ?, ?)",
        [c.ts, c.site, c.pool, c.transport, c.status, c.rateLimited ? 1 : 0, c.cost, c.durationMs ?? null],
      );
    }
  });
  if (!r.ran) return 0;
  buffer.splice(0, calls.length);
  if (dropped > 0) {
    console.warn(`[github-usage] ${dropped} nwf call record(s) dropped (buffer full between flushes)`);
    dropped = 0;
  }
  return calls.length;
}

// ── Agent calls (ingest) ────────────────────────────────────────────────────────────────────────

/** One agent GitHub call as the supervisor broker reports it (wire contract `githubUsage.agentCalls`). */
export interface AgentGithubCall {
  ts: string;
  host: string;
  worker: string;
  jobType: string;
  jobKey?: string;
  repo?: string;
  command: string;
  pool: string;
  exitCode: number;
  rateLimited: boolean;
  durationMs: number;
  cost?: number;
}

/** The command classes an agent record may carry (normalised; never raw args). */
const COMMAND_RE = /^[a-z][a-z-]*( [a-z][a-z-]*)?$/;
const POOL_RE = /^[a-z][a-z_]*$/;

function str(o: object, k: string): string | undefined {
  const v = Reflect.get(o, k);
  return typeof v === "string" ? v : undefined;
}

/** Validate one ingested record: the parsed record, or the reason it is rejected. */
export function validateAgentCall(raw: unknown): { ok: true; call: AgentGithubCall } | { ok: false; error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "record must be an object" };
  const ts = str(raw, "ts");
  if (!ts || !Number.isFinite(Date.parse(ts))) return { ok: false, error: "ts must be an ISO timestamp" };
  for (const k of ["host", "worker", "jobType"]) {
    const v = str(raw, k);
    if (!v || v.trim() === "" || v.length > 200) return { ok: false, error: `${k} must be a non-empty string` };
  }
  const command = str(raw, "command");
  if (!command || !COMMAND_RE.test(command)) return { ok: false, error: "command must be a normalised class like `pr view` or `api graphql`" };
  const pool = str(raw, "pool");
  if (!pool || !POOL_RE.test(pool)) return { ok: false, error: "pool must be a pool name like core or graphql" };
  const exitCode = Reflect.get(raw, "exitCode");
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return { ok: false, error: "exitCode must be an integer" };
  const rateLimited = Reflect.get(raw, "rateLimited");
  if (typeof rateLimited !== "boolean") return { ok: false, error: "rateLimited must be a boolean" };
  const durationMs = Reflect.get(raw, "durationMs");
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return { ok: false, error: "durationMs must be a non-negative number" };
  const call: AgentGithubCall = {
    ts: new Date(Date.parse(ts)).toISOString(),
    host: str(raw, "host") ?? "",
    worker: str(raw, "worker") ?? "",
    jobType: str(raw, "jobType") ?? "",
    command,
    pool,
    exitCode,
    rateLimited,
    durationMs: Math.round(durationMs),
  };
  for (const k of ["jobKey", "repo"] as const) {
    const v = Reflect.get(raw, k);
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return { ok: false, error: `${k} must be a string when present` };
    call[k] = v;
  }
  const cost = Reflect.get(raw, "cost");
  if (cost !== undefined && cost !== null) {
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return { ok: false, error: "cost must be a non-negative number when present" };
    call.cost = cost;
  }
  return { ok: true, call };
}

/** Ingest a batch in an owned transaction: valid records are stored, invalid ones are reported by index
 * and skipped. `deferred: true` (nothing stored) while another unit holds a transaction on the shared
 * connection — the caller must NOT report the batch accepted (it answers 503 so the broker retries). */
export function ingestAgentCalls(
  db: SqliteDb,
  records: readonly unknown[],
): { accepted: number; rejected: { index: number; error: string }[]; deferred: boolean } {
  const r = inOwnTransaction(db, () => ingestAgentCallsUnsafe(db, records));
  return r.ran ? { ...r.value, deferred: false } : { accepted: 0, rejected: [], deferred: true };
}

function ingestAgentCallsUnsafe(db: SqliteDb, records: readonly unknown[]): { accepted: number; rejected: { index: number; error: string }[] } {
  const rejected: { index: number; error: string }[] = [];
  let accepted = 0;
  records.forEach((raw, index) => {
    const v = validateAgentCall(raw);
    if (!v.ok) {
      rejected.push({ index, error: v.error });
      return;
    }
    const c = v.call;
    db.run(
      `INSERT INTO github_calls (ts, source, key, pool, transport, status, rate_limited, cost, host, worker, job_type, job_key, repo, duration_ms)
       VALUES (?, 'agent', ?, ?, 'broker', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.ts, c.command, c.pool, c.exitCode, c.rateLimited ? 1 : 0, c.cost ?? null, c.host, c.worker, c.jobType, c.jobKey ?? null, c.repo ?? null, c.durationMs],
    );
    accepted++;
  });
  return { accepted, rejected };
}

// ── Pool samples ────────────────────────────────────────────────────────────────────────────────

/** The pools sampled from `GET /rate_limit` (what nwf and agents spend). */
export const SAMPLED_POOLS = ["core", "graphql"] as const;

interface RateSampleRow {
  pool: string;
  sampled_at: string;
  rate_limit: number;
  used: number;
  remaining: number;
  reset_at: string;
}

/** Store a `GET /rate_limit` body change-only per sampled pool, in an owned transaction (deferred — 0
 * rows — while another unit holds one; the next pass re-samples). Returns rows written. */
export function recordRateLimitSamples(db: SqliteDb, body: unknown, nowIso: string): number {
  const r = inOwnTransaction(db, () => recordRateLimitSamplesUnsafe(db, body, nowIso));
  return r.ran ? r.value : 0;
}

function recordRateLimitSamplesUnsafe(db: SqliteDb, body: unknown, nowIso: string): number {
  const resources = body !== null && typeof body === "object" ? Reflect.get(body, "resources") : undefined;
  if (resources === null || typeof resources !== "object") return 0;
  let written = 0;
  for (const pool of SAMPLED_POOLS) {
    const p = Reflect.get(resources, pool);
    if (p === null || typeof p !== "object") continue;
    const limit = Reflect.get(p, "limit");
    const used = Reflect.get(p, "used");
    const remaining = Reflect.get(p, "remaining");
    const reset = Reflect.get(p, "reset");
    if (typeof limit !== "number" || typeof remaining !== "number" || typeof reset !== "number") continue;
    const u = typeof used === "number" ? used : limit - remaining;
    const resetAt = new Date(reset * 1000).toISOString();
    const prev = db.all<RateSampleRow>("SELECT * FROM github_rate_samples WHERE pool = ? ORDER BY id DESC LIMIT 1", [pool])[0];
    if (prev && prev.rate_limit === limit && prev.used === u && prev.remaining === remaining && prev.reset_at === resetAt) continue;
    db.run("INSERT INTO github_rate_samples (pool, sampled_at, rate_limit, used, remaining, reset_at) VALUES (?, ?, ?, ?, ?, ?)", [
      pool,
      nowIso,
      limit,
      u,
      remaining,
      resetAt,
    ]);
    written++;
  }
  return written;
}

/** One pool's burn over a window, from the change-only samples. */
export interface PoolWindow {
  pool: string;
  used: number;
  limit: number | null;
  minRemaining: number | null;
  exhausted: boolean;
  coveredMinutes: number;
  /** Pool spend no costed call accounts for, attributed PER SNAPSHOT (issue #1410): each increase
   * between two consecutive samples is matched only against the calls stamped in that same interval
   * (prev, this], clamped at 0 per interval. `null` = not computed (a legacy hourly row). */
  unattributed: number | null;
}

/** A costed call, as the per-snapshot attribution reads it. */
export interface CostedCall {
  ts: string;
  cost: number;
}

/** Pure: a pool's spend over [from, to) from its samples (sorted; the first may precede `from`). Within
 * one reset window `used` only grows, so spend is the sum of its increases; across a reset the new
 * window's `used` is all fresh spend. */
export function poolWindow(pool: string, samples: readonly RateSampleRow[], fromMs: number, toMs: number, calls: readonly CostedCall[] = []): PoolWindow {
  const out: PoolWindow = { pool, used: 0, limit: null, minRemaining: null, exhausted: false, coveredMinutes: 0, unattributed: 0 };
  const callMs = calls.map((c) => ({ t: Date.parse(c.ts), cost: c.cost }));
  let unattributed = 0;
  let prev: RateSampleRow | null = null;
  for (const s of samples) {
    const t = Date.parse(s.sampled_at);
    if (t >= toMs) break;
    if (t >= fromMs) {
      if (prev) {
        const delta = prev.reset_at === s.reset_at ? Math.max(0, s.used - prev.used) : s.used;
        out.used += delta;
        // Per snapshot (#1410): only the calls stamped in THIS interval explain THIS increase.
        // Across a reset, `delta` is only the NEW window's spend, so only calls made after the old
        // window closed (prev.reset_at — the earliest the new window, or any missed one, could start)
        // can explain it; calls before that were spent against the old window.
        const sameWindow = prev.reset_at === s.reset_at;
        const prevReset = Date.parse(prev.reset_at);
        // The previous-sample bound is exclusive (its calls are already in `prev.used`); the reset
        // bound is inclusive (a call stamped exactly at the reset belongs to the new window).
        const prevMs = Date.parse(prev.sampled_at);
        // After several missed resets the intermediate windows expired too: only the window ending at
        // `s.reset_at` (it opened one rate-limit window — an hour — before it) holds `delta`.
        const latestStart = Date.parse(s.reset_at) - RATE_WINDOW_MS;
        const newStart = Math.max(Number.isFinite(prevReset) ? prevReset : -Infinity, Number.isFinite(latestStart) ? latestStart : -Infinity);
        const resetBound = !sameWindow && newStart > prevMs ? newStart : null;
        const inInterval = (ct: number) => (resetBound === null ? ct > prevMs : ct >= resetBound) && ct <= t;
        const attributed = callMs.reduce((a, c) => (inInterval(c.t) ? a + c.cost : a), 0);
        unattributed += Math.max(0, delta - attributed);
      }
      out.limit = Math.max(out.limit ?? 0, s.rate_limit);
      out.minRemaining = out.minRemaining === null ? s.remaining : Math.min(out.minRemaining, s.remaining);
    }
    prev = s;
  }
  // The state in effect at `from` also describes the window until the first in-window change — but
  // only while its reset window is still open: past `reset_at` it describes nothing (issue #1345).
  const inEffect = [...samples].reverse().find((s) => Date.parse(s.sampled_at) <= fromMs) ?? null;
  if (inEffect && !(Date.parse(inEffect.reset_at) <= fromMs)) {
    out.limit = Math.max(out.limit ?? 0, inEffect.rate_limit);
    out.minRemaining = out.minRemaining === null ? inEffect.remaining : Math.min(out.minRemaining, inEffect.remaining);
  }
  out.coveredMinutes = sampleCoverageMs(samples, fromMs, toMs) / 60_000;
  out.exhausted = out.minRemaining === 0;
  out.unattributed = round2(unattributed);
  return out;
}

/** Pure: the observed time in [from, to). Samples are change-only, so each one vouches for the pool
 * until the next sample — but never past its own `reset_at`: a sampler that is running records a new
 * row at every reset (the reset time changes), so a gap past a reset is downtime or failed sampling,
 * i.e. unknown, not a carried-forward observation. */
export function sampleCoverageMs(samples: readonly RateSampleRow[], fromMs: number, toMs: number): number {
  let covered = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = Date.parse(samples[i].sampled_at);
    const next = i + 1 < samples.length ? Date.parse(samples[i + 1].sampled_at) : toMs;
    const reset = Date.parse(samples[i].reset_at);
    const a = Math.max(t, fromMs);
    const b = Math.min(next, Number.isFinite(reset) ? reset : next, toMs);
    if (b > a) covered += b - a;
  }
  return covered;
}

function poolSamplesFor(db: SqliteDb, pool: string, fromIso: string, toIso: string): RateSampleRow[] {
  return [
    ...db.all<RateSampleRow>("SELECT * FROM github_rate_samples WHERE pool = ? AND sampled_at < ? ORDER BY sampled_at DESC, id DESC LIMIT 1", [pool, fromIso]),
    ...db.all<RateSampleRow>("SELECT * FROM github_rate_samples WHERE pool = ? AND sampled_at >= ? AND sampled_at < ? ORDER BY sampled_at, id", [pool, fromIso, toIso]),
  ];
}

/** The pool's costed calls that per-snapshot attribution needs for `samples`: those stamped in
 * (first sample, last sample in [.., toMs)] — every interval the window's snapshot pairs span. */
function costedCallsFor(db: SqliteDb, pool: string, samples: readonly RateSampleRow[], toMs: number): CostedCall[] {
  const inWindow = samples.filter((s) => Date.parse(s.sampled_at) < toMs);
  if (inWindow.length < 2) return [];
  return db.all<CostedCall>("SELECT ts, cost FROM github_calls WHERE pool = ? AND cost IS NOT NULL AND ts > ? AND ts <= ?", [
    pool,
    inWindow[0].sampled_at,
    inWindow[inWindow.length - 1].sampled_at,
  ]);
}

/** A pool's window over [from, to) with its per-snapshot attribution read from the raw calls. */
function poolWindowFromDb(db: SqliteDb, pool: string, fromMs: number, toMs: number): PoolWindow {
  const samples = poolSamplesFor(db, pool, new Date(fromMs).toISOString(), new Date(toMs).toISOString());
  return poolWindow(pool, samples, fromMs, toMs, costedCallsFor(db, pool, samples, toMs));
}

// ── Window aggregation (shared by rollup and the raw summary) ───────────────────────────────────

export interface UsageGroup {
  pool: string;
  source: string;
  key: string;
  host: string;
  jobType: string;
  calls: number;
  costedCalls: number;
  cost: number;
  rateLimitedCalls: number;
}

/** Attributed calls over [from, to) grouped by (pool, source, key, host, jobType). */
export function usageGroups(db: SqliteDb, fromIso: string, toIso: string): UsageGroup[] {
  return db.all<UsageGroup>(
    `SELECT pool, source, key, host, job_type AS jobType, COUNT(*) AS calls, COUNT(cost) AS costedCalls,
            COALESCE(SUM(cost), 0) AS cost, SUM(rate_limited) AS rateLimitedCalls
       FROM github_calls WHERE ts >= ? AND ts < ? GROUP BY pool, source, key, host, job_type`,
    [fromIso, toIso],
  );
}

function hourFloor(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function knownPools(db: SqliteDb): string[] {
  const s = new Set<string>(SAMPLED_POOLS);
  for (const r of db.all<{ pool: string }>("SELECT DISTINCT pool FROM github_rate_samples")) s.add(r.pool);
  return [...s].sort();
}

/** BEGIN unless another unit already holds a transaction on this connection (then `false`). */
function tryBegin(db: SqliteDb): boolean {
  try {
    db.run("BEGIN");
    return true;
  } catch (err) {
    if (err instanceof Error && /within a transaction/i.test(err.message)) return false;
    throw err;
  }
}

/** Complete hours re-folded on every rollup pass so records arriving after their hour closed count. */
export const USAGE_RECOMPUTE_HOURS = 3;

/** Fold every complete hour not yet rolled up, then apply retention. Idempotent (upserts by surrogate
 * id; the watermark only advances with a whole hour), and an hour missed while the app was down is
 * caught up from raw data, which is pruned only AFTER the catch-up. Defers (writes nothing) while
 * another unit holds a transaction on the shared connection — see app/capacity.ts. */
export function rollupGithubUsage(db: SqliteDb, nowMs: number): { hours: number; rows: number; pruned: number; deferred: boolean } {
  const currentHour = hourFloor(nowMs);
  const mark = db.all<{ last_hour: string }>("SELECT last_hour FROM github_usage_rollup WHERE id = 1")[0]?.last_hour ?? null;
  const earliest = [
    db.all<{ ts: string | null }>("SELECT MIN(sampled_at) AS ts FROM github_rate_samples")[0]?.ts ?? null,
    db.all<{ ts: string | null }>("SELECT MIN(ts) AS ts FROM github_calls")[0]?.ts ?? null,
  ]
    .filter((t): t is string => t !== null)
    .map((t) => Date.parse(t));
  const firstData = earliest.length ? hourFloor(Math.min(...earliest)) : null;
  let start: number | null = mark ? Date.parse(mark) + HOUR_MS : firstData;
  // Late records (a broker batch for 10:59 ingested after the 11:00 rollup, or an nwf call stamped at
  // its start that flushes after the hour closes) land in an already-watermarked hour: re-fold a
  // bounded recent window every pass so they are counted (the upserts make this idempotent).
  if (start !== null && firstData !== null) start = Math.max(firstData, Math.min(start, currentHour - USAGE_RECOMPUTE_HOURS * HOUR_MS));
  if (start !== null) start = Math.max(start, hourFloor(nowMs - USAGE_HOURLY_RETENTION_MS));
  const markMs = mark ? Date.parse(mark) : null;
  const stamp = new Date(nowMs).toISOString();
  const pools = knownPools(db);
  let hours = 0;
  let rows = 0;
  for (let h = start ?? currentHour; h < currentHour; h += HOUR_MS) {
    const hourIso = new Date(h).toISOString();
    const endIso = new Date(h + HOUR_MS).toISOString();
    if (!tryBegin(db)) return { hours, rows, pruned: 0, deferred: true };
    try {
      for (const pool of pools) {
        const samples = poolSamplesFor(db, pool, hourIso, endIso);
        if (samples.length === 0) continue;
        const w = poolWindow(pool, samples, h, h + HOUR_MS, costedCallsFor(db, pool, samples, h + HOUR_MS));
        db.run(
          `INSERT INTO github_pool_hourly (id, pool, hour, used, rate_limit, min_remaining, exhausted, covered_minutes, unattributed, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET used = excluded.used, rate_limit = excluded.rate_limit, min_remaining = excluded.min_remaining,
             exhausted = excluded.exhausted, covered_minutes = excluded.covered_minutes, unattributed = excluded.unattributed,
             updated_at = excluded.updated_at`,
          [`${pool}|${hourIso}`, pool, hourIso, w.used, w.limit, w.minRemaining, w.exhausted ? 1 : 0, w.coveredMinutes, w.unattributed, stamp],
        );
        rows++;
      }
      for (const g of usageGroups(db, hourIso, endIso)) {
        db.run(
          `INSERT INTO github_usage_hourly (id, pool, source, key, host, job_type, hour, calls, costed_calls, cost, rate_limited_calls, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET calls = excluded.calls, costed_calls = excluded.costed_calls, cost = excluded.cost,
             rate_limited_calls = excluded.rate_limited_calls, updated_at = excluded.updated_at`,
          [
            [g.pool, g.source, g.key, g.host, g.jobType, hourIso].join("|"),
            g.pool,
            g.source,
            g.key,
            g.host,
            g.jobType,
            hourIso,
            g.calls,
            g.costedCalls,
            g.cost,
            g.rateLimitedCalls,
            stamp,
          ],
        );
        rows++;
      }
      db.run(
        "INSERT INTO github_usage_rollup (id, last_hour) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_hour = excluded.last_hour",
        [markMs !== null && markMs > h ? mark : hourIso],
      );
      db.run("COMMIT");
      hours++;
    } catch (err) {
      db.run("ROLLBACK");
      throw err;
    }
  }
  if (!tryBegin(db)) return { hours, rows, pruned: 0, deferred: true };
  try {
    const pruned = pruneGithubUsage(db, nowMs);
    db.run("COMMIT");
    return { hours, rows, pruned, deferred: false };
  } catch (err) {
    db.run("ROLLBACK");
    throw err;
  }
}

/** Retention: raw calls older than 48h go; raw samples older than 48h go except each pool's last
 * pre-cutoff row (the state carried into the retained window); hourly rows older than a year go. */
export function pruneGithubUsage(db: SqliteDb, nowMs: number): number {
  const rawCut = new Date(nowMs - USAGE_RAW_RETENTION_MS).toISOString();
  const hourlyCut = new Date(nowMs - USAGE_HOURLY_RETENTION_MS).toISOString();
  let n = 0;
  n += db.run("DELETE FROM github_calls WHERE ts < ?", [rawCut]).changes;
  n += db.run(
    "DELETE FROM github_rate_samples WHERE sampled_at < ? AND id NOT IN (SELECT MAX(id) FROM github_rate_samples WHERE sampled_at < ? GROUP BY pool)",
    [rawCut, rawCut],
  ).changes;
  n += db.run("DELETE FROM github_pool_hourly WHERE hour < ?", [hourlyCut]).changes;
  n += db.run("DELETE FROM github_usage_hourly WHERE hour < ?", [hourlyCut]).changes;
  return n;
}

// ── Summary (the one read the Velocity panel and getGithubUsage share) ─────────────────────────

export type GithubUsageRange = GithubUsageSummary["since"];
const RANGE_MS: Record<GithubUsageRange, number> = {
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
  "30d": 30 * 24 * HOUR_MS,
  "90d": 90 * 24 * HOUR_MS,
};

export function parseGithubUsageRange(raw: string | null | undefined): GithubUsageRange | null {
  const v = (raw ?? "24h").trim();
  return v === "24h" || v === "7d" || v === "30d" || v === "90d" ? v : null;
}

interface HourData {
  t: string;
  coveredMinutes: number;
  pools: PoolWindow[];
  groups: UsageGroup[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const TOP_N = 10;

function totals(groups: readonly UsageGroup[], keyOf: (g: UsageGroup) => string): GithubUsageKeyTotal[] {
  const m = new Map<string, GithubUsageKeyTotal>();
  for (const g of groups) {
    const k = keyOf(g) || "unknown";
    const cur = m.get(k) ?? { key: k, calls: 0, uncostedCalls: 0, cost: 0, rateLimitedCalls: 0 };
    cur.calls += g.calls;
    cur.uncostedCalls += g.calls - g.costedCalls;
    cur.cost = round2(cur.cost + g.cost);
    cur.rateLimitedCalls += g.rateLimitedCalls;
    m.set(k, cur);
  }
  return [...m.values()].sort((a, b) => b.cost - a.cost || b.calls - a.calls || a.key.localeCompare(b.key));
}

/** The GitHub quota summary for a range and pool: 24h is computed from raw rows (hour buckets up to
 * now, the current one partial); longer ranges read the hourly rollups. Every figure states the time
 * it covers (`from`/`to`, per-point `coveredMinutes`, and the overall `coverage`). */
export function githubUsageSummary(db: SqliteDb, opts: { since: GithubUsageRange; nowMs: number; pool?: string | null }): GithubUsageSummary {
  const toMs = opts.nowMs;
  const source = opts.since === "24h" ? "raw" : "hourly";
  const fromMs = source === "raw" ? toMs - RANGE_MS[opts.since] : hourFloor(toMs - RANGE_MS[opts.since]);
  const pools = knownPools(db);
  const pool = opts.pool && opts.pool.length > 0 ? opts.pool : "graphql";
  const hoursData: HourData[] = [];
  if (source === "raw") {
    for (let h = hourFloor(fromMs); h < toMs; h += HOUR_MS) {
      const a = Math.max(h, fromMs);
      const b = Math.min(h + HOUR_MS, toMs);
      const aIso = new Date(a).toISOString();
      const bIso = new Date(b).toISOString();
      const pw = pools.map((p) => poolWindowFromDb(db, p, a, b));
      const groups = usageGroups(db, aIso, bIso);
      const covered = Math.max(0, ...pw.map((w) => w.coveredMinutes));
      // Skip only LEADING empty hours (before any data): an interior/trailing unsampled hour stays as a
      // null-`used` point so the chart keeps its time scale and shows the downtime gap.
      if (covered === 0 && groups.length === 0 && hoursData.length === 0) continue;
      hoursData.push({ t: new Date(h).toISOString(), coveredMinutes: covered, pools: pw, groups });
    }
  } else {
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();
    const byHour = new Map<string, HourData>();
    const at = (t: string) => {
      let d = byHour.get(t);
      if (!d) {
        d = { t, coveredMinutes: 0, pools: [], groups: [] };
        byHour.set(t, d);
      }
      return d;
    };
    for (const r of db.all<{
      pool: string;
      hour: string;
      used: number;
      rate_limit: number | null;
      min_remaining: number | null;
      exhausted: number;
      covered_minutes: number;
      unattributed: number | null;
    }>(
      "SELECT * FROM github_pool_hourly WHERE hour >= ? AND hour < ? ORDER BY hour",
      [fromIso, toIso],
    )) {
      const d = at(r.hour);
      d.pools.push({ pool: r.pool, used: r.used, limit: r.rate_limit, minRemaining: r.min_remaining, exhausted: r.exhausted === 1, coveredMinutes: r.covered_minutes, unattributed: r.unattributed });
      d.coveredMinutes = Math.max(d.coveredMinutes, r.covered_minutes);
    }
    for (const r of db.all<UsageGroup & { hour: string }>(
      `SELECT pool, source, key, host, job_type AS jobType, hour, calls, costed_calls AS costedCalls, cost, rate_limited_calls AS rateLimitedCalls
         FROM github_usage_hourly WHERE hour >= ? AND hour < ?`,
      [fromIso, toIso],
    )) {
      at(r.hour).groups.push(r);
    }
    // A continuous hourly axis (#1377): an hour with no rollup row between the first and last rolled
    // hours is a sampling gap — emit it as an empty (null-`used`) point instead of dropping it, so the
    // chart keeps its time scale and shows the gap rather than compressing it away.
    const known = [...byHour.keys()].sort();
    if (known.length > 0) {
      for (let h = Date.parse(known[0]); h <= Date.parse(known[known.length - 1]); h += HOUR_MS) hoursData.push(at(new Date(h).toISOString()));
    }
  }

  const series: GithubUsagePoint[] = [];
  const alerts: GithubUsageAlert[] = [];
  const inPool: UsageGroup[] = [];
  let sampledMinutes = 0;
  for (const d of hoursData) {
    const pw = d.pools.find((w) => w.pool === pool);
    const g = d.groups.filter((x) => x.pool === pool);
    inPool.push(...g);
    const nwf = round2(g.filter((x) => x.source === "nwf").reduce((s, x) => s + x.cost, 0));
    const agent = round2(g.filter((x) => x.source === "agent").reduce((s, x) => s + x.cost, 0));
    const used = pw && pw.coveredMinutes > 0 ? pw.used : null;
    const rateLimitedCalls = d.groups.reduce((s, x) => s + x.rateLimitedCalls, 0);
    const point: GithubUsagePoint = {
      t: d.t,
      coveredMinutes: round2(pw?.coveredMinutes ?? 0),
      used,
      limit: pw?.limit ?? null,
      nwf,
      agent,
      // Per snapshot (#1410); a legacy rollup row without it falls back to the hour's clamp.
      unattributed: used === null ? null : (pw?.unattributed ?? round2(Math.max(0, used - nwf - agent))),
      calls: g.reduce((s, x) => s + x.calls, 0),
      uncostedCalls: g.reduce((s, x) => s + x.calls - x.costedCalls, 0),
    };
    series.push(point);
    sampledMinutes += pw?.coveredMinutes ?? 0;
    for (const w of d.pools) {
      const rl = d.groups.filter((x) => x.pool === w.pool).reduce((s, x) => s + x.rateLimitedCalls, 0);
      if (w.exhausted || rl > 0) alerts.push({ t: d.t, pool: w.pool, exhausted: w.exhausted, rateLimitedCalls: rl });
    }
    if (rateLimitedCalls > 0) {
      const sampled = new Set(d.pools.map((w) => w.pool));
      for (const p of new Set(d.groups.filter((x) => x.rateLimitedCalls > 0 && !sampled.has(x.pool)).map((x) => x.pool))) {
        alerts.push({ t: d.t, pool: p, exhausted: false, rateLimitedCalls: d.groups.filter((x) => x.pool === p).reduce((s, x) => s + x.rateLimitedCalls, 0) });
      }
    }
  }
  const sum = (f: (p: GithubUsagePoint) => number | null) => round2(series.reduce((s, p) => s + (f(p) ?? 0), 0));
  const nwfGroups = inPool.filter((g) => g.source === "nwf");
  const agentGroups = inPool.filter((g) => g.source === "agent");
  const usedTotal = series.some((p) => p.used !== null) ? sum((p) => p.used) : null;
  const top = [
    ...totals(nwfGroups, (g) => g.key).map((t) => ({ ...t, key: `nwf: ${t.key}` })),
    ...totals(agentGroups, (g) => g.key).map((t) => ({ ...t, key: `agent: ${t.key}` })),
  ]
    .sort((a, b) => b.cost - a.cost || b.calls - a.calls)
    .slice(0, TOP_N);
  // Coverage start from the same data the range reads: raw samples (~48h) for 24h, the hourly rollups
  // (kept far longer) otherwise — raw samples alone would claim the coverage began after pruning.
  const firstSample =
    source === "raw"
      ? (db.all<{ ts: string | null }>("SELECT MIN(sampled_at) AS ts FROM github_rate_samples WHERE pool = ?", [pool])[0]?.ts ?? null)
      : (db.all<{ ts: string | null }>("SELECT MIN(hour) AS ts FROM github_pool_hourly WHERE pool = ? AND covered_minutes > 0", [pool])[0]?.ts ?? null);
  return {
    since: opts.since,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    source,
    pool,
    pools,
    totals: {
      used: usedTotal,
      nwf: sum((p) => p.nwf),
      agent: sum((p) => p.agent),
      // The sum of the per-snapshot attribution (#1410): each sample interval's burn is matched only
      // against the calls in that interval, so calls in unsampled time never offset sampled burn.
      unattributed: usedTotal === null ? null : sum((p) => p.unattributed),
      calls: series.reduce((s, p) => s + p.calls, 0),
      uncostedCalls: series.reduce((s, p) => s + p.uncostedCalls, 0),
    },
    coverage: {
      sampledMinutes: round2(sampledMinutes),
      rangeMinutes: round2((toMs - fromMs) / 60_000),
      firstSampleAt: firstSample,
    },
    series,
    breakdown: {
      nwfBySite: totals(nwfGroups, (g) => g.key),
      agentByCommand: totals(agentGroups, (g) => g.key),
      agentByJobType: totals(agentGroups, (g) => g.jobType),
      agentByHost: totals(agentGroups, (g) => g.host),
    },
    topSpenders: top,
    alerts,
  };
}
