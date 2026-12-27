// nano-workforce — merge-conflict hot-spot tracking (issue #1498).
//
// Rebase conflicts should drive refactoring, not merge serialisation (issue #1496). This module is
// the ONE implementation of:
//   • recording a merge-loop conflict episode with its conflicting files (per repo, timestamped),
//   • ranking files by conflicts over the last 7 days with the PRs they delayed (the Velocity page's
//     `conflict_hotspots__read_model` view and `GET /conflict-hotspots` → `nwf hotspots`),
//   • filing ONE deduplicated "split this file" refactor issue per hot file once it crosses
//     `NANO_CONFLICT_HOTSPOT_THRESHOLD` conflicts in the window.
//
// The poller's merge pass calls {@link recordConflictObservation} when GitHub reports a PR DIRTY; an
// episode is keyed by (repo, PR, head), so the same conflicting head seen on every pass is recorded
// once, and a rebase that conflicts again (a new head) is a new episode.
import { createHash } from "node:crypto";
import type { ConflictHotspot } from "../nano-generated/api-io.d.ts";
import { readEnvOr } from "./contracts.ts";
import { sameGithubLogin } from "./github.ts";
import { serialSync, serialTx } from "./serialTx.ts";

/** The slice of the app's DataLayer this module uses (structural, so tests can back it with SQLite). */
export interface HotspotStore {
  source(): { db: { all<T>(sql: string, params?: unknown[]): T[] } };
  open(): HotspotWriter & { tx<T>(fn: (t: HotspotWriter) => Promise<T>): Promise<T> };
}

interface HotspotWriter {
  exec(sql: string, params?: unknown[]): Promise<{ changed: number }>;
}

/** The ranking window: conflicts per file over the last 7 days (the read-model view uses the same). */
export const HOTSPOT_WINDOW_DAYS = 7;
const WINDOW_MS = HOTSPOT_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** Files a PR conflicts on against its base; `null` when they could not be determined. */
/** Files PR `prNumber` at exactly `headSha` conflicts on against its base; `null` when they could not
 * be determined (including when `headSha` itself could not be fetched/verified). */
export type ConflictFilesReader = (repo: string, prNumber: number, baseRef: string, headSha: string) => Promise<string[] | null>;

export interface ConflictObservation {
  repo: string;
  prNumber: number;
  headSha: string;
  /** The PR's base branch, or a resolver called only on a first observation of the head (so repeat
   * observations of an already-recorded head make no metadata request). */
  baseRef: string | null | (() => Promise<string | null>);
}

/** One ranked file — the wire shape `GET /conflict-hotspots` returns. */
export type Hotspot = ConflictHotspot;

/** Parse the threshold env value: a non-negative integer, `0` disables filing; malformed → 5. */
export function parseHotspotThreshold(raw: string): number {
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return 5;
  return Number(t);
}

export function hotspotThreshold(): number {
  return parseHotspotThreshold(readEnvOr("NANO_CONFLICT_HOTSPOT_THRESHOLD", "5"));
}

/** In-flight de-dupe so two overlapping passes never fetch the same head twice. */
const inFlight = new Set<string>();

/** Record one conflict episode (idempotent per repo + PR + head). Reads the conflicting files only the
 * first time the head is seen. Returns `true` when a new episode was recorded. Never throws. */
