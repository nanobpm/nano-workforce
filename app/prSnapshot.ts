// One canonical, batched, tick-scoped PR snapshot (issue #1344).
//
// nwf, every worker and the operator's own `gh` share ONE GitHub user's GraphQL quota. Before this
// module the poller read each PR separately at ~8 call sites per tick (`fetchPrState` →
// `gh pr view` + `enrichRollupEvents` + optional merge-queue / thread probes), i.e. 2–4 GraphQL
// queries per PR per stage. Here:
//
//   1. ONE fragment ({@link PR_SNAPSHOT_FIELDS}) reads everything the stages use — lifecycle, head
//      and base, merge state, the check rollup WITH each run's triggering event (folded into the
//      fragment, so no second `enrichRollupEvents` query), merge-queue entry and unresolved review
//      threads.
//   2. A pass first runs one cheap aliased FINGERPRINT query per repo chunk
//      ({@link PR_FINGERPRINT_FIELDS}) and fetches the full fragment only for PRs whose fingerprint
//      changed (or whose cached snapshot is older than `maxReuseMs`).
//   3. The {@link PrSnapshotStore} is the tick-scoped cache every stage (and in-process worker)
//      reads through `fetchPrState`, so a second stage reading the same PR makes no network call.
//
// This module is transport-free: the GraphQL POST is injected ({@link GraphqlPost}) so tests count
// queries with a fake transport, and `app/github.ts` supplies the real `gh`/token transports.

import { GithubReadError, throwOnGraphqlErrors } from "./githubTransient.ts";

/** A rollup entry in the same shape `gh pr view --json statusCheckRollup` exports (so every
 * existing rollup derivation in `app/github.ts` consumes it unchanged), plus the triggering
 * `event` and `databaseId` read directly from the fragment. */
export interface SnapshotRollupEntry {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  detailsUrl?: string;
  workflowName?: string;
  event?: string;
  databaseId?: number;
  /** Producing GitHub App (`checkSuite.app.databaseId`) — issue #901: an app-pinned required check
   * must not be masked by a same-named run from another app. */
  appId?: number;
  /** When the run was triggered (`checkSuite.createdAt`), issue #2051. */
  suiteCreatedAt?: string;
  /** Issue #2055: the workflow's id and its run's number, attempt and status — see `RollupEntry` in `app/github.ts`. */
  workflowId?: number;
  runNumber?: number;
  runAttempt?: number;
  runStatus?: string;
}

export interface PrSnapshot {
  repo: string;
  number: number;
  /** When the full fragment was read (ms epoch). */
  fetchedAt: number;
  /** When the snapshot was last confirmed current — by a full read or an unchanged fingerprint. */
  validatedAt: number;
  fingerprint: string;
  /** GraphQL `PullRequestState` (OPEN | CLOSED | MERGED) or null when unread. */
  state: string | null;
  mergedAt: string | null;
  isDraft: boolean;
  headRefOid: string | null;
  baseRefName: string | null;
  mergeStateStatus: string;
  updatedAt: string | null;
  rollup: SnapshotRollupEntry[];
  /** False when the head has more contexts than one capped page — the reader must not derive
   * check verdicts from a truncated rollup and falls back to the paged single-PR read. */
  rollupComplete: boolean;
  /** Whether the base branch's native merge queue was probed in the same query. */
  mergeQueueProbed: boolean;
  /** Same tri-state as `PrState.mergeQueueEntry` — meaningful only when `mergeQueueProbed`. */
  mergeQueueEntry: boolean | null;
  /** Unresolved review threads, or `null` when more than one capped page exists (unverifiable). */
  unresolvedThreads: number | null;
  /** When the PR was last marked ready for review (issue #2051): `null` = never, absent = unread. */
  lastReadyAt?: string | null;
}

/** Contexts per head read in one page (latest run per context is derived downstream). */
export const SNAPSHOT_CONTEXTS_CAP = 100;
/** Review threads read per PR in one page (only `isResolved` — bodies stay with `fetchReviewThreads`). */
export const SNAPSHOT_THREADS_CAP = 100;
/** PRs per aliased query: 25 × (100 contexts + 100 threads) stays far below GitHub's node limit. */
export const SNAPSHOT_CHUNK = 25;

/** The cheap per-PR fingerprint. Besides `headRefOid`/`updatedAt` it carries the rollup's aggregate
 * state AND the per-state check counts, because a check run completing does NOT reliably move the
 * PR's `updatedAt` — the counts change on every check state transition. */
