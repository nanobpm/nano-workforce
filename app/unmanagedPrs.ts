// Unmanaged open PRs — the orphan scan (issue #1223).
//
// "The poller owns liveness" (AGENTS.md): never leave a PR on a status no pass scans. An open PR with
// NO convergence loop here is exactly that — e.g. every loop orphaned when the live instance moved
// hosts without its engine/app state, a Renovate bump with red CI, or an outside contribution. This
// module is the ONE implementation of:
//
//   - the CLASSIFICATION of an open PR (`classifyOpenPr`): `tracked` (a live or finished-but-kept loop
//     here) | `orphaned` (nwf-authored or once tracked here, but no live loop) | `bot` | `external`;
//   - the SCAN (`scanUnmanagedPrs`, an idempotent, rate-limited poller pass): ONE GitHub list call per
//     watched repo per scan (`NANO_WORKFORCE_WATCHED_REPOS`), paced by `NANO_UNMANAGED_PR_SCAN_INTERVAL`,
//     whose untracked results replace that repo's rows in `unmanaged_prs` (db/migrations/166);
//   - ADOPT (`adoptUnmanagedPr`): start a convergence loop through the canonical `submitPr` (which
//     dedupes on prKey, so adopting twice starts exactly one loop), then drop the row;
//   - the opt-in per-repo AUTO-ADOPT policy (`NANO_UNMANAGED_PR_AUTO_ADOPT`, default off).

import { readEnv } from "./contracts.ts";
import { runGh, useGh } from "./github.ts";
import { githubFetch, githubHttpErrorFrom, throwOnGraphqlErrors } from "./githubTransient.ts";
import { withRateLimitCost } from "./githubUsage.ts";
import { watchedRepos } from "./intermittentTests.ts";
import { isoDurationToMs } from "./reviewWait.ts";
import { serialTx } from "./serialTx.ts";

export type PrClassification = "tracked" | "orphaned" | "bot" | "external";

/** One open PR as read from GitHub (the fields the scan classifies and surfaces). */
export interface OpenPr {
  number: number;
  title: string;
  url: string;
  author: string;
  /** True when GitHub reports the author as a Bot actor. */
  authorIsBot: boolean;
  headRef: string;
  body: string;
  labels: string[];
  createdAt: string;
  isDraft: boolean;
  /** GitHub `mergeable`: MERGEABLE | CONFLICTING | UNKNOWN (null when unread). */
  mergeable: string | null;
  /** The head commit's status-check rollup: SUCCESS | FAILURE | PENDING | ERROR | EXPECTED (null = none). */
  ciState: string | null;
}

/** What the scan knows about tracked PRs of a repo: keys with a managed loop here, and keys this app
 *  has EVER tracked (a dead/abandoned/orphaned row — nwf knew it, so it is `orphaned`, not external). */
export interface TrackedIndex {
  managed: ReadonlySet<string>;
  known: ReadonlySet<string>;
  /** Issue #1379: keys an operator deliberately removed (a `leave:` release or a committed cancel).
   *  Never auto-adopted — only an explicit operator Adopt/converge re-enters them. */
  released?: ReadonlySet<string>;
}

/** Bot logins: any GitHub App actor (`…[bot]`) or one of the EXACT well-known bot handles. Exact match,
 *  never a prefix — `renovate-contributor` is a human account and must not inherit the bot policy. */
const BOT_LOGIN = /(\[bot\]$|^(renovate|dependabot|github-actions)$)/i;
/** nwf's PR-body / branch fingerprints: the agent-attribution comment marker family, the issue↔PR link
 *  marker, and the deterministic feature-run / epic-slice branch (`feat/issue-N`, `feat/<task.id>`). */
const NWF_BODY_MARKER = /<!--\s*(nano-agent|nwf:)/;
const NWF_BRANCH = /^feat\/issue-\d+$/;

export const prKeyOf = (repo: string, number: number): string => `${repo}#${number}`;

/** The case-insensitive identity of a PR key / repo: GitHub owner/repo names are case-insensitive, so
 *  every set lookup (tracked index, managed filter, policy, watched set) keys on this form. */
export const identityOf = (key: string): string => key.toLowerCase();

