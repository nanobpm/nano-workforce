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
import type { ConflictHotspot } from "../nano-generated/api-io.d.ts";
import { readEnvOr } from "./contracts.ts";

/** The slice of the app's DataLayer this module uses (structural, so tests can back it with SQLite). */
export interface HotspotStore {
  source(): { db: { all<T>(sql: string, params?: unknown[]): T[] } };
  open(): { exec(sql: string, params?: unknown[]): Promise<{ changed: number }> };
}

/** The ranking window: conflicts per file over the last 7 days (the read-model view uses the same). */
export const HOTSPOT_WINDOW_DAYS = 7;
const WINDOW_MS = HOTSPOT_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** Files a PR conflicts on against its base; `null` when they could not be determined. */
export type ConflictFilesReader = (repo: string, prNumber: number, baseRef: string) => Promise<string[] | null>;

export interface ConflictObservation {
  repo: string;
  prNumber: number;
  headSha: string;
  baseRef: string | null;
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
    const files = obs.baseRef ? await readFiles(obs.repo, obs.prNumber, obs.baseRef).catch(() => null) : null;
    const list = files ?? [];
    const db = data.open();
    const res = await db.exec(
      "INSERT OR IGNORE INTO merge_conflicts (repo, pr_number, head_sha, base_ref, file_count, observed_at) VALUES (?, ?, ?, ?, ?, ?)",
      [obs.repo, obs.prNumber, obs.headSha, obs.baseRef, list.length, nowIso],
    );
    if (res.changed !== 1) return false;
    for (const file of list) {
      await db.exec(
        "INSERT OR IGNORE INTO merge_conflict_files (repo, pr_number, head_sha, file, observed_at) VALUES (?, ?, ?, ?, ?)",
        [obs.repo, obs.prNumber, obs.headSha, file, nowIso],
      );
    }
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
export function splitIssueText(h: Hotspot, threshold: number): { title: string; body: string } {
  const title = `refactor: split ${h.file} along its natural seams (merge-conflict hot spot)`;
  const prList = h.prs.map((n) => `- #${n}`).join("\n");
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
  ].join("\n");
  return { title, body };
}

export type IssueCreator = (repo: string, title: string, body: string) => Promise<{ number: number; url: string }>;

/** File ONE refactor issue per file that crossed the threshold in the window and has none yet.
 * Deduplicated by the `conflict_hotspot_issues` ledger (claimed before the GitHub write, released on
 * failure so the next pass retries). Returns the files filed. Never throws. */
export async function fileHotspotIssues(
  data: HotspotStore,
  createIssue: IssueCreator,
  opts: { nowMs: number; threshold?: number },
): Promise<string[]> {
  const threshold = opts.threshold ?? hotspotThreshold();
  if (threshold <= 0) return [];
  const filed: string[] = [];
  const db = data.open();
  // Heal a claim orphaned by a crash between the claim and the GitHub write (no URL after an hour).
  await db
    .exec("DELETE FROM conflict_hotspot_issues WHERE issue_url IS NULL AND filed_at < ?", [new Date(opts.nowMs - 60 * 60 * 1000).toISOString()])
    .catch(() => undefined);
  for (const h of rankHotspots(data, { nowMs: opts.nowMs })) {
    if (h.conflicts < threshold) break; // ranked descending
    if (h.splitIssueUrl !== null) continue;
    const at = new Date(opts.nowMs).toISOString();
    try {
      const claim = await db.exec(
        "INSERT OR IGNORE INTO conflict_hotspot_issues (repo, file, issue_number, issue_url, conflicts, filed_at) VALUES (?, ?, NULL, NULL, ?, ?)",
        [h.repo, h.file, h.conflicts, at],
      );
      if (claim.changed !== 1) continue; // already filed (or being filed)
      const { title, body } = splitIssueText(h, threshold);
      let created: { number: number; url: string };
      try {
        created = await createIssue(h.repo, title, body);
      } catch (err) {
        await db.exec("DELETE FROM conflict_hotspot_issues WHERE repo = ? AND file = ? AND issue_url IS NULL", [h.repo, h.file]);
        console.warn(`[hotspots] filing split issue for ${h.repo}:${h.file} failed: ${err}`);
        continue;
      }
      await db.exec("UPDATE conflict_hotspot_issues SET issue_number = ?, issue_url = ? WHERE repo = ? AND file = ?", [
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
