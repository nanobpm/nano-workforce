-- Issue #1498: track merge-loop rebase conflicts per file so hot-spot files drive refactoring.
--
-- `merge_conflicts` records ONE conflict episode per (repo, PR, head): the poller's merge pass sees a
-- PR GitHub reports DIRTY and records it once for that head (a later rebase that conflicts again has a
-- new head, so it is a new episode). `merge_conflict_files` holds the files `git merge-tree` reported
-- as conflicted for that episode. `conflict_hotspot_issues` is the dedupe ledger of refactor issues
-- filed for a hot file (one per repo + file, ever).

CREATE TABLE IF NOT EXISTS merge_conflicts (
  repo        TEXT    NOT NULL,
  pr_number   INTEGER NOT NULL,
  head_sha    TEXT    NOT NULL,
  base_ref    TEXT,
  file_count  INTEGER NOT NULL DEFAULT 0,
  observed_at TEXT    NOT NULL,
  PRIMARY KEY (repo, pr_number, head_sha)
);
CREATE INDEX IF NOT EXISTS idx_merge_conflicts_observed ON merge_conflicts (observed_at);

CREATE TABLE IF NOT EXISTS merge_conflict_files (
  repo        TEXT    NOT NULL,
  pr_number   INTEGER NOT NULL,
  head_sha    TEXT    NOT NULL,
  file        TEXT    NOT NULL,
  observed_at TEXT    NOT NULL,
  PRIMARY KEY (repo, pr_number, head_sha, file)
);
CREATE INDEX IF NOT EXISTS idx_merge_conflict_files_observed ON merge_conflict_files (observed_at);
CREATE INDEX IF NOT EXISTS idx_merge_conflict_files_repo_file ON merge_conflict_files (repo, file);

CREATE TABLE IF NOT EXISTS conflict_hotspot_issues (
  repo         TEXT    NOT NULL,
  file         TEXT    NOT NULL,
  issue_number INTEGER,
  issue_url    TEXT,
  conflicts    INTEGER NOT NULL,
  -- The login of the account that claimed (and creates) the issue: stale-claim reconcile adopts only
  -- an issue authored by THIS account, so a restart under another filing account never duplicates.
  filer        TEXT,
  filed_at     TEXT    NOT NULL,
  PRIMARY KEY (repo, file)
);

-- The Velocity page's hot-spot grid: conflicts per file over the last 7 days, the PRs they delayed,
-- and the refactor issue filed for the file (if any).
CREATE VIEW IF NOT EXISTS conflict_hotspots__read_model AS
SELECT
  f.repo || ':' || f.file AS hotspot_key,
  f.repo,
  f.file,
  COUNT(*) AS conflicts,
  COUNT(DISTINCT f.pr_number) AS pr_count,
  GROUP_CONCAT(DISTINCT '#' || f.pr_number) AS prs,
  MAX(f.observed_at) AS last_conflict_at,
  i.issue_url AS split_issue_url,
  i.issue_number AS split_issue_number
FROM merge_conflict_files f
LEFT JOIN conflict_hotspot_issues i ON i.repo = f.repo AND i.file = f.file
WHERE f.observed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
GROUP BY f.repo, f.file;
