-- Deliberate "released" marks for PRs an operator took out of nwf on purpose (issue #1379).
--
-- The orphan-PR sweep (app/orphanPrSweep.ts, #1221) re-raised every open nwf-marked PR whose loop
-- ended `abandoned`, including PRs an operator deliberately left to another tool or person. An
-- operator's `leave: <prKey>` answer on the orphan escalation records one row here (who, why, when,
-- and the task completion it came from); the sweep skips a PR with an uncleared row. A committed
-- operator cancel (`run_cancellations`) is derived as released without a row here (no duplicate).
-- `nwf converge` (submitPr) re-enters a PR into nwf by stamping `cleared_at`; rows are never deleted,
-- so a re-read of the same answer (UNIQUE(pr_key, source)) can never re-release a re-converged PR.
-- Additive only.

CREATE TABLE IF NOT EXISTS pr_releases (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_key      TEXT NOT NULL,
  source      TEXT NOT NULL,
  released_by TEXT NOT NULL,
  reason      TEXT,
  released_at TEXT NOT NULL,
  cleared_at  TEXT,
  UNIQUE (pr_key, source)
);
CREATE INDEX IF NOT EXISTS idx_pr_releases_pr_key ON pr_releases(pr_key);