export const PR_FINGERPRINT_FIELDS =
  "headRefOid updatedAt baseRefName mergeStateStatus reviewDecision mergeQueueEntry{id} fpThreads:reviewThreads{totalCount} " +
  "commits(last:1){nodes{commit{oid statusCheckRollup{state fpContexts:contexts(first:1){checkRunCount " +
  "checkRunCountsByState{state count} statusContextCount statusContextCountsByState{state count}} " +
  `fpStates:contexts(first:${SNAPSHOT_CONTEXTS_CAP}){pageInfo{hasNextPage} nodes{__typename ... on CheckRun{databaseId status conclusion checkSuite{status}} ` +
  "... on StatusContext{context state}}}}}}}";

/** The PR's last ready-for-review transition (issue #2051), read by the snapshot and the paged read. */
export const LAST_READY_FIELD = "lastReady:timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}";

/** Parse {@link LAST_READY_FIELD} off a PR node: `null` = never marked ready, `undefined` = unread. */
export function parseLastReadyAt(pr: unknown): string | null | undefined {
  const nodes = obj(obj(pr)?.lastReady)?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  if (nodes.length === 0) return null;
  return str(obj(nodes[nodes.length - 1])?.createdAt) ?? undefined;
}

/** The full snapshot fragment (a superset of the fingerprint, so one full read also yields it). */
export const PR_SNAPSHOT_FIELDS =
  `number state mergedAt isDraft ${LAST_READY_FIELD} ${PR_FINGERPRINT_FIELDS} ` +
  `reviewThreads(first:${SNAPSHOT_THREADS_CAP}){pageInfo{hasNextPage} nodes{isResolved}} ` +
  `commits(last:1){nodes{commit{statusCheckRollup{contexts(first:${SNAPSHOT_CONTEXTS_CAP}){pageInfo{hasNextPage} nodes{` +
  "__typename ... on CheckRun{databaseId name status conclusion startedAt completedAt detailsUrl " +
  "checkSuite{createdAt status app{databaseId} workflowRun{event runNumber runAttempt workflow{databaseId name}}}} ... on StatusContext{context state createdAt}}}}}}}";

export interface GraphqlContext {
  /** Call-site label for per-site quota instrumentation (issue #1345). */
  site?: string;
}

/** POST one GraphQL query and return the raw payload (`{data, errors}`). Must throw on a transport
 * failure; it MAY return a payload carrying `errors` (the batch reader decides what is fatal). */
export type GraphqlPost = (query: string, ctx: GraphqlContext) => Promise<{ payload: unknown; headers?: { get(k: string): string | null } | null }>;

export interface PrRef {
  repo: string;
  number: number;
}

const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function splitRepo(repo: string): [string, string] {
  const [owner = "", name = ""] = repo.split("/");
  return [owner, name];
}

/** Build one aliased query (`p<N>: pullRequest(number:N){fields}`) for PRs in ONE repo, plus
 * `mq<i>: mergeQueue(branch:…)` probes for the given base branches. Values are JSON-encoded
 * string literals, so a datastore value can never break out of the query. */
export function buildBatchQuery(repo: string, numbers: number[], fields: string, bases: string[] = []): string {
  const [owner, name] = splitRepo(repo);
  const prs = numbers.map((n) => `p${Math.trunc(n)}:pullRequest(number:${Math.trunc(n)}){${fields}}`).join(" ");
  const mqs = bases.map((b, i) => `mq${i}:mergeQueue(branch:${JSON.stringify(b)}){id}`).join(" ");
  return `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${prs}${mqs ? ` ${mqs}` : ""}}}`;
}

function lastCommit(pr: Record<string, unknown>): Record<string, unknown> | null {
  const nodes = obj(pr.commits)?.nodes;
  return Array.isArray(nodes) && nodes.length > 0 ? obj(obj(nodes[nodes.length - 1])?.commit) : null;
}

/** The fingerprint of one PR node (fingerprint or full read — both carry the same fields). */
export function fingerprintOf(pr: Record<string, unknown>): string {
  const rollup = obj(lastCommit(pr)?.statusCheckRollup);
  const ctx = obj(rollup?.fpContexts);
  return JSON.stringify([
    str(pr.headRefOid),
    str(pr.updatedAt),
    str(pr.baseRefName),
    str(pr.mergeStateStatus),
    str(pr.reviewDecision),
    obj(pr.mergeQueueEntry) !== null,
    obj(pr.fpThreads)?.totalCount ?? null,
    str(rollup?.state),
    ctx?.checkRunCount ?? null,
    ctx?.checkRunCountsByState ?? null,
    ctx?.statusContextCount ?? null,
    ctx?.statusContextCountsByState ?? null,
    contextStates(obj(rollup?.fpStates)),
  ]);
}