/** Whether the PR's AUTHOR is a bot (a GitHub Bot actor or an exact well-known bot handle) — identity,
 *  independent of the displayed classification. */
export function isBotAuthored(pr: Pick<OpenPr, "author" | "authorIsBot">): boolean {
  return pr.authorIsBot || BOT_LOGIN.test(pr.author);
}

/** Classify one open PR. Pure. */
export function classifyOpenPr(repo: string, pr: OpenPr, idx: TrackedIndex): PrClassification {
  const key = identityOf(prKeyOf(repo, pr.number));
  if (idx.managed.has(key)) return "tracked";
  if (idx.known.has(key) || NWF_BODY_MARKER.test(pr.body) || NWF_BRANCH.test(pr.headRef)) return "orphaned";
  if (isBotAuthored(pr)) return "bot";
  return "external";
}

/** Whether a bot (dependency-update) PR must be treated as a MAJOR bump — those are adopted
 *  converge-only. Fails CLOSED: only a POSITIVELY non-major update reads `false`; an ambiguous one is
 *  major. Signals: a `major` label / title word → major; a `minor`/`patch` label → non-major; a
 *  `from X… to Y…` title compares the source/target majors; Renovate's convention names a full
 *  `to vX.Y…` version for non-major updates (a bare `to vN` is its major form). Anything else → major. */
export function isMajorBump(pr: Pick<OpenPr, "title" | "labels">): boolean {
  if (pr.labels.some((l) => /major/i.test(l))) return true;
  if (/\bmajor\b/i.test(pr.title)) return true;
  const fromTo = /\bfrom v?(\d+)\S* to v?(\d+)/i.exec(pr.title);
  if (fromTo) return Number(fromTo[1]) !== Number(fromTo[2]);
  if (pr.labels.some((l) => /\b(minor|patch)\b/i.test(l))) return false;
  if (/\bto v?\d+\.\d+/i.test(pr.title)) return false;
  return true;
}

// ── Auto-adopt policy ────────────────────────────────────────────────────────────────────────────

export type AutoAdoptClass = "bot" | "orphaned" | "external";

/** Parse `NANO_UNMANAGED_PR_AUTO_ADOPT`: `owner/repo=bot,orphaned;owner/other=orphaned`. Repos are
 *  keyed by {@link identityOf} (look them up the same way). Unknown classes and malformed entries are dropped. Empty/unset = no repo auto-adopts (default off). */
export function autoAdoptPolicy(env: Record<string, string | undefined> = process.env): Map<string, Set<AutoAdoptClass>> {
  const out = new Map<string, Set<AutoAdoptClass>>();
  const raw = readEnv("NANO_UNMANAGED_PR_AUTO_ADOPT", env) ?? "";
  for (const entry of raw.split(";")) {
    const [repoRaw, classesRaw] = entry.split("=");
    const repo = identityOf((repoRaw ?? "").trim());
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || classesRaw === undefined) continue;
    const set = out.get(repo) ?? new Set<AutoAdoptClass>();
    for (const c of classesRaw.split(",")) {
      const t = c.trim();
      if (t === "bot" || t === "orphaned" || t === "external") set.add(t);
    }
    if (set.size > 0) out.set(repo, set);
  }
  return out;
}

/** The adopt decision for one unmanaged PR under the repo policy: `null` = leave it for a human;
 *  otherwise the `autoMerge` to start the loop with (`undefined` = the repo/global default). Drafts are
 *  never auto-adopted. An `orphaned` PR auto-adopts ONLY with trusted provenance (`knownHistory` — this
 *  app tracked it before); a body-marker / branch-name heuristic alone is contributor-controlled, so
 *  such a PR stays listed for a manual Adopt. The major-bump safeguard keys on BOT IDENTITY, not the
 *  displayed class: a bot PR shown as `orphaned` (its earlier loop died) is still patch/minor
 *  auto-merge, majors converge-only. */
export function autoAdoptDecision(
  cls: PrClassification,
  pr: Pick<OpenPr, "title" | "labels" | "isDraft" | "author" | "authorIsBot">,
  allowed: ReadonlySet<AutoAdoptClass> | undefined,
  knownHistory: boolean,
): { autoMerge: boolean | undefined } | null {
  if (cls === "tracked" || !allowed || !allowed.has(cls) || pr.isDraft) return null;
  if (cls === "orphaned" && !knownHistory) return null;
  if (isBotAuthored(pr)) return { autoMerge: !isMajorBump(pr) };
  return { autoMerge: undefined };
}

