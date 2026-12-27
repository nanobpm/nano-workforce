-- Issue #1189: who submitted each run. Keyed by the run's KIND (`feature` | `epic` | `pr` | `delivery`)
-- and subject (`owner/repo#N` for a feature/epic, the PR key for a convergence run, the run key for a
-- delivery run): a feature and an epic for the same issue coexist, so the subject alone is ambiguous.
-- `process_key` is the engine instance the attribution belongs to (NULL while not yet launched); a
-- lookup for a run whose live instance differs reads no submitter rather than another launch's.
-- `submitted_by` is the verified caller's principal (username or client id); NULL when auth is disabled.
CREATE TABLE IF NOT EXISTS run_submitters (
  kind TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  process_key TEXT,
  submitted_by TEXT,
  -- The caller kind (`user` | `client`), so a deferred start (an epic-set member) assigns its
  -- escalations to a user submitter but never to a machine client.
  caller_kind TEXT,
  submitted_at TEXT NOT NULL,
  PRIMARY KEY (kind, subject_key)
);
