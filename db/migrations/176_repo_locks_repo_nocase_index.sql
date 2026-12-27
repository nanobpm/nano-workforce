-- 176_repo_locks_repo_nocase_index.sql — issue #1315 review: every repo_locks lookup compares
-- `repo = ? COLLATE NOCASE` (app/repoLockStore.ts), which cannot use the BINARY-collated indexes from
-- migration 171, so each acquire/recheck scanned the whole (tombstone-retaining) table. A NOCASE index
-- makes those lookups indexed.
--
-- EXPAND only. The runner wraps each file in its own transaction.
CREATE INDEX IF NOT EXISTS ix_repo_locks_repo_nocase_state ON repo_locks (repo COLLATE NOCASE, state);