// ── GitHub read (ONE call per repo) ──────────────────────────────────────────────────────────────

const OPEN_PRS_QUERY = withRateLimitCost(
  "query($o:String!,$r:String!,$after:String){repository(owner:$o,name:$r){pullRequests(states:OPEN,first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){" +
  "pageInfo{hasNextPage endCursor} nodes{number title url headRefName body createdAt isDraft mergeable author{__typename login} labels(first:20){nodes{name}} " +
  "commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}",
);

const rec = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : null;
const s = (o: Record<string, unknown> | null, k: string): string => {
  const v = o?.[k];
  return typeof v === "string" ? v : "";
};
const nodes = (o: Record<string, unknown> | null): Record<string, unknown>[] => {
  const n = o?.nodes;
  return Array.isArray(n) ? n.flatMap((x: unknown) => (rec(x) ? [rec(x) ?? {}] : [])) : [];
};

/** Parse the GraphQL open-PR payload. Throws on an unreadable shape (a scan must never read a broken
 *  response as "no open PRs" — that would silently clear the repo's rows). */
export function parseOpenPrsPayload(payload: unknown): OpenPr[] {
  return parseOpenPrsPage(payload).prs;
}

/** Parse one page of the open-PR listing, including its pagination cursor. A page claiming more
 *  results without a usable cursor throws (a truncated listing must never read as complete — the
 *  store replaces the repo's rows wholesale). */
export function parseOpenPrsPage(payload: unknown): { prs: OpenPr[]; nextCursor: string | null } {
  const repo = rec(rec(rec(payload)?.data)?.repository);
  const prs = rec(repo?.pullRequests);
  if (!prs || !Array.isArray(prs.nodes)) throw new Error("unexpected GitHub open-PR payload");
  const pageInfo = rec(prs.pageInfo);
  let nextCursor: string | null = null;
  if (pageInfo?.hasNextPage === true) {
    nextCursor = s(pageInfo, "endCursor");
    if (nextCursor === "") throw new Error("GitHub open-PR payload has more pages but no endCursor");
  }
  return { prs: parseNodes(prs), nextCursor };
}

function parseNodes(prs: Record<string, unknown>): OpenPr[] {
  return nodes(prs).flatMap((n) => {
    if (typeof n.number !== "number") return [];
    const author = rec(n.author);
    const commit = rec(nodes(rec(n.commits))[0]?.commit ?? null);
    const rollup = rec(commit?.statusCheckRollup ?? null);
    const mergeable = s(n, "mergeable");
    const ci = s(rollup, "state");
    return [{
      number: n.number,
      title: s(n, "title"),
      url: s(n, "url"),
      author: s(author, "login"),
      authorIsBot: s(author, "__typename") === "Bot",
      headRef: s(n, "headRefName"),
      body: s(n, "body"),
      labels: nodes(rec(n.labels)).map((l) => s(l, "name")).filter((x) => x !== ""),
      createdAt: s(n, "createdAt"),
      isDraft: n.isDraft === true,
      mergeable: mergeable === "" ? null : mergeable,
      ciState: ci === "" ? null : ci,
    }];
  });
}

/** Read a repo's open PRs over the ONE gh/token transport — a single GraphQL call. */
/** Upper bound on listing pages (100 PRs each). Exceeding it throws rather than truncating. */
export const MAX_OPEN_PR_PAGES = 50;

export async function fetchOpenPrs(repo: string): Promise<OpenPr[]> {
  return fetchAllOpenPrPages((after) => fetchOpenPrPage(repo, after));
}

/** Walk every page of the open-PR listing (exported for tests). Fails closed past {@link MAX_OPEN_PR_PAGES}. */
export async function fetchAllOpenPrPages(fetchPage: (after: string | null) => Promise<unknown>): Promise<OpenPr[]> {
  const all: OpenPr[] = [];
  let after: string | null = null;
  for (let i = 0; i < MAX_OPEN_PR_PAGES; i++) {
    const page = parseOpenPrsPage(await fetchPage(after));
    all.push(...page.prs);
    if (page.nextCursor === null) return all;
    after = page.nextCursor;
  }
  throw new Error(`open-PR listing exceeded ${MAX_OPEN_PR_PAGES} pages; refusing a truncated scan`);
}

