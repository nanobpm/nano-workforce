-- 162_triage_runs.sql — issue #1157: the issue-triage process (resources/processes/issue-triage.bpmn,
-- app/triage.ts). EXPAND only (one new table + index); nothing is dropped or renamed.
--
-- One row per triaged issue, keyed by `owner/repo#N`. A re-triage of a finished issue re-seeds the
-- same row (a live run is never double-started). The poller (`pollTriageReplies`, app/service.ts)
-- scans `awaiting_author` rows for an author reply posted after the request comment (`request_comment_id`).
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.
CREATE TABLE IF NOT EXISTS triage_runs (
  triage_key        TEXT PRIMARY KEY,  -- owner/repo#N
  repo              TEXT NOT NULL,
  issue_number      INTEGER NOT NULL,
  issue_url         TEXT NOT NULL,
  title             TEXT,
  status            TEXT NOT NULL,     -- triaging | awaiting_author | recording | awaiting_review | posted | stale | failed | abandoned
  process_key       TEXT,              -- the issue-triage process-instance key
  run_id            TEXT,              -- the run-ownership fence: minted in the same statement that claims the row
  missing           TEXT,              -- the triage agent's questions for the author (markdown)
  summary           TEXT,              -- the triage agent's latest summary
  issue_author      TEXT,              -- the issue author's GitHub login (whose reply resumes the run)
  info_requested_at TEXT,              -- ISO ts the request-for-info comment was posted
  request_url       TEXT,              -- URL of that comment
  request_comment_id INTEGER,          -- its GitHub comment id: the reply cutoff (only later comments count)
  reply_count       INTEGER NOT NULL DEFAULT 0,
  video_url         TEXT,              -- the latest before-video
  video_summary     TEXT,
  video_attempts    INTEGER NOT NULL DEFAULT 0,
  review_feedback   TEXT,              -- the reviewer's latest rejection feedback
  posted_url        TEXT,              -- URL of the comment that posted the approved video
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_triage_runs_status ON triage_runs (status);