export async function recordConflictObservation(
  data: HotspotStore,
  obs: ConflictObservation,
  readFiles: ConflictFilesReader,
  nowIso: string = new Date().toISOString(),
): Promise<boolean> {
  const key = `${obs.repo}#${obs.prNumber}@${obs.headSha}`;
  if (!obs.headSha || inFlight.has(key)) return false;
  try {
    const seen = data
      .source()
      .db.all<{ n: number }>("SELECT 1 AS n FROM merge_conflicts WHERE repo = ? AND pr_number = ? AND head_sha = ?", [
        obs.repo,
        obs.prNumber,
        obs.headSha,
      ]);
    if (seen.length > 0) return false;
    inFlight.add(key);
    const baseRef = typeof obs.baseRef === "function" ? await obs.baseRef().catch(() => null) : obs.baseRef;
    const files = baseRef ? await readFiles(obs.repo, obs.prNumber, baseRef, obs.headSha).catch(() => null) : null;
    const list = files ?? [];
    // The episode row is the dedupe marker: write it and its file rows in ONE transaction, so a failed
    // file insert rolls the marker back and a later observation retries instead of an incomplete record.
    const inserted = await serialTx(data.open(), async (t) => {
      const res = await t.exec(
        "INSERT OR IGNORE INTO merge_conflicts (repo, pr_number, head_sha, base_ref, file_count, observed_at) VALUES (?, ?, ?, ?, ?, ?)",
        [obs.repo, obs.prNumber, obs.headSha, baseRef, list.length, nowIso],
      );
      if (res.changed !== 1) return false;
      for (const file of list) {
        await t.exec(
          "INSERT OR IGNORE INTO merge_conflict_files (repo, pr_number, head_sha, file, observed_at) VALUES (?, ?, ?, ?, ?)",
          [obs.repo, obs.prNumber, obs.headSha, file, nowIso],
        );
      }
      return true;
    });
    if (!inserted) return false;
    console.log(`[hotspots] ${obs.repo}#${obs.prNumber} conflict recorded (${list.length} file(s)${files === null ? ", files unknown" : ""})`);
    return true;
  } catch (err) {
    console.warn(`[hotspots] record ${key} failed: ${err}`);
    return false;
  } finally {
    inFlight.delete(key);
  }
}

interface HotspotRow {
  repo: string;
  file: string;
  conflicts: number;
  prs: string | null;
  last_conflict_at: string;
  split_issue_url: string | null;
}

/** Files ranked by conflicts within the window ending at `nowMs` (most first; ties by recency, then
 * path). Optional `repo` filter and `limit`. */
export function rankHotspots(data: HotspotStore, opts: { nowMs: number; repo?: string | null; limit?: number }): Hotspot[] {
  const since = new Date(opts.nowMs - WINDOW_MS).toISOString();
  const params: unknown[] = [since];
  let where = "f.observed_at >= ?";
  if (opts.repo) {
    where += " AND f.repo = ?";
    params.push(opts.repo);
  }
  const rows = data.source().db.all<HotspotRow>(
    `SELECT f.repo, f.file, COUNT(*) AS conflicts, GROUP_CONCAT(DISTINCT f.pr_number) AS prs,
            MAX(f.observed_at) AS last_conflict_at, i.issue_url AS split_issue_url
       FROM merge_conflict_files f
       LEFT JOIN conflict_hotspot_issues i ON i.repo = f.repo AND i.file = f.file
      WHERE ${where}
      GROUP BY f.repo, f.file
      ORDER BY conflicts DESC, last_conflict_at DESC, f.repo, f.file`,
    params,
  );
  const ranked = rows.map((r) => ({
    repo: r.repo,
    file: r.file,
    conflicts: Number(r.conflicts),
    prs: (r.prs ?? "")
      .split(",")
      .filter((p) => p !== "")
      .map(Number)
      .sort((a, b) => a - b),
    lastConflictAt: r.last_conflict_at,
    splitIssueUrl: r.split_issue_url,
  }));
  return opts.limit !== undefined ? ranked.slice(0, opts.limit) : ranked;
}

/** Pure: the split issue's title and body for a hot file, with the evidence attached. */
/** GitHub's issue-title limit; a longer title makes the create fail on every pass. */
export const GITHUB_TITLE_MAX = 256;
/** Cap on the delayed-PR list so the body stays well under GitHub's 65536-char body limit. */
export const HOTSPOT_ISSUE_MAX_PRS = 200;

export function splitIssueText(h: Hotspot, threshold: number): { title: string; body: string } {
  const titleOf = (f: string) => `refactor: split ${f} along its natural seams (merge-conflict hot spot)`;
  const room = GITHUB_TITLE_MAX - titleOf("").length;
  // Keep the path's tail (the file name is the informative end); the full path stays in the body.
  const title = titleOf(h.file.length <= room ? h.file : `…${h.file.slice(h.file.length - (room - 1))}`);
  const shown = h.prs.slice(0, HOTSPOT_ISSUE_MAX_PRS);
  const more = h.prs.length - shown.length;
  const prList = [...shown.map((n) => `- #${n}`), ...(more > 0 ? [`- …and ${more} more`] : [])].join("\n");
  const body = [
    `\`${h.file}\` caused **${h.conflicts}** merge-loop rebase conflicts in the last ${HOTSPOT_WINDOW_DAYS} days (threshold: ${threshold}).`,
    "",
    "Rebase conflicts should drive refactoring, not merge serialisation: every conflict on this file delays a PR and costs a rebase round. Split the file along its natural seams (cohesive groups of functions, types or sections) so parallel changes stop colliding on it.",
    "",
    "**PRs delayed by a conflict on this file:**",
    prList || "- (none recorded)",
    "",
    `Last conflict: ${h.lastConflictAt}`,
    "",
    "_Filed automatically by the merge-conflict hot-spot tracker (issue nanobpm/nano-workforce#1498). It is filed once per file._",
    "",
    hotspotIssueMarker(h.repo, h.file),
  ].join("\n");
  return { title, body };
}

