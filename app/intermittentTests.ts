// Open `intermittent-test` issues per watched repo (issue #1182, hub nanobpm/nano-bpm#2531).
//
// The operator's hourly sweep (outside this repo) lists the open intermittent-test issues of every
// watched repo — count, age, link — so an intermittently failing test is never forgotten. This module
// is the ONE read path: `NANO_WORKFORCE_WATCHED_REPOS` names the repos, `refreshIntermittentTests`
// (an idempotent poller pass) refreshes a short in-memory cache through the existing gh/token GitHub
// transport, and `listIntermittentTests` (GET /app/api/intermittent-tests) serves it.
//
// Failure is never a silent zero: a repo whose lookup failed reports `error` (and `count: null`) when
// there is no earlier data, or the earlier data with `stale: true` when there is (e.g. a rate limit).

import { readEnv } from "./contracts.ts";
import { runGh, useGh } from "./github.ts";
import { githubFetch } from "./githubTransient.ts";

export const INTERMITTENT_TEST_LABEL = "intermittent-test";
/** How long a successful per-repo read stays fresh before a refresh re-reads it. */
export const INTERMITTENT_CACHE_TTL_MS = 10 * 60 * 1000;
/** How long after a FAILED read before the repo is re-read (a rate-limited API must not be hit on
 * every poll pass). */
export const INTERMITTENT_RETRY_BACKOFF_MS = 2 * 60 * 1000;

export type IntermittentIssue = {
  number: number;
  title: string;
  url: string;
  labels: string[];
  createdAt: string;
  /** Whole days since the issue was opened (at report time). */
  ageDays: number;
  /** The last CI run URL the watcher recorded in the issue (last Actions run link), when present. */
  lastSeenRun: string | null;
};

export type IntermittentRepoReport = {
  repo: string;
  /** Open intermittent-test issues; `null` when the lookup failed and there is no earlier data. */
  count: number | null;
  issues: IntermittentIssue[];
  /** ISO time of the data's successful read; null when never read successfully. */
  fetchedAt: string | null;
  /** True when the data is older than the cache TTL because the latest refresh failed. */
  stale: boolean;
  /** The latest refresh failure, if any. */
  error: string | null;
};

/** Parse `NANO_WORKFORCE_WATCHED_REPOS` (comma-separated `owner/name`; empty = none). Invalid
 * entries are dropped; duplicates are collapsed. */
export function watchedRepos(env: Record<string, string | undefined> = process.env): string[] {
  const raw = readEnv("NANO_WORKFORCE_WATCHED_REPOS", env) ?? "";
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const r = part.trim();
    if (/^[\w.-]+\/[\w.-]+$/.test(r) && !out.includes(r)) out.push(r);
  }
  return out;
}

interface RawIssue {
  number: number;
  title: string;
  html_url: string;
  labels: string[];
  created_at: string;
  body: string;
}

function str(o: object, k: string): string {
  const v: unknown = Reflect.get(o, k);
  return typeof v === "string" ? v : "";
}

/** Parse a GitHub `issues` API payload — one page (array) or a `--slurp` array of pages — into open
 * issues, dropping pull requests (the issues API lists PRs too). */
export function parseIssuesPayload(payload: unknown): RawIssue[] {
  if (!Array.isArray(payload)) throw new Error("unexpected GitHub issues payload (not an array)");
  const flat: unknown[] = payload.flatMap((p: unknown) => (Array.isArray(p) ? p : [p]));
  const out: RawIssue[] = [];
  for (const it of flat) {
    if (it === null || typeof it !== "object") continue;
    if (Reflect.get(it, "pull_request") != null) continue;
    const number: unknown = Reflect.get(it, "number");
    if (typeof number !== "number") continue;
    const labelsRaw: unknown = Reflect.get(it, "labels");
    const labels = Array.isArray(labelsRaw)
      ? labelsRaw.flatMap((l: unknown) =>
          typeof l === "string" ? [l] : l !== null && typeof l === "object" && str(l, "name") ? [str(l, "name")] : [],
        )
      : [];
    out.push({
      number,
      title: str(it, "title"),
      html_url: str(it, "html_url"),
      labels,
      created_at: str(it, "created_at"),
      body: str(it, "body"),
    });
  }
  return out;
}

/** The last GitHub Actions run link in an issue body (what the watcher records), or null. */
export function lastSeenRun(body: string): string | null {
  const m = body.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+(?:\/job\/\d+)?/g);
  return m ? m[m.length - 1] : null;
}

export function toIssue(raw: RawIssue, nowMs: number): IntermittentIssue {
  const created = Date.parse(raw.created_at);
  return {
    number: raw.number,
    title: raw.title,
    url: raw.html_url,
    labels: raw.labels,
    createdAt: raw.created_at,
    ageDays: Number.isFinite(created) ? Math.max(0, Math.floor((nowMs - created) / 86_400_000)) : 0,
    lastSeenRun: lastSeenRun(raw.body),
  };
}

/** Read every open intermittent-test issue of `repo` over the ONE gh/token transport (all pages). */
const MAX_PAGES = 20;