/** Per-context identity + state, sorted: two contexts swapping SUCCESS/FAILURE leave every aggregate
 * count unchanged, so the counts alone would revalidate a stale required-check verdict (#1352 review). */
function contextStates(states: Record<string, unknown> | null): unknown {
  if (states === null) return null;
  const nodes = Array.isArray(states.nodes) ? states.nodes : [];
  const ids = nodes.map((node) => {
    const n = obj(node);
    if (n?.__typename === "CheckRun") return `C:${String(n.databaseId)}:${str(n.status)}:${str(n.conclusion)}:${str(obj(n.checkSuite)?.status)}`;
    if (n?.__typename === "StatusContext") return `S:${str(n.context)}:${str(n.state)}`;
    return "?";
  });
  ids.sort();
  return [obj(states.pageInfo)?.hasNextPage === true, ids];
}

/** Map a fragment context node onto the `gh pr view` rollup export shape. */
function toRollupEntry(node: unknown): SnapshotRollupEntry | null {
  const n = obj(node);
  if (n === null) return null;
  if (n.__typename === "StatusContext") {
    const e: SnapshotRollupEntry = { __typename: "StatusContext" };
    if (str(n.context) !== null) e.context = str(n.context) ?? undefined;
    if (str(n.state) !== null) e.state = str(n.state) ?? undefined;
    if (str(n.createdAt) !== null) e.createdAt = str(n.createdAt) ?? undefined;
    return e;
  }
  if (n.__typename !== "CheckRun") return null;
  const e: SnapshotRollupEntry = { __typename: "CheckRun" };
  for (const k of ["name", "status", "conclusion", "startedAt", "completedAt", "detailsUrl"] as const) {
    const v = str(n[k]);
    if (v !== null && v !== "") e[k] = v;
  }
  if (typeof n.databaseId === "number") e.databaseId = n.databaseId;
  const appId = obj(obj(n.checkSuite)?.app)?.databaseId;
  if (typeof appId === "number") e.appId = appId;
  const suiteCreatedAt = str(obj(n.checkSuite)?.createdAt);
  if (suiteCreatedAt !== null) e.suiteCreatedAt = suiteCreatedAt;
  const run = obj(obj(n.checkSuite)?.workflowRun);
  const event = str(run?.event);
  if (event !== null && event.trim() !== "") e.event = event;
  const workflowId = obj(run?.workflow)?.databaseId;
  if (typeof workflowId === "number") e.workflowId = workflowId;
  if (typeof run?.runNumber === "number") e.runNumber = run.runNumber;
  if (typeof run?.runAttempt === "number") e.runAttempt = run.runAttempt;
  const runStatus = str(obj(n.checkSuite)?.status);
  if (runStatus !== null) e.runStatus = runStatus;
  const wf = str(obj(run?.workflow)?.name);
  if (wf !== null && wf !== "") e.workflowName = wf;
  return e;
}

/** Parse one full-fragment PR node into a snapshot. `mergeQueue` is the probed base-queue node:
 * `undefined` = not probed, `null` = the base has no native queue. */
export function parseSnapshot(repo: string, number: number, pr: Record<string, unknown>, now: number, mergeQueue?: unknown): PrSnapshot {
  const contexts = obj(obj(lastCommit(pr)?.statusCheckRollup)?.contexts);
  const ctxNodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
  const rollup = ctxNodes.map(toRollupEntry).filter((e): e is SnapshotRollupEntry => e !== null);
  const threads = obj(pr.reviewThreads);
  const threadNodes = Array.isArray(threads?.nodes) ? threads.nodes : null;
  const threadsComplete = threadNodes !== null && obj(threads?.pageInfo)?.hasNextPage !== true;
  const probed = mergeQueue !== undefined;
  const lastReadyAt = parseLastReadyAt(pr);
  return {
    repo,
    number,
    fetchedAt: now,
    validatedAt: now,
    fingerprint: fingerprintOf(pr),
    state: str(pr.state),
    mergedAt: str(pr.mergedAt),
    isDraft: pr.isDraft === true,
    headRefOid: str(pr.headRefOid),
    baseRefName: str(pr.baseRefName),
    mergeStateStatus: (str(pr.mergeStateStatus) || "UNKNOWN").toUpperCase(),
    updatedAt: str(pr.updatedAt),
    rollup,
    rollupComplete: contexts === null ? lastCommit(pr) !== null : obj(contexts.pageInfo)?.hasNextPage !== true,
    mergeQueueProbed: probed,
    // Same semantics as `fetchMergeQueueMembership`: no native queue on the base → indeterminate.
    mergeQueueEntry: !probed || obj(mergeQueue) === null ? null : obj(pr.mergeQueueEntry) !== null,
    unresolvedThreads: threadsComplete && threadNodes ? threadNodes.filter((t) => obj(t)?.isResolved !== true).length : null,
    ...(lastReadyAt !== undefined ? { lastReadyAt } : {}),
  };
}