/** The deterministic, hidden marker every split issue carries: the ONE key a stale claim is reconciled
 * against on GitHub, so a crash between the create and the ledger write never files a duplicate. */
export function hotspotIssueMarker(repo: string, file: string): string {
  // Fixed length (PR #1506 review): the marker is a GitHub search term, capped at 256 chars, so it is a
  // SHA-256 of the unambiguous (length-prefixed) key, never the raw path — any path length stays
  // searchable, distinct (repo, file) pairs get distinct markers, and hex can never close the comment.
  const digest = createHash("sha256").update(`${repo.length}:${repo}\u0000${file}`).digest("hex");
  return `<!-- nwf-conflict-hotspot: ${digest} -->`;
}

/** Look up EVERY issue carrying a marker, with its author: `[]` = confirmed none; throws = unknown. */
export type IssueFinder = (repo: string, marker: string) => Promise<Array<{ number: number; url: string; author: string | null }>>;

/** The login of the account the filer creates issues as; throws when unknown. */
export type FilerLogin = () => Promise<string>;

export type IssueCreator = (repo: string, title: string, body: string) => Promise<{ number: number; url: string }>;

/** File ONE refactor issue per file that crossed the threshold in the window and has none yet.
 * Deduplicated by the `conflict_hotspot_issues` ledger, claimed before the GitHub write. A claim left
 * without a URL (a failed or interrupted create — the write may or may not have reached GitHub) is
 * never blindly released: once stale it is reconciled against GitHub by the issue's deterministic
 * marker, adopting the issue if it exists and releasing the claim only when GitHub confirms none.
 * Runs as its own idempotent poller pass. Returns the files filed. Never throws. */
export async function fileHotspotIssues(
  data: HotspotStore,
  createIssue: IssueCreator,
  findIssue: IssueFinder,
  opts: { nowMs: number; threshold?: number; filerLogin: FilerLogin },
): Promise<string[]> {
  const threshold = opts.threshold ?? hotspotThreshold();
  if (threshold <= 0) return [];
  const filed: string[] = [];
  await reconcileStaleClaims(data, findIssue, opts.nowMs);
  // Rank through the same process-wide queue as `recordConflictObservation`'s transaction, so the read
  // never sees a concurrent recording's uncommitted (possibly rolled-back) file rows. Candidates are
  // filtered locally FIRST — above threshold and with no ledger row at all (filed OR claimed) — so a pass
  // with nothing to file never pays for an identity lookup (PR #1506 review).
  const candidates = await serialSync(() => {
    const claimed = new Set(
      data
        .source()
        .db.all<{ repo: string; file: string }>("SELECT repo, file FROM conflict_hotspot_issues", [])
        .map((r) => `${r.repo}\u0000${r.file}`),
    );
    return rankHotspots(data, { nowMs: opts.nowMs }).filter(
      (h) => h.conflicts >= threshold && h.splitIssueUrl === null && !claimed.has(`${h.repo}\u0000${h.file}`),
    );
  });
  if (candidates.length === 0) return filed;
  // The claim records WHO files (PR #1506 review), so a later reconcile — possibly under another filing
  // account — adopts only this account's issue. An unknown identity files nothing this pass. Resolved
  // only once a new claim is actually needed.
  let filer: string;
  try {
    filer = await opts.filerLogin();
  } catch (err) {
    console.warn(`[hotspots] filing deferred (filer login unknown): ${err}`);
    return [];
  }
  const ranked = candidates;
  for (const h of ranked) {
    if (h.conflicts < threshold) break; // ranked descending
    if (h.splitIssueUrl !== null) continue;
    const at = new Date(opts.nowMs).toISOString();
    try {
      const claim = await ledgerWrite(
        data,
        "INSERT OR IGNORE INTO conflict_hotspot_issues (repo, file, issue_number, issue_url, conflicts, filer, filed_at) VALUES (?, ?, NULL, NULL, ?, ?, ?)",
        [h.repo, h.file, h.conflicts, filer, at],
      );
      if (claim.changed !== 1) continue; // already filed (or being filed / awaiting reconciliation)
      const { title, body } = splitIssueText(h, threshold);
      let created: { number: number; url: string };
      try {
        created = await createIssue(h.repo, title, body);
      } catch (err) {
        // Keep the claim: the write may have landed. The stale-claim reconcile decides later.
        console.warn(`[hotspots] filing split issue for ${h.repo}:${h.file} failed (claim kept for reconcile): ${err}`);
        continue;
      }
      await ledgerWrite(data, "UPDATE conflict_hotspot_issues SET issue_number = ?, issue_url = ? WHERE repo = ? AND file = ?", [
        created.number,
        created.url,
        h.repo,
        h.file,
      ]);
      console.log(`[hotspots] filed split issue ${created.url} for ${h.repo}:${h.file} (${h.conflicts} conflicts)`);
      filed.push(`${h.repo}:${h.file}`);
    } catch (err) {
      console.warn(`[hotspots] ${h.repo}:${h.file}: ${err}`);
    }
  }
  return filed;
}