const OPEN_PRS_TIMEOUT_MS = 60_000;

async function fetchOpenPrPage(repo: string, after: string | null): Promise<unknown> {
  const [owner, name] = repo.split("/");
  if (await useGh()) {
    const args = ["api", "graphql", "-f", `query=${OPEN_PRS_QUERY}`, "-f", `o=${owner}`, "-f", `r=${name}`];
    if (after !== null) args.push("-f", `after=${after}`);
    const out = await runGh(args, { site: "unmanaged-prs.fetch-open-pr-page", timeoutMs: OPEN_PRS_TIMEOUT_MS });
    const payload: unknown = JSON.parse(out);
    throwOnGraphqlErrors(payload);
    return payload;
  }
  const token = readEnv("GITHUB_TOKEN");
  if (!token) throw new Error("no GitHub transport: gh unavailable and GITHUB_TOKEN unset");
  const r = await githubFetch("https://api.github.com/graphql", { site: "unmanaged-prs.fetch-open-pr-page",
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: OPEN_PRS_QUERY, variables: { o: owner, r: name, after } }),
    // Same 60s deadline as the gh transport: a stalled request/body must fail the repo, never hold the
    // poll pass open (the signal also bounds the `r.json()` body read below).
    signal: AbortSignal.timeout(OPEN_PRS_TIMEOUT_MS),
  });
  if (!r.ok) throw await githubHttpErrorFrom(r);
  const payload: unknown = await r.json();
  throwOnGraphqlErrors(payload, r.headers);
  return payload;
}

// ── Store ────────────────────────────────────────────────────────────────────────────────────────

/** One `unmanaged_prs` row (db/migrations/168_unmanaged_prs.sql). */
export interface UnmanagedPrRow {
  pr_key: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  classification: string;
  head_ref: string;
  /** 1 when a draft, NULL otherwise (badge columns gate on non-empty — AGENTS.md). */
  draft: number | null;
  ci_state: string | null;
  mergeable: string | null;
  pr_created_at: string;
  age_days: number;
  scanned_at: string;
}

/** The minimal SQL seam (the urban `DataSource` gateway satisfies it). */
export interface SqlSource {
  query<T extends object>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string, params?: unknown[]): Promise<unknown>;
  /** Run `fn` in ONE transaction: every write commits together or (when `fn` throws) none does. */
  tx<T>(fn: (t: Pick<SqlSource, "query" | "exec">) => Promise<T>): Promise<T>;
}

const COLS = ["pr_key", "repo", "number", "title", "url", "author", "classification", "head_ref", "draft", "ci_state", "mergeable", "pr_created_at", "age_days", "scanned_at"] as const;

let rowWriteTail: Promise<unknown> = Promise.resolve();
/** Serialize every `unmanaged_prs` write that races adoption (the scan's replace vs. Adopt's delete), so
 *  a scan holding a stale tracked index can never re-insert a row an Adopt just removed. */
export function withUnmanagedRowLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = rowWriteTail.then(fn, fn);
  rowWriteTail = run.then(() => undefined, () => undefined);
  return run;
}

/** Replace every row of `repo` with `rows` (the scan's idempotent write: a re-scan converges to the
 *  same rows; a PR that closed or got adopted drops out). ATOMIC (issue #1234): the DELETE and every
 *  INSERT run in ONE transaction, so a failure mid-write (a bad row, a full disk, a crash) rolls back
 *  to the repo's PREVIOUS rows — never a half-written or emptied list that would silently hide
 *  unmanaged PRs until the next scan — and no reader ever observes the transient empty set. */
export async function replaceRepoRows(db: SqlSource, repo: string, rows: readonly UnmanagedPrRow[]): Promise<void> {
  // Through the process-wide serialTx queue (#1210): a raw `db.tx` here could nest a BEGIN inside
  // another handler's open transaction on the shared connection.
  await serialTx(db, async (t) => {
    await t.exec("DELETE FROM unmanaged_prs WHERE lower(repo) = lower(?)", [repo]);
    for (const row of rows) {
      await t.exec(`INSERT OR REPLACE INTO unmanaged_prs (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`, COLS.map((c) => row[c]));
    }
  });
}