export async function fetchOpenIntermittentIssues(repo: string): Promise<RawIssue[]> {
  const path = `repos/${repo}/issues?state=open&labels=${INTERMITTENT_TEST_LABEL}&per_page=100`;
  if (await useGh()) {
    const out = await runGh(["api", "--paginate", "--slurp", path, "-H", "Accept: application/vnd.github+json"], { site: "intermittent-tests.fetch-open-intermittent-issues",
      timeoutMs: 60_000,
    });
    return parseIssuesPayload(JSON.parse(out));
  }
  const token = readEnv("GITHUB_TOKEN");
  if (!token) throw new Error("no GitHub transport: gh unavailable and GITHUB_TOKEN unset");
  const all: unknown[] = [];
  // ONE deadline for the whole paginated lookup (matches the gh path's single 60s budget).
  const signal = AbortSignal.timeout(60_000);
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw new Error(`incomplete lookup: more than ${MAX_PAGES} pages of issues`);
    const r = await githubFetch(`https://api.github.com/${path}&page=${page}`, {
      site: "intermittent-tests.fetch-open-intermittent-issues",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
      signal,
    });
    if (!r.ok) throw new Error(`github ${r.status} ${r.statusText}`.trim());
    const batch: unknown = await r.json();
    all.push(batch);
    if (!/<[^>]*>;\s*rel="next"/.test(r.headers.get("link") ?? "")) break;
  }
  return parseIssuesPayload(all);
}

interface CacheEntry {
  issues: RawIssue[] | null;
  fetchedAtMs: number | null;
  error: string | null;
  /** When the latest read (successful or not) started; drives the failure backoff. */
  lastAttemptMs: number;
}

const cache = new Map<string, CacheEntry>();
/** One in-flight read per repo: concurrent callers (poller + requests) share it. */
const inFlight = new Map<string, Promise<void>>();

export function resetIntermittentCacheForTests(): void {
  cache.clear();
  inFlight.clear();
}

export interface RefreshDeps {
  now?: () => number;
  fetch?: (repo: string) => Promise<RawIssue[]>;
  repos?: string[];
  ttlMs?: number;
  backoffMs?: number;
  /** Only read repos that have no cache entry yet (the request path: serve the cache otherwise). */
  onlyMissing?: boolean;
}

function due(e: CacheEntry | undefined, nowMs: number, ttl: number, backoff: number): boolean {
  if (!e) return true;
  if (e.error !== null) return nowMs - e.lastAttemptMs >= backoff;
  return e.fetchedAtMs === null || nowMs - e.fetchedAtMs >= ttl;
}

/** Idempotent poller pass: re-read each watched repo whose cached data is older than the TTL (or
 * missing); a failed repo is retried only after the backoff. Reads run in parallel and an in-flight
 * read of a repo is shared, never duplicated. A failed read keeps the earlier data and records the
 * error; never throws. */
export async function refreshIntermittentTests(deps: RefreshDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetch ?? fetchOpenIntermittentIssues;
  const ttl = deps.ttlMs ?? INTERMITTENT_CACHE_TTL_MS;
  const backoff = deps.backoffMs ?? INTERMITTENT_RETRY_BACKOFF_MS;
  const work: Promise<void>[] = [];
  for (const repo of deps.repos ?? watchedRepos()) {
    // The request path serves any cached entry at once — never wait on a refresh of a cached repo.
    if (deps.onlyMissing && cache.has(repo)) continue;
    const running = inFlight.get(repo);
    if (running) {
      work.push(running);
      continue;
    }
    const prev = cache.get(repo);
    if (deps.onlyMissing ? prev !== undefined : !due(prev, now(), ttl, backoff)) continue;
    const startedMs = now();
    const p = (async () => {
      try {
        const issues = await fetcher(repo);
        cache.set(repo, { issues, fetchedAtMs: now(), error: null, lastAttemptMs: startedMs });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        cache.set(repo, {
          issues: prev?.issues ?? null,
          fetchedAtMs: prev?.fetchedAtMs ?? null,
          error: msg,
          lastAttemptMs: startedMs,
        });
      } finally {
        inFlight.delete(repo);
      }
    })();
    inFlight.set(repo, p);
    work.push(p);
  }
  await Promise.all(work);
}

/** Build the per-repo report from the cache (repos never read yet report an error, not zero). */
export function intermittentReport(repos: string[], nowMs: number, ttlMs = INTERMITTENT_CACHE_TTL_MS): IntermittentRepoReport[] {
  return repos.map((repo) => {
    const e = cache.get(repo);
    if (!e) {
      return { repo, count: null, issues: [], fetchedAt: null, stale: false, error: "not fetched yet" };
    }
    const issues = (e.issues ?? []).map((r) => toIssue(r, nowMs)).sort((a, b) => b.ageDays - a.ageDays);
    return {
      repo,
      count: e.issues === null ? null : issues.length,
      issues,
      fetchedAt: e.fetchedAtMs === null ? null : new Date(e.fetchedAtMs).toISOString(),
      stale: e.issues !== null && (e.error !== null || nowMs - (e.fetchedAtMs ?? 0) >= ttlMs),
      error: e.error,
    };
  });
}
