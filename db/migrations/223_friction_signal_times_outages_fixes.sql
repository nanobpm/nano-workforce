-- 180_friction_signal_times_outages_fixes.sql — issue #1382: real signal times, outage windows and
-- mechanical checks that a fix worked (app/friction.ts).
--
--   friction_signals.occurred_at — when the signal really happened (transcript record time, self-report
--     capture time, timed-out job deadline, escalation time). NULL when unknown (old rows, incidents).
--   friction_issue_signals — the signal fingerprints each filed friction issue covers, so a later
--     sweep matches a recurrence on signal-fingerprint overlap and a fix check can find the signals.
--   friction_outages — operator-declared `[start, end]` windows: signals inside one are kept but don't
--     count toward thresholds, recurrence comments, reopening or regressions.
--   friction_fixes — "fixed in <version>, deployed at T" per issue; each sweep checks it (regression
--     reopen, or a verified close after N clean runs).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE friction_signals ADD COLUMN occurred_at TEXT;
CREATE INDEX IF NOT EXISTS ix_friction_signals_fp_occurred ON friction_signals (fingerprint, occurred_at);

CREATE TABLE IF NOT EXISTS friction_issue_signals (
  repo         TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  fingerprint  TEXT NOT NULL,       -- a covered signal fingerprint (friction_signals.fingerprint)
  created_at   TEXT NOT NULL,
  PRIMARY KEY (repo, issue_number, fingerprint)
);
CREATE INDEX IF NOT EXISTS ix_friction_issue_signals_fp ON friction_issue_signals (fingerprint);

CREATE TABLE IF NOT EXISTS friction_outages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  start_at   TEXT NOT NULL,         -- ISO instant, inclusive
  end_at     TEXT NOT NULL,         -- ISO instant, inclusive
  reason     TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS friction_fixes (
  repo         TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  version      TEXT NOT NULL,
  deployed_at  TEXT NOT NULL,       -- ISO instant the fix was deployed
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | verified | regressed
  checked_at   TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (repo, issue_number)
);

-- One row per distinct agent run a sweep read, with when it was first seen: fix verification counts
-- distinct runs since the deploy, so re-reading one ongoing run never inflates the count.
CREATE TABLE IF NOT EXISTS friction_run_log (
  run_key       TEXT PRIMARY KEY,
  first_seen_at TEXT NOT NULL,
  started_at    TEXT              -- the run's own start (engine creationDate); NULL when unknown
);
CREATE INDEX IF NOT EXISTS ix_friction_run_log_seen ON friction_run_log (first_seen_at);
CREATE INDEX IF NOT EXISTS ix_friction_run_log_started ON friction_run_log (started_at);

-- One row per (fix revision, event) notification posted by the fix check: a retried check never
-- comments twice for the same revision and event.
CREATE TABLE IF NOT EXISTS friction_fix_notifications (
  repo         TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  version      TEXT NOT NULL,
  deployed_at  TEXT NOT NULL,
  event        TEXT NOT NULL,       -- regressed | verified
  notified_at  TEXT NOT NULL,
  PRIMARY KEY (repo, issue_number, version, deployed_at, event)
);

-- 1 when this sweep's agent-instance listing hit its page/byte ceiling (NULL otherwise): an updated run
-- past the ceiling may keep a stale friction_run_log entry, so fix verification waits for a complete sweep.
ALTER TABLE friction_sweeps ADD COLUMN listing_truncated INTEGER;