/** The ONE way the issue ledger is mutated: each write is its own committed transaction queued on the
 * process-wide `serialTx`, so it can never join (and be rolled back with) another handler's open
 * transaction on the shared connection. Network I/O always happens between writes, never inside one. */
function ledgerWrite(data: HotspotStore, sql: string, params: unknown[]): Promise<{ changed: number }> {
  return serialTx(data.open(), (t) => t.exec(sql, params));
}

/** How long a URL-less claim must age before it is reconciled (lets the search index catch up). */
export const STALE_CLAIM_MS = 60 * 60 * 1000;

async function reconcileStaleClaims(data: HotspotStore, findIssue: IssueFinder, nowMs: number): Promise<void> {
  let stale: Array<{ repo: string; file: string; filer: string | null }>;
  try {
    stale = data
      .source()
      .db.all<{ repo: string; file: string; filer: string | null }>(
        "SELECT repo, file, filer FROM conflict_hotspot_issues WHERE issue_url IS NULL AND filed_at < ?",
        [new Date(nowMs - STALE_CLAIM_MS).toISOString()],
      );
  } catch (err) {
    console.warn(`[hotspots] stale-claim scan failed: ${err}`);
    return;
  }
  // Provenance (PR #1506 review): the marker is a deterministic hash anyone who can open an issue can
  // compute, so only an issue authored by the account that made THE CLAIM (recorded with it) is adopted —
  // not whoever files now, so a restart under another account can't reject the real issue and duplicate
  // it. A foreign marker-bearing issue is ignored (treated as absent). A claim with no recorded filer is
  // an unknown: it is kept, never released.
  for (const c of stale) {
    if (c.filer === null || c.filer === "") {
      console.warn(`[hotspots] reconcile ${c.repo}:${c.file} skipped: claim has no recorded filer (kept)`);
      continue;
    }
    const me = c.filer;
    try {
      const candidates = await findIssue(c.repo, hotspotIssueMarker(c.repo, c.file));
      const found = candidates.find((i) => i.author !== null && sameGithubLogin(i.author, me)) ?? null;
      if (found) {
        await ledgerWrite(data, "UPDATE conflict_hotspot_issues SET issue_number = ?, issue_url = ? WHERE repo = ? AND file = ? AND issue_url IS NULL", [
          found.number,
          found.url,
          c.repo,
          c.file,
        ]);
        console.log(`[hotspots] adopted existing split issue ${found.url} for ${c.repo}:${c.file}`);
      } else {
        await ledgerWrite(data, "DELETE FROM conflict_hotspot_issues WHERE repo = ? AND file = ? AND issue_url IS NULL", [c.repo, c.file]);
      }
    } catch (err) {
      // Unknown: keep the claim (never risk a duplicate); retry next pass.
      console.warn(`[hotspots] reconcile ${c.repo}:${c.file} deferred: ${err}`);
    }
  }
}
