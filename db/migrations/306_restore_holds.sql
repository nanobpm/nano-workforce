-- 306_restore_holds.sql — issue #2041: the runs held after a restore and the PRs it lost. EXPAND only (two new
-- tables).
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.

-- One row per run that was live, or ended without a known result, when the database was restored. It is suspended
-- on the engine until an operator resumes or cancels it (app/restoreHolds.ts).
CREATE TABLE IF NOT EXISTS restore_holds (
  root_key      TEXT PRIMARY KEY,          -- the run's root process instance
  process_id    TEXT NOT NULL,
  table_name    TEXT NOT NULL DEFAULT '',  -- '': the app has no row for it
  row_key       TEXT,
  repo          TEXT,
  lock_run_key  TEXT,                      -- set: resuming must first take this repo lock
  run_key       TEXT,                      -- the run's lock identity, for a resume that asks for an exclusive lock
  exclusive     INTEGER NOT NULL DEFAULT 0,
  reason        TEXT NOT NULL,
  resumable     INTEGER NOT NULL,          -- 0: it can only be cancelled
  instances     TEXT NOT NULL DEFAULT '[]', -- JSON: every instance that was suspended; a search may miss one later
  resolution    TEXT,                      -- NULL: undecided; resumed | cancelled
  resolved_by   TEXT,
  held_at       TEXT NOT NULL,
  resolved_at   TEXT
);

-- The PRs whose run or its outcome was lost. Only an explicit submission starts them again (app/restoreSwitch.ts).
CREATE TABLE IF NOT EXISTS restore_lost_prs (
  pr_key  TEXT PRIMARY KEY COLLATE NOCASE
);
