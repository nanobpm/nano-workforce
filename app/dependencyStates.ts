// nano-workforce — batched `blockedOn` dependency-state reads (issue #1509).
//
// A desugared `blockedOn` readiness probe (`issueStateCommand` in ./readiness.ts) used to spawn one
// `sh` + `gh api repos/<repo>/issues/<n>` process per blocked run on every readiness poll. With dozens
// of parked runs that is dozens of fresh ~40 MB processes per poll interval on an already busy host,
// and the same number of GitHub API calls. This module replaces that per-run read with ONE batched
// GraphQL query per poll window for every DISTINCT blocker handle, plus a per-handle cache:
//
//   - requests arriving within `windowMs` of each other coalesce into one aliased query
//     (`issueOrPullRequest(number: N) { ... on Issue {state} ... on PullRequest {merged} }`);
//   - a `pending` answer is cached for `ttlMs` (about the poll interval), so several runs blocked on the
//     same issue cost one lookup;
//   - a `closed` answer is cached PERMANENTLY — a closed issue / merged PR never needs checking again.
//
// Semantics are the `issueStateCommand` jq's, unchanged: `closed` ONLY for a closed ISSUE or a MERGED
// PR; an open or closed-unmerged PR is `pending`. A handle the batch cannot answer (absent node,
// transport failure) resolves `null`, and the caller falls back to its single-handle read, which owns
// the fail-open / transient semantics for unreadable dependencies.

import { readEnvOr } from "./contracts.ts";
import { dependencyGraphqlPost } from "./github.ts";
import { GITHUB_SLUG } from "./readiness.ts";

/** A dependency's state, in the `issueStateCommand` vocabulary. */
export type DependencyState = "closed" | "pending";

/** One dependency handle: `owner/repo` + issue/PR number. */
export interface DependencyRef {
  readonly repo: string;
  readonly number: number;
}

/** Posts one GraphQL query and returns the response payload (`{ data, errors? }`). */
export type DependencyGraphqlPost = (query: string) => Promise<unknown>;


/** The ONE canonical handle key: GitHub slugs are case-insensitive, so every map (cache, queue,
 * in-flight, fence) keys on the lower-cased handle — two casings of one dependency never split into
 * separate entries that a {@link DependencyStateBatcher.forget} fence could leave stranded (PR #1867). */