const key = (repo: string, number: number | string): string => `${repo.toLowerCase()}#${Number(number)}`;

/** The tick-scoped snapshot cache. `get` honours a freshness bound (default 30s) so a worker never
 * acts on a stale read; `maxReuseMs` bounds how long an unchanged fingerprint may keep a full
 * snapshot alive before it is re-read in full anyway (covers any field the fingerprint misses,
 * e.g. a review thread resolved without any other PR change). */
export class PrSnapshotStore {
  readonly maxAgeMs: number;
  readonly maxReuseMs: number;
  readonly now: () => number;
  private readonly byKey = new Map<string, PrSnapshot>();
  /** Per-PR write epoch: bumped at the start AND end of every write, so a read that began before
   * (or during) a write can never store its pre-write result (#1344 adversarial review). */
  private readonly epochs = new Map<string, number>();
  /** Store-wide monotonic generation every epoch bump draws from, and the floor an UNTRACKED key
   * reports: pruning a key's epoch can then never reset it to a value an in-flight read captured
   * before a write (a per-key counter reset to 0 would let that read's pre-write result store). */
  private generation = 0;
  private epochFloor = 0;
  /** Per-PR count of writes in flight: no snapshot is stored while one is running. */
  private readonly writing = new Map<string, number>();
  /** Store-wide monotonic read ticket, and per-PR the ticket of the read currently cached: an older
   * in-flight read that settles last can never replace a newer read's snapshot (#1344 review). */
  private readSeq = 0;
  private readonly tickets = new Map<string, number>();

