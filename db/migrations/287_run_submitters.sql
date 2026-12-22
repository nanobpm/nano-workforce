-- Issue #1189: who submitted each run (feature, epic, converge, sequence). Keyed by the run's subject
-- (`owner/repo#N` for a feature/epic/sequence, the PR key for a convergence run). `submitted_by` is the
-- verified caller's principal (username or client id); NULL when auth is disabled.
CREATE TABLE IF NOT EXISTS run_submitters (
  subject_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  submitted_by TEXT,
  -- The caller kind (`user` | `client`), so a deferred start (an epic-set member) assigns its
  -- escalations to a user submitter but never to a machine client.
  caller_kind TEXT,
  submitted_at TEXT NOT NULL
);
