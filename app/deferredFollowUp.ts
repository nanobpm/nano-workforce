// Deferred-from-review follow-ups (issue #1359). Accepting a PR with residual findings files a
// follow-up issue; this module is the ONE place that shapes such an issue (label + backlink body),
// files it (creating the label on demand), recognises it again, and computes the release gate over
// the open ones. Every nwf-filed deferred follow-up (today: the closer-look round cap in
// app/autoAccept.ts) goes through `deferredFollowUpBody` / `fileDeferredFollowUp`.
import { readEnv } from "./contracts.ts";
import { runGh, useGh } from "./github.ts";
import { githubFetch, githubHttpErrorFrom } from "./githubTransient.ts";
import { parsePr } from "./prParse.ts";
import { serialSync } from "./serialTx.ts";

/** The label every deferred follow-up carries (created on demand in the target repo). */
export const DEFERRED_LABEL = "deferred-from-review";
export const DEFERRED_LABEL_COLOR = "d93f0b";
export const DEFERRED_LABEL_DESCRIPTION = "Residual review findings accepted on a merged PR — check before releasing";

/** Pure: the canonical body of a deferred follow-up. Line 1 is the backlink
 *  `Deferred from <PR URL> at <sha7>`, then the finding summary, then why it was deferred. `extra`
 *  (e.g. a hidden dedupe marker, verbatim findings) is appended after those sections. */
export function deferredFollowUpBody(args: { prUrl: string; head: string; summary: string; reason: string; extra?: string }): string {
  const sha7 = args.head.trim().slice(0, 7);
  const parts = [
    `Deferred from ${args.prUrl.trim()} at ${sha7}`,
    `## Finding summary\n\n${args.summary.trim() || "(no summary recorded)"}`,
    `## Why it was deferred\n\n${args.reason.trim() || "(no reason recorded)"}`,
  ];
  if (args.extra && args.extra.trim() !== "") parts.push(args.extra.trim());
  return `${parts.join("\n\n")}\n`;
}