  constructor(opts: { maxAgeMs?: number; maxReuseMs?: number; now?: () => number } = {}) {
    this.maxAgeMs = opts.maxAgeMs ?? 30_000;
    this.maxReuseMs = opts.maxReuseMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  /** A snapshot confirmed current within `maxAgeMs`, else null. */
  get(repo: string, number: number | string, maxAgeMs: number = this.maxAgeMs): PrSnapshot | null {
    const s = this.byKey.get(key(repo, number));
    if (!s) return null;
    return this.now() - s.validatedAt <= maxAgeMs ? s : null;
  }

  /** The PR's current write epoch — capture it BEFORE a network read and pass it to `put`. */
  epoch(repo: string, number: number | string): number {
    return this.epochs.get(key(repo, number)) ?? this.epochFloor;
  }

  /** A fresh read-ordering ticket — capture it BEFORE a network read and pass it to `put`. */
  ticket(): number {
    return ++this.readSeq;
  }

  private bumpEpoch(k: string): void {
    this.generation++;
    this.epochs.set(k, this.generation);
  }

  /** Store a snapshot, unless a write is in flight or one started/finished since `epoch` was
   * captured (the read may then reflect pre-write state). Returns whether it was stored. */
  put(s: PrSnapshot, epoch?: number, ticket?: number): boolean {
    const k = key(s.repo, s.number);
    if ((this.writing.get(k) ?? 0) > 0) return false;
    if (epoch !== undefined && epoch !== (this.epochs.get(k) ?? this.epochFloor)) return false;
    const t = ticket ?? this.ticket();
    if (t < (this.tickets.get(k) ?? 0)) return false;
    this.tickets.set(k, t);
    this.byKey.set(k, s);
    return true;
  }

  /** Mark a GitHub write to this PR as started: drops the cached snapshot and fences every read
   * in flight. Call the returned function when the write settles (success OR failure) — it drops
   * any snapshot again and re-bumps the epoch so a read overlapping the write cannot survive it. */
  beginWrite(repo: string, number: number | string): () => void {
    const k = key(repo, number);
    const bump = (): void => {
      this.bumpEpoch(k);
      this.byKey.delete(k);
    };
    bump();
    this.writing.set(k, (this.writing.get(k) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.writing.get(k) ?? 1) - 1;
      if (left > 0) this.writing.set(k, left);
      else this.writing.delete(k);
      bump();
    };
  }

  /** Re-validate a cached snapshot whose fingerprint is unchanged (and not past `maxReuseMs`). */
  revalidate(repo: string, number: number, fingerprint: string): boolean {
    const s = this.byKey.get(key(repo, number));
    const now = this.now();
    if (!s || s.fingerprint !== fingerprint || now - s.fetchedAt > this.maxReuseMs) return false;
    s.validatedAt = now;
    return true;
  }

  invalidate(repo: string, number: number | string): void {
    const k = key(repo, number);
    this.byKey.delete(k);
    this.bumpEpoch(k);
  }

  /** Cache a definitive merge-queue probe made on top of a cached snapshot, so later stages reuse it
   * instead of re-probing. Only when `snap` is still the cached one and no write landed since
   * `epoch` was captured (the probe could otherwise reflect pre-write membership). */
  recordMergeQueue(snap: PrSnapshot, entry: boolean, epoch: number): boolean {
    const k = key(snap.repo, snap.number);
    if (this.byKey.get(k) !== snap || (this.writing.get(k) ?? 0) > 0 || epoch !== (this.epochs.get(k) ?? this.epochFloor)) return false;
    snap.mergeQueueProbed = true;
    snap.mergeQueueEntry = entry;
    return true;
  }

  /** Drop snapshots for PRs no longer tracked, so the cache cannot grow without bound. */
  retain(refs: PrRef[]): void {
    const keep = new Set(refs.map((r) => key(r.repo, r.number)));
    for (const k of this.byKey.keys()) if (!keep.has(k)) this.byKey.delete(k);
    let pruned = false;
    for (const k of this.epochs.keys()) {
      if (!keep.has(k) && !this.writing.has(k)) {
        this.epochs.delete(k);
        this.tickets.delete(k);
        pruned = true;
      }
    }
    // A pruned key now reports the floor, which is past every generation it ever held.
    // Advance to a STRICTLY new generation: a read captured before the prune (whose epoch may equal
    // the old generation) must not repopulate the pruned key with stale state.
    if (pruned) this.epochFloor = ++this.generation;
  }

  clear(): void {
    this.byKey.clear();
    // epochs/writing are kept: clearing them could let a read overlapping a live write store.
  }
}

/** A batched payload is fatal (thrown, so the shared classifier sees it) when it has no `data`, any
 * error is `RATE_LIMITED`, or any error is not scoped (via `errors[].path`) to one alias under
 * `repository`. A scoped error (e.g. one deleted PR → NOT_FOUND, or a nested field such as the check
 * rollup failing) EXCLUDES that alias — its node may be present with the failed field nulled, which
 * must never read as an empty rollup or "not queued" — while the rest of the batch stays usable. */
function batchData(payload: unknown, headers?: { get(k: string): string | null } | null): { repository: Record<string, unknown>; failed: Set<string> } {
  const p = obj(payload);
  const errors = Array.isArray(p?.errors) ? p.errors : [];
  const repository = obj(obj(p?.data)?.repository);
  const failed = new Set<string>();
  let fatal = repository === null;
  for (const e of errors) {
    const eo = obj(e);
    const path = eo?.path;
    if (eo?.type === "RATE_LIMITED" || !Array.isArray(path) || path[0] !== "repository" || typeof path[1] !== "string") fatal = true;
    else failed.add(path[1]);
  }
  if (fatal || repository === null) {
    throwOnGraphqlErrors(payload, headers ?? null);
    throw new GithubReadError("github graphql: batch returned no usable data");
  }
  return { repository, failed };
}

function chunks<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

export interface RefreshStats {
  fingerprintQueries: number;
  fullQueries: number;
  /** PRs read in full this pass (changed fingerprint, new, or past `maxReuseMs`). */
  refreshed: number;
}

/** Build the pass's snapshot set: one fingerprint query per repo chunk, then full reads only for
 * the PRs whose fingerprint changed. Throws a classified `GithubReadError` on a rate limit /
 * unusable batch — the caller treats that as "no prefetch" and stages fall back to single reads. */
export async function refreshPrSnapshots(
  store: PrSnapshotStore,
  post: GraphqlPost,
  refs: PrRef[],
  opts: { chunk?: number; site?: string } = {},
): Promise<RefreshStats> {
  const size = Math.max(1, opts.chunk ?? SNAPSHOT_CHUNK);
  const stats: RefreshStats = { fingerprintQueries: 0, fullQueries: 0, refreshed: 0 };
  const byRepo = new Map<string, Set<number>>();
  for (const r of refs) {
    const n = Number(r.number);
    if (!r.repo.includes("/") || !Number.isInteger(n) || n <= 0) continue;
    const set = byRepo.get(r.repo) ?? new Set<number>();
    set.add(n);
    byRepo.set(r.repo, set);
  }
  for (const [repo, numberSet] of byRepo) {
    const changed: { number: number; base: string | null }[] = [];
    for (const batch of chunks([...numberSet], size)) {
      stats.fingerprintQueries++;
      const { payload, headers } = await post(buildBatchQuery(repo, batch, PR_FINGERPRINT_FIELDS), { site: opts.site ? `${opts.site}:fingerprint` : "pr-snapshot:fingerprint" });
      const { repository: data, failed } = batchData(payload, headers);
      for (const n of batch) {
        const node = failed.has(`p${n}`) ? null : obj(data[`p${n}`]);
        if (node === null) {
          // Unreadable PR → no snapshot (and drop a now-unconfirmed old one); a stage's single read surfaces it.
          store.invalidate(repo, n);
          continue;
        }
        if (!store.revalidate(repo, n, fingerprintOf(node))) {
          // Known-outdated from here on: drop it NOW, so a failed full read (transport error, rate
          // limit) can never leave it cached for stages to reuse.
          store.invalidate(repo, n);
          changed.push({ number: n, base: str(node.baseRefName) });
        }
      }
    }
    for (const batch of chunks(changed, size)) {
      const bases = [...new Set(batch.map((c) => c.base).filter((b): b is string => b !== null && b !== ""))];
      stats.fullQueries++;
      const epochs = new Map(batch.map((c) => [c.number, store.epoch(repo, c.number)]));
      const ticket = store.ticket();
      const { payload, headers } = await post(
        buildBatchQuery(repo, batch.map((c) => c.number), PR_SNAPSHOT_FIELDS, bases),
        { site: opts.site ? `${opts.site}:full` : "pr-snapshot:full" },
      );
      const { repository: data, failed } = batchData(payload, headers);
      const now = store.now();
      for (const c of batch) {
        const node = failed.has(`p${c.number}`) ? null : obj(data[`p${c.number}`]);
        if (node === null) {
          // The pass saw this PR change but could not re-read it: the old snapshot is known-outdated.
          store.invalidate(repo, c.number);
          continue;
        }
        // Key the probe on the FULL response's base: a PR retargeted between the fingerprint and full
        // reads must not inherit the old branch's probe. An unqueried base stays unprobed.
        const fullBase = str(node.baseRefName);
        const i = fullBase === null ? -1 : bases.indexOf(fullBase);
        // `mq<i>` absent or errored = an unusable probe → treat as unprobed (indeterminate).
        const mq = i < 0 || failed.has(`mq${i}`) || !(`mq${i}` in data) ? undefined : data[`mq${i}`];
        if (store.put(parseSnapshot(repo, c.number, node, now, mq), epochs.get(c.number), ticket)) stats.refreshed++;
      }
    }
  }
  return stats;
}

/** Read ONE PR through the same fragment (a cache miss, or a caller that needs a fresh read).
 * Throws on any GraphQL error — the same contract as the single-PR read it replaces. */
export async function fetchPrSnapshot(store: PrSnapshotStore, post: GraphqlPost, repo: string, number: number, opts: { site?: string } = {}): Promise<PrSnapshot | null> {
  const epoch = store.epoch(repo, number);
  const ticket = store.ticket();
  let payload: unknown;
  try {
    // The transport await sits inside the invalidating catch: a network/HTTP failure on a refresh
    // must drop the previous snapshot exactly like a GraphQL error does.
    const res = await post(buildBatchQuery(repo, [number], PR_SNAPSHOT_FIELDS), { site: opts.site ?? "pr-snapshot:single" });
    payload = res.payload;
    throwOnGraphqlErrors(payload, res.headers ?? null);
  } catch (err) {
    store.invalidate(repo, number);
    throw err;
  }
  const node = obj(obj(obj(obj(payload)?.data)?.repository)?.[`p${number}`]);
  if (node === null) {
    store.invalidate(repo, number);
    return null;
  }
  const snap = parseSnapshot(repo, number, node, store.now());
  store.put(snap, epoch, ticket); // a read overlapping a write is returned to its caller but never cached
  return snap;
}
