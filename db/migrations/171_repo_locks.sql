-- 171_repo_locks.sql — issue #1290: per-repo readers-writer lock (accept and queue exclusive work).
--
-- One row per (repo, run_key). `mode` is 'shared' | 'exclusive'; `state` is 'queued' | 'held'.
-- The grant rule (FIFO with writer priority) lives in app/repoLock.ts (`planGrants`).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS repo_locks (
  repo         TEXT NOT NULL,
  run_key      TEXT NOT NULL,
  mode         TEXT NOT NULL,
  state        TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  granted_at   TEXT,
  PRIMARY KEY (repo, run_key)
);
CREATE INDEX IF NOT EXISTS ix_repo_locks_repo_state ON repo_locks (repo, state);