/** Pure: the source PR backlink out of a deferred follow-up body (first matching line), else null. */
export function parseDeferredSource(body: string): { prUrl: string; repo: string; number: number; sha7: string } | null {
  // Authored forms: the canonical `Deferred from <URL> at <sha>` and the closer-look assessor's
  // `Deferred from the review of <URL> (head \`<sha>\`)` — both must feed the release gate.
  // The EARLIEST recognised header wins: a later line (e.g. a quoted canonical backlink inside an
  // assessor follow-up's findings) must never re-attribute the follow-up to another PR.
  const matches = [
    /^Deferred from (https:\/\/github\.com\/\S+) at ([0-9a-f]{7,40})\b/im.exec(body),
    /^Deferred from the review of (https:\/\/github\.com\/\S+?)\s+\(head `?([0-9a-f]{7,40})\b/im.exec(body),
    // Legacy round-cap form (pre-#1359 app/autoAccept.ts): the URL on the header line, the sha on a
    // later `Head sha:` line. Already-filed issues still carry it, so the gate must still see them.
    /^Residual review findings auto-accepted on (https:\/\/github\.com\/\S+)[^\n]*\n[\s\S]*?^Head sha:\s*`?([0-9a-f]{7,40})\b/im.exec(body),
  ].filter((x): x is RegExpExecArray => x !== null);
  if (matches.length === 0) return null;
  const m = matches.reduce((a, b) => (b.index < a.index ? b : a));
  // The PR grammar is parsePr's alone (app/prParse.ts): strip a query/fragment, then any trailing
  // sub-path (`/files`, `/commits/…`) until the canonical PR URL parses.
  let candidate = m[1].split(/[?#]/)[0].replace(/\/+$/, "");
  let pr = parsePr(candidate);
  while (pr === null && candidate.lastIndexOf("/") > "https://github.com/".length) {
    candidate = candidate.slice(0, candidate.lastIndexOf("/"));
    pr = parsePr(candidate);
  }
  if (pr === null) return null;
  return { prUrl: candidate, repo: pr.repo, number: pr.number, sha7: m[2].slice(0, 7) };
}

/** The GitHub surface filing needs (injectable for tests). */
export interface DeferredFilingGithub {
  /** Create the label if the repo lacks it; a no-op when it already exists. */
  ensureLabel(repo: string, label: { name: string; color: string; description: string }): Promise<void>;
  createIssue(repo: string, issue: { title: string; body: string; labels: string[] }): Promise<{ number: number; url: string }>;
}

/** File one deferred follow-up: ensure the label, then create the labelled issue. */
export async function fileDeferredFollowUp(
  github: DeferredFilingGithub,
  repo: string,
  issue: { title: string; prUrl: string; head: string; summary: string; reason: string; extra?: string },
): Promise<{ number: number; url: string }> {
  await github.ensureLabel(repo, { name: DEFERRED_LABEL, color: DEFERRED_LABEL_COLOR, description: DEFERRED_LABEL_DESCRIPTION });
  const made = await github.createIssue(repo, { title: issue.title, body: deferredFollowUpBody(issue), labels: [DEFERRED_LABEL] });
  return { number: made.number, url: made.url || `https://github.com/${repo}/issues/${made.number}` };
}

// ── Release gate ─────────────────────────────────────────────────────────────────────────────────

/** What the gate does with open deferred follow-ups: block on a release-approval human task
 *  (`approval`, the default) or list them under "Known limitations" in the release notes (`notes`). */
export type ReleaseGateMode = "approval" | "notes";

/** Pure: the per-repo mode from `NANO_RELEASE_GATE_MODES` (`owner/repo=notes,owner/other=approval`).
 *  Unlisted repos, and unknown values, get the default `approval`. Repo match is case-insensitive. */
export function releaseGateMode(repo: string, raw: string | undefined = readEnv("NANO_RELEASE_GATE_MODES")): ReleaseGateMode {
  for (const entry of (raw ?? "").split(",")) {
    const [k, v] = entry.split("=").map((s) => s.trim());
    if (k && k.toLowerCase() === repo.trim().toLowerCase() && v === "notes") return "notes";
  }
  return "approval";
}

/** An open deferred follow-up as listed from GitHub. */
export interface DeferredIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  createdAt: string;
}

/** One gate item: a deferred follow-up whose source PR merged since the last release. */
export interface DeferredGateItem {
  number: number;
  url: string;
  title: string;
  sourcePr: string;
  sha7: string;
  mergedAt: string;
  createdAt: string;
}

/** A source PR's merge, resolved against the last release tag. `inLastRelease` is whether the merge
 *  commit is reachable from the last release TAG's commit (never a publication time: a tag cut
 *  before a merge but published after it must not hide that merge). */
export interface SourceMerge {
  mergedAt: string;
  inLastRelease: boolean;
}

/** Pure: the gate items — open deferred follow-ups whose source PR merged and is NOT contained in
 *  the last release tag (every merged one when the repo has no release yet). An unmerged source PR
 *  has not shipped, and a body with no backlink cannot be attributed, so neither blocks (the
 *  Deferred view still lists them). */
export function releaseGateItems(issues: DeferredIssue[], mergeOf: (source: { repo: string; number: number }) => SourceMerge | null): DeferredGateItem[] {
  const out: DeferredGateItem[] = [];
  for (const issue of issues) {
    const src = parseDeferredSource(issue.body);
    if (!src) continue;
    const merge = mergeOf(src);
    if (!merge || merge.inLastRelease) continue;
    const mergedAt = merge.mergedAt;
    out.push({ number: issue.number, url: issue.url, title: issue.title, sourcePr: src.prUrl, sha7: src.sha7, mergedAt, createdAt: issue.createdAt });
  }
  return out.sort((a, b) => a.number - b.number);
}

/** Pure: the "Known limitations" release-notes section for the gate items ("" when none). */
export function knownLimitationsSection(items: DeferredGateItem[]): string {
  if (items.length === 0) return "";
  const lines = items.map((i) => `- ${i.title} (${i.url}, deferred from ${i.sourcePr} at ${i.sha7})`);
  return `## Known limitations\n\n${lines.join("\n")}\n`;
}

/** Pure: the human-task listing — one line per item, to be triaged fixed / waived (reason) / carried forward. */
export function releaseGateListing(items: DeferredGateItem[]): string {
  return items.map((i) => `#${i.number} ${i.title} — ${i.url} (from ${i.sourcePr} at ${i.sha7}, merged ${i.mergedAt})`).join("\n");
}

/** Pure: a compare `<tag>...<sha>` status meaning `sha` is already in the tag ("behind"/"identical").
 *  Any other status ("ahead", "diverged", unknown) counts as NOT released — fail closed so the gate lists it. */
export function isTagContainsStatus(status: string): boolean {
  return status === "behind" || status === "identical";
}

// ── Production GitHub transport ──────────────────────────────────────────────────────────────────

/** The GitHub reads the release gate needs (injectable for tests). */
export interface ReleaseGateGithub {
  /** Open issues labelled `deferred-from-review` (all pages). */
  listOpenDeferred(repo: string): Promise<DeferredIssue[]>;
  /** The latest published release's tag, or null when the repo has never released. */
  latestRelease(repo: string): Promise<{ tag: string } | null>;
  /** A PR's merge time and merge commit, or null when it is not merged. */
  prMerge(repo: string, number: number): Promise<{ mergedAt: string; mergeCommitSha: string } | null>;
  /** Is `sha` contained in (reachable from) the commit `tag` points at? */
  tagContains(repo: string, tag: string, sha: string): Promise<boolean>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Thrown by the transport on a 404 so callers can tell "absent" from a failure. */
export class GithubNotFoundError extends Error {}

/** The one deadline for a deferred-follow-up GitHub call, on BOTH transports. */
export const DEFERRED_API_TIMEOUT_MS = 60_000;

async function ghApi(token: string, method: string, path: string, body?: Record<string, unknown>): Promise<unknown> {
  if (await useGh()) {
    const args = ["api", "-X", method, path];
    for (const [k, v] of Object.entries(body ?? {})) {
      if (Array.isArray(v)) for (const item of v) args.push("-f", `${k}[]=${String(item)}`);
      else args.push("-f", `${k}=${String(v)}`);
    }
    try {
      const out = await runGh(args, { site: "deferred-followup.api", timeoutMs: DEFERRED_API_TIMEOUT_MS });
      return out.trim() === "" ? null : JSON.parse(out);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/HTTP 404|Not Found/i.test(msg)) throw new GithubNotFoundError(msg);
      throw err;
    }
  }
  if (!token) throw new Error("deferred follow-ups: no GitHub transport (no gh CLI and no GITHUB_TOKEN)");
  const r = await githubFetch(`https://api.github.com/${path}`, {
    site: "deferred-followup.api",
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    // Bound the whole exchange (headers AND body) like the gh transport's 60s timeout, so a stalled
    // response can never wedge release collection or hold auto-accept's per-PR lock.
    signal: AbortSignal.timeout(DEFERRED_API_TIMEOUT_MS),
  });
  if (r.status === 404) throw new GithubNotFoundError(`GitHub ${method} ${path} → 404`);
  if (!r.ok) {
    throw await githubHttpErrorFrom(r);
  }
  return r.status === 204 ? null : await r.json();
}

/** Ensure a label exists without relying on the create-failure text (the gh transport reports a
 *  duplicate only as `Validation Failed (HTTP 422)`): look it up first, create it when absent, and on
 *  a failed create re-check — a concurrent caller may have created it in between. */
export async function ensureLabelVia(
  api: { exists(): Promise<boolean>; create(): Promise<void> },
): Promise<void> {
  if (await api.exists()) return;
  try {
    await api.create();
  } catch (err) {
    if (await api.exists()) return;
    throw err;
  }
}

/** Add labels to an existing issue (idempotent on GitHub's side). */
export interface DeferredLabelling {
  addLabels(repo: string, number: number, labels: string[]): Promise<void>;
}

export function defaultDeferredGithub(token: string): DeferredFilingGithub & ReleaseGateGithub & DeferredLabelling {
  return {
    async ensureLabel(repo, label) {
      await ensureLabelVia({
        async exists() {
          try {
            await ghApi(token, "GET", `repos/${repo}/labels/${encodeURIComponent(label.name)}`);
            return true;
          } catch (err) {
            if (err instanceof GithubNotFoundError) return false;
            throw err;
          }
        },
        async create() {
          await ghApi(token, "POST", `repos/${repo}/labels`, { name: label.name, color: label.color, description: label.description });
        },
      });
    },
    async createIssue(repo, issue) {
      const res = await ghApi(token, "POST", `repos/${repo}/issues`, { title: issue.title, body: issue.body, labels: issue.labels });
      if (!isRecord(res) || typeof res.number !== "number") throw new Error(`GitHub create issue on ${repo} returned no issue`);
      return { number: res.number, url: typeof res.html_url === "string" ? res.html_url : "" };
    },
    async addLabels(repo, number, labels) {
      await ghApi(token, "POST", `repos/${repo}/issues/${number}/labels`, { labels });
    },
    async listOpenDeferred(repo) {
      const out: DeferredIssue[] = [];
      for (let page = 1; page <= 20; page++) {
        const res = await ghApi(token, "GET", `repos/${repo}/issues?state=open&labels=${encodeURIComponent(DEFERRED_LABEL)}&per_page=100&page=${page}`);
        if (!Array.isArray(res)) throw new Error(`GitHub issues list for ${repo} returned a non-array`);
        for (const r of res) {
          if (!isRecord(r) || typeof r.number !== "number" || isRecord(r.pull_request)) continue;
          out.push({
            number: r.number,
            url: typeof r.html_url === "string" ? r.html_url : `https://github.com/${repo}/issues/${r.number}`,
            title: typeof r.title === "string" ? r.title : "",
            body: typeof r.body === "string" ? r.body : "",
            createdAt: typeof r.created_at === "string" ? r.created_at : "",
          });
        }
        if (res.length < 100) return out;
      }
      throw new Error(`deferred follow-ups on ${repo}: more than 2000 open issues — refusing a partial list`);
    },
    async latestRelease(repo) {
      try {
        const res = await ghApi(token, "GET", `repos/${repo}/releases/latest`);
        if (!isRecord(res) || typeof res.tag_name !== "string") return null;
        return { tag: res.tag_name };
      } catch (err) {
        if (err instanceof GithubNotFoundError) return null;
        throw err;
      }
    },
    async prMerge(repo, number) {
      const res = await ghApi(token, "GET", `repos/${repo}/pulls/${number}`);
      if (!isRecord(res) || typeof res.merged_at !== "string") return null;
      if (typeof res.merge_commit_sha !== "string" || res.merge_commit_sha === "") {
        throw new Error(`GitHub PR ${repo}#${number} is merged but has no merge_commit_sha`);
      }
      return { mergedAt: res.merged_at, mergeCommitSha: res.merge_commit_sha };
    },
    async tagContains(repo, tag, sha) {
      const res = await ghApi(token, "GET", `repos/${repo}/compare/${encodeURIComponent(tag)}...${encodeURIComponent(sha)}`);
      if (!isRecord(res) || typeof res.status !== "string") throw new Error(`GitHub compare ${tag}...${sha} on ${repo} returned no status`);
      return isTagContainsStatus(res.status);
    },
  };
}

// ── Read model (the Deferred view) ───────────────────────────────────────────────────────────────

/** Minimal sync DB surface (`data.source().db`). */
export interface DeferredSyncDb {
  run(sql: string, params?: unknown[]): unknown;
}

/** The next write revision: every read-model write stamps `rev` with it. */
const NEXT_REV = "(SELECT COALESCE(MAX(rev), 0) + 1 FROM deferred_followups)";

/** The read model's current write revision — snapshot it BEFORE reading GitHub and pass it to
 *  {@link syncDeferredFollowUps}: rows written after it (e.g. a filing made while the list was in
 *  flight) are protected, rows written at or before it (including a preceding sync, even in the same
 *  millisecond) are refreshed. A counter, not a timestamp, so equal clocks can't tie. */
export function deferredRevision(db: { all<T>(sql: string, params?: unknown[]): T[] }): number {
  return db.all<{ r: number }>("SELECT COALESCE(MAX(rev), 0) AS r FROM deferred_followups")[0]?.r ?? 0;
}

/** The ONE canonical `deferred_followups.issue_key`: repo lowercased (GitHub repo names are
 *  case-insensitive), so `Owner/Repo#5` and `owner/repo#5` share one row. */
export function deferredIssueKey(repo: string, number: number): string {
  return `${repo.trim().toLowerCase()}#${number}`;
}

/** Upsert one deferred follow-up into the `deferred_followups` read model (open). By default a null
 *  source keeps the stored attribution (a filer that doesn't know it never erases it); an
 *  `authoritative` refresh (GitHub's own issue body) replaces it, clearing a removed backlink. Only an
 *  authoritative write (GitHub says the issue is open) reopens a closed row; a plain re-record (e.g. an
 *  auto-accept retry) keeps the stored state, so it can't resurrect an issue GitHub has closed. With
 *  `asOf` (the {@link deferredRevision} taken before the source snapshot was READ), a stored row written after it is left untouched,
 *  so a stale snapshot can never reopen or overwrite a row a newer sync already wrote. */
/** The ONE canonical `filed_at` form (issue #1408): a UTC millisecond ISO string, so the SQL
 *  `filed_at` comparison orders by instant whatever precision/offset the source clock used (GitHub's
 *  `createdAt` has no milliseconds, the local clock does). An unparseable stamp yields `null`. */
export function canonicalTimestamp(at: string | undefined | null): string | null {
  if (!at) return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function recordDeferredFollowUp(
  db: DeferredSyncDb,
  row: { repo: string; number: number; url: string; title: string; sourcePrUrl: string | null; sourceSha7: string | null; filedAt?: string },
  opts: { authoritative?: boolean; asOf?: number } = {},
): void {
  const now = new Date().toISOString();
  const filedAt = canonicalTimestamp(row.filedAt);
  const authoritativeStamp = Boolean(opts.authoritative && filedAt);
  const src = (col: string) => (opts.authoritative ? `excluded.${col}` : `COALESCE(excluded.${col}, deferred_followups.${col})`);
  db.run(
    "INSERT INTO deferred_followups (issue_key, repo, issue_number, issue_url, title, source_pr_url, source_sha7, state, filed_at, filed_at_authoritative, updated_at, rev) " +
      `VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ${authoritativeStamp ? "1" : "NULL"}, ?, ${NEXT_REV}) ON CONFLICT(issue_key) DO UPDATE SET title = excluded.title, ` +
      `source_pr_url = ${src("source_pr_url")}, ` +
      `source_sha7 = ${src("source_sha7")}, state = ${opts.authoritative ? "'open'" : "deferred_followups.state"}, ` +
      // One clock source (issue #1408): GitHub's own createdAt (an authoritative refresh) wins outright
      // and is marked authoritative; a non-authoritative write never replaces an authoritative stamp
      // (a host clock behind GitHub can't age it backwards); among provisional stamps the earliest wins.
      (authoritativeStamp
        ? "filed_at = excluded.filed_at, filed_at_authoritative = 1, "
        : "filed_at = CASE WHEN deferred_followups.filed_at_authoritative IS NULL AND excluded.filed_at < deferred_followups.filed_at " +
          "THEN excluded.filed_at ELSE deferred_followups.filed_at END, ") +
      `updated_at = excluded.updated_at, rev = excluded.rev${opts.asOf !== undefined ? " WHERE deferred_followups.rev <= ?" : ""}`,
    [
      deferredIssueKey(row.repo, row.number), row.repo, row.number, row.url, row.title, row.sourcePrUrl, row.sourceSha7, filedAt ?? now, now,
      ...(opts.asOf !== undefined ? [opts.asOf] : []),
    ],
  );
}

/** Reconcile a repo's read model against GitHub's full open list: upsert every open one (including
 *  hand-labelled ones), and mark rows no longer open as closed. `asOfRev` is the {@link deferredRevision}
 *  taken before the list was READ: only rows last written at or before it are closed, so a follow-up a filer records while the list is in
 *  flight (absent from that snapshot) is never closed by a stale list, and only rows last written
 *  at or before it are reopened/overwritten, so a stale list never reopens a row a newer sync closed. */
export function syncDeferredFollowUps(db: DeferredSyncDb, repo: string, open: DeferredIssue[], asOfRev?: number): void {
  for (const i of open) {
    const src = parseDeferredSource(i.body);
    recordDeferredFollowUp(
      db,
      { repo, number: i.number, url: i.url, title: i.title, sourcePrUrl: src?.prUrl ?? null, sourceSha7: src?.sha7 ?? null, filedAt: i.createdAt },
      { authoritative: true, asOf: asOfRev },
    );
  }
  const keep = open.map((i) => deferredIssueKey(repo, i.number));
  const now = new Date().toISOString();
  db.run(
    `UPDATE deferred_followups SET state = 'closed', updated_at = ?, rev = ${NEXT_REV} WHERE repo = ? COLLATE NOCASE AND state = 'open'${
      asOfRev !== undefined ? " AND rev <= ?" : ""
    }${keep.length ? ` AND issue_key NOT IN (${keep.map(() => "?").join(", ")})` : ""}`,
    [now, repo, ...(asOfRev !== undefined ? [asOfRev] : []), ...keep],
  );
}

/** {@link DeferredSyncDb} plus the read an observed-closed path needs for its {@link deferredRevision}. */
export interface DeferredObserverDb extends DeferredSyncDb {
  all<T>(sql: string, params?: unknown[]): T[];
}

/** Mark one follow-up's row closed because nwf itself closed (or observed closed) its issue — no
 *  GitHub call. A no-op when the issue has no row. Always bumps `rev`, even on an already-closed row, so an in-flight listing taken before
 *  it can never reopen it; the next periodic refresh reopens it if GitHub says it is open again.
 *  An OBSERVED close must pass `asOfRev` (the {@link deferredRevision} taken before the issue was READ):
 *  a row a newer sync wrote meanwhile (a reopen) is left untouched. */
export function markDeferredClosed(db: DeferredSyncDb, repo: string, number: number, asOfRev?: number): void {
  db.run(`UPDATE deferred_followups SET state = 'closed', updated_at = ?, rev = ${NEXT_REV} WHERE issue_key = ?${asOfRev !== undefined ? " AND rev <= ?" : ""}`, [
    new Date().toISOString(),
    deferredIssueKey(repo, number),
    ...(asOfRev !== undefined ? [asOfRev] : []),
  ]);
}

/** Issue #2028: {@link markDeferredClosed} queued through the process-wide `serialSync` queue, so it
 *  never joins (and is rolled back with) a suspended `serialTx`. The ONE hook for an issue nwf ITSELF just
 *  closed; an issue merely READ as closed goes through {@link deferredClosedObserver}. No GitHub call. */
export function noteDeferredClosed(db: DeferredSyncDb, repo: string, number: number): Promise<void> {
  return serialSync(() => markDeferredClosed(db, repo, number));
}

/** Issue #2028: the hook for a path that READS an issue's state. Await it BEFORE the read, then call the
 *  returned function when the read says closed: the row closes unless a refresh wrote it since (a reopen
 *  is newer than this read). Taking the revision here means an observed close cannot be written without
 *  it. With no `db` (pure unit tests) the returned function does nothing. */
export async function deferredClosedObserver(db: DeferredObserverDb | undefined): Promise<(repo: string, number: number) => Promise<void>> {
  if (!db) return async () => {};
  const asOfRev = await serialSync(() => deferredRevision(db));
  return (repo, number) => serialSync(() => markDeferredClosed(db, repo, number, asOfRev));
}