function handleOf(ref: DependencyRef): string {
  return `${ref.repo}#${ref.number}`.toLowerCase();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Build the ONE aliased query for a set of distinct handles: one `repository` alias per repo, one
 * `issueOrPullRequest` alias per number. Repo slugs are validated and JSON-quoted, numbers are safe
 * integers, so nothing from a target can inject into the query. */
export function dependencyStatesQuery(refs: readonly DependencyRef[]): { query: string; aliases: Map<string, string> } {
  const byRepo = new Map<string, Set<number>>();
  for (const ref of refs) {
    if (!GITHUB_SLUG.test(ref.repo) || !Number.isSafeInteger(ref.number) || ref.number <= 0) continue;
    const nums = byRepo.get(ref.repo) ?? new Set<number>();
    nums.add(ref.number);
    byRepo.set(ref.repo, nums);
  }
  const aliases = new Map<string, string>();
  const parts: string[] = [];
  let r = 0;
  for (const [repo, nums] of byRepo) {
    const [owner, name] = repo.split("/");
    const items = [...nums].map((n) => {
      aliases.set(`r${r}.n${n}`, `${repo}#${n}`);
      return `n${n}: issueOrPullRequest(number: ${n}) { __typename ... on Issue { state } ... on PullRequest { merged } }`;
    });
    parts.push(`r${r}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${items.join(" ")} }`);
    r++;
  }
  return { query: `query { ${parts.join(" ")} }`, aliases };
}

/** The state of one `issueOrPullRequest` node, or null when the node is absent/unrecognised. */
export function dependencyStateOfNode(node: unknown): DependencyState | null {
  if (!isRecord(node)) return null;
  if (node.__typename === "PullRequest") return node.merged === true ? "closed" : "pending";
  if (node.__typename === "Issue") return node.state === "CLOSED" ? "closed" : "pending";
  return null;
}

/** Read every aliased handle's state out of a (possibly partial) GraphQL payload. */
export function parseDependencyStates(payload: unknown, aliases: ReadonlyMap<string, string>): Map<string, DependencyState | null> {
  const out = new Map<string, DependencyState | null>();
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : {};
  for (const [alias, handle] of aliases) {
    const [repoAlias, numAlias] = alias.split(".");
    const repoNode = data[repoAlias];
    out.set(handle, isRecord(repoNode) ? dependencyStateOfNode(repoNode[numAlias]) : null);
  }
  return out;
}

export interface DependencyStateBatcherOptions {
  /** How long a `pending` answer is reused (≈ the readiness poll interval). */
  readonly ttlMs?: number;
  /** How long to gather concurrent requests into one query. */
  readonly windowMs?: number;
  readonly now?: () => number;
}

/** Default `pending` reuse: the readiness gate's default 15 s poll cadence. */
export const DEPENDENCY_STATE_TTL_MS = 15_000;
const DEFAULT_WINDOW_MS = 50;
/** Bound on cached handles; cleared wholesale when full (an entry is one cheap re-read). */
const CACHE_MAX = 5000;

interface Waiter {
  readonly ref: DependencyRef;
  readonly resolve: (s: DependencyState | null) => void;
  /** The handle's fence generation when this waiter was queued. */
  readonly gen: number;
}

/** Coalesces dependency-state reads into one batched query per window, with a per-handle cache. */
export class DependencyStateBatcher {
  readonly #post: DependencyGraphqlPost;
  readonly #ttlMs: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, { state: DependencyState; at: number }>();
  #queue = new Map<string, Waiter[]>();
  /** Per-handle promise for a lookup queued or in flight; later callers join it until it settles. */
  readonly #inflight = new Map<string, Promise<DependencyState | null>>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Per-handle (lower-cased) fence bumped by {@link forget}: a read started before it must neither be
   * joined by later lookups nor repopulate the cache (PR #1867 review). */
  readonly #generation = new Map<string, number>();

  constructor(post: DependencyGraphqlPost, options: DependencyStateBatcherOptions = {}) {
    this.#post = post;
    this.#ttlMs = options.ttlMs ?? DEPENDENCY_STATE_TTL_MS;
    this.#windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.#now = options.now ?? Date.now;
  }

  /** The state of `ref`: cached, or from the next batched query. `null` = the batch could not say. */
  lookup(input: DependencyRef): Promise<DependencyState | null> {
    const ref: DependencyRef = { repo: input.repo.toLowerCase(), number: input.number };
    const handle = handleOf(ref);
    const hit = this.#cache.get(handle);
    if (hit !== undefined && (hit.state === "closed" || this.#now() - hit.at < this.#ttlMs)) return Promise.resolve(hit.state);
    const joined = this.#inflight.get(handle);
    if (joined !== undefined) return joined;
    const p = new Promise<DependencyState | null>((resolve) => {
      const waiters = this.#queue.get(handle) ?? [];
      waiters.push({ ref, resolve, gen: this.#gen(handle) });
      this.#queue.set(handle, waiters);
      if (this.#timer === undefined) {
        this.#timer = setTimeout(() => void this.#flush(), this.#windowMs);
        this.#timer.unref?.();
      }
    });
    this.#inflight.set(handle, p);
    return p;
  }

  /** Drop the cached state of `repo#number` (case-insensitive) so the next lookup reads fresh — the
   * merge wake calls this so a woken probe never reuses a pre-merge `pending` (PR #1867 review). */
  forget(repo: string, number: number): void {
    const want = handleOf({ repo, number });
    this.#cache.delete(want);
    // Fence a read already SENT: later lookups start a fresh read instead of joining it, and its
    // (pre-wake) answer is never cached. A read still queued (unsent) will read post-wake state anyway.
    if (this.#inflight.has(want) && !this.#queue.has(want)) {
      this.#inflight.delete(want);
      if (this.#generation.size >= CACHE_MAX) this.#generation.clear();
      this.#generation.set(want, this.#gen(want) + 1);
    }
  }

  #gen(handle: string): number {
    return this.#generation.get(handle) ?? 0;
  }

  async #flush(): Promise<void> {
    this.#timer = undefined;
    const queue = this.#queue;
    this.#queue = new Map();
    const refs = [...queue.values()].map((w) => w[0].ref);
    let states = new Map<string, DependencyState | null>();
    try {
      const { query, aliases } = dependencyStatesQuery(refs);
      if (aliases.size > 0) states = parseDependencyStates(await this.#post(query), aliases);
    } catch {
      // A transport failure answers nothing: every waiter falls back to its own read.
    }
    const at = this.#now();
    if (this.#cache.size >= CACHE_MAX) this.#cache.clear();
    for (const [handle, waiters] of queue) {
      const state = states.get(handle) ?? null;
      const fenced = waiters.some((w) => w.gen !== this.#gen(handle));
      if (state !== null && !fenced) this.#cache.set(handle, { state, at });
      if (!fenced) this.#inflight.delete(handle);
      for (const w of waiters) w.resolve(state);
    }
  }
}

/** The ONE process-wide `blockedOn` batcher: every readiness-probe job in this process shares it, so
 * concurrent blocked runs coalesce into one batched GraphQL read per poll window. A transport failure
 * never fails a probe — it answers `null` and the probe falls back to its own read. */
let shared: DependencyStateBatcher | undefined;
export function sharedDependencyStates(): DependencyStateBatcher {
  shared ??= new DependencyStateBatcher(dependencyGraphqlPost(readEnvOr("GITHUB_TOKEN", "")));
  return shared;
}