export async function listUnmanagedRows(db: SqlSource): Promise<UnmanagedPrRow[]> {
  return db.query<UnmanagedPrRow>("SELECT * FROM unmanaged_prs ORDER BY pr_created_at ASC, pr_key ASC");
}

/** Drop the rows of `prKeys` (case-insensitive) in ONE statement — atomic, so Adopt dropping both
 *  the requested and the resolved tracked key variant can never leave one of them behind (#1234). */
export async function deleteUnmanagedRows(db: SqlSource, prKeys: readonly string[]): Promise<void> {
  const keys = [...new Set(prKeys.map(identityOf))];
  if (keys.length === 0) return;
  await withUnmanagedRowLock(() => db.exec(`DELETE FROM unmanaged_prs WHERE lower(pr_key) IN (${keys.map(() => "?").join(", ")})`, keys));
}

/** Delete every row whose repo is outside `watched` (case-insensitive); an empty set clears all rows.
 *  Caller holds the row lock. */
export async function pruneUnwatchedRows(db: SqlSource, watched: readonly string[]): Promise<void> {
  const keep = [...new Set(watched.map(identityOf))];
  if (keep.length === 0) {
    await db.exec("DELETE FROM unmanaged_prs", []);
    return;
  }
  await db.exec(`DELETE FROM unmanaged_prs WHERE lower(repo) NOT IN (${keep.map(() => "?").join(", ")})`, keep);
}

/** Narrow a stored classification to the surfaced (untracked) set. */
export function untrackedClass(v: string): "orphaned" | "bot" | "external" {
  return v === "orphaned" || v === "bot" ? v : "external";
}

export function toRow(repo: string, pr: OpenPr, cls: PrClassification, nowMs: number): UnmanagedPrRow {
  const created = Date.parse(pr.createdAt);
  return {
    pr_key: prKeyOf(repo, pr.number),
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author,
    classification: cls,
    head_ref: pr.headRef,
    draft: pr.isDraft ? 1 : null,
    ci_state: pr.ciState,
    mergeable: pr.mergeable,
    pr_created_at: pr.createdAt,
    age_days: Number.isFinite(created) ? Math.max(0, Math.floor((nowMs - created) / 86_400_000)) : 0,
    scanned_at: new Date(nowMs).toISOString(),
  };
}

// ── Scan ─────────────────────────────────────────────────────────────────────────────────────────

export type RepoScanStatus = {
  repo: string;
  scannedAt: string | null;
  error: string | null;
};

/** The latest scan outcome per repo (the API reports it so a failed read is never a silent zero). */
const scanStatus = new Map<string, RepoScanStatus>();
let lastScanMs = 0;
let scanInFlight: Promise<void> | null = null;
/** Whether the in-flight scan is discovery-only (`autoAdopt:false`): an auto-adopting caller must not
 *  join it (it would adopt nothing), and it never stamps `lastScanMs` (it must not push back the
 *  poller's auto-adopt pass by a whole interval — #1223 review). */
let scanInFlightDiscoveryOnly = false;

export function resetUnmanagedScanForTests(): void {
  scanStatus.clear();
  lastScanMs = 0;
  scanInFlight = null;
  scanInFlightDiscoveryOnly = false;
}

export function scanStatuses(repos: readonly string[]): RepoScanStatus[] {
  return repos.map((repo) => scanStatus.get(repo) ?? { repo, scannedAt: null, error: "not scanned yet" });
}

export function scanIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const ms = isoDurationToMs(readEnv("NANO_UNMANAGED_PR_SCAN_INTERVAL", env), "PT1H");
  return ms > 0 ? ms : 3_600_000;
}

export interface ScanDeps {
  db: SqlSource;
  /** The tracked index for one repo (from the `pull_requests` tracking view). */
  tracked: (repo: string) => Promise<TrackedIndex>;
  /** Start a loop (the canonical `submitPr` path in production). */
  adopt: (prKey: string, autoMerge: boolean | undefined) => Promise<unknown>;
  fetch?: (repo: string) => Promise<OpenPr[]>;
  repos?: readonly string[];
  policy?: Map<string, Set<AutoAdoptClass>>;
  now?: () => number;
  intervalMs?: number;
  /** Bypass the interval (an operator-requested refresh). */
  force?: boolean;
  /** Apply the auto-adopt policy (default true). `false` = discovery-only: a read-only refresh (the
   *  GET `?refresh=true`) must never start a workflow (#1223 review). */
  autoAdopt?: boolean;
  log?: (msg: string) => void;
}

/** Idempotent, rate-limited poller pass: at most once per interval, read each watched repo's open PRs
 *  (ONE GitHub call per repo), classify them, replace the repo's `unmanaged_prs` rows with the untracked
 *  ones, and auto-adopt those the repo's opt-in policy allows. A failed repo read keeps its earlier rows
 *  and records the error; one repo's failure never stops the others. Never throws. Concurrent callers
 *  share one in-flight scan. */
export async function scanUnmanagedPrs(deps: ScanDeps): Promise<void> {
  const discoveryOnly = deps.autoAdopt === false;
  // An auto-adopting caller waits out a discovery-only scan and then runs its own pass; any caller may
  // join an auto-adopting scan (it is a superset). Loop: another caller may start a scan meanwhile.
  while (scanInFlight) {
    if (discoveryOnly || !scanInFlightDiscoveryOnly) return scanInFlight;
    await scanInFlight.catch(() => {});
  }
  const now = deps.now ?? Date.now;
  if (!deps.force && lastScanMs !== 0 && now() - lastScanMs < (deps.intervalMs ?? scanIntervalMs())) return;
  const run = (async () => {
    if (!discoveryOnly) lastScanMs = now();
    const policy = deps.policy ?? autoAdoptPolicy();
    const fetcher = deps.fetch ?? fetchOpenPrs;
    const log = deps.log ?? ((m: string) => console.error(m));
    const repos = deps.repos ?? watchedRepos();
    // Drop rows of repos no longer watched (incl. an emptied setting) so the page/badge never offer
    // Adopt for a repo the scan has stopped reconciling.
    try {
      await withUnmanagedRowLock(() => pruneUnwatchedRows(deps.db, repos));
    } catch (err) {
      log(`[poller] unmanaged-prs prune: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const repo of repos) {
      try {
        const [prs, idx] = await Promise.all([fetcher(repo), deps.tracked(repo)]);
        const rows: UnmanagedPrRow[] = [];
        for (const pr of prs) {
          const cls = classifyOpenPr(repo, pr, idx);
          if (cls === "tracked") continue;
          const released = idx.released?.has(identityOf(prKeyOf(repo, pr.number))) === true;
          const decision = discoveryOnly || released ? null : autoAdoptDecision(cls, pr, policy.get(identityOf(repo)), idx.known.has(identityOf(prKeyOf(repo, pr.number))));
          if (decision) {
            try {
              await deps.adopt(prKeyOf(repo, pr.number), decision.autoMerge);
              continue;
            } catch (err) {
              log(`[poller] unmanaged-prs auto-adopt ${prKeyOf(repo, pr.number)}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          rows.push(toRow(repo, pr, cls, now()));
        }
        // Re-read the tracked index UNDER the row lock: a PR adopted while GitHub was being read is
        // managed now, so it must not be re-inserted from the stale pre-fetch index.
        await withUnmanagedRowLock(async () => {
          const fresh = await deps.tracked(repo);
          await replaceRepoRows(deps.db, repo, rows.filter((r) => !fresh.managed.has(identityOf(r.pr_key))));
        });
        scanStatus.set(repo, { repo, scannedAt: new Date(now()).toISOString(), error: null });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        scanStatus.set(repo, { repo, scannedAt: scanStatus.get(repo)?.scannedAt ?? null, error: msg });
        log(`[poller] unmanaged-prs scan ${repo}: ${msg}`);
      }
    }
  })();
  scanInFlight = run;
  scanInFlightDiscoveryOnly = discoveryOnly;
  try {
    await run;
  } finally {
    scanInFlight = null;
    scanInFlightDiscoveryOnly = false;
  }
}
