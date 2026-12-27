-- 205_repo_locks_tombstone_indexes.sql — issue #1394: released `repo_locks` rows are retained as
-- tombstones, and several graph-polling / cleanup / cancel paths still scanned the whole table:
--   * every `run_key IN (...)` lookup (identity-move snapshot/rebind, fence bumps, restart release,
--     lock-row repo discovery) had no run_key-leading index — the primary key leads with `repo`;
--   * the cancel/cleanup reads keyed by `process_key` or `run_key` with `state != 'released'` could not
--     use `ix_repo_locks_live` (migration 186), whose predicate also excludes `admitted` rows.
-- A plain run_key index serves the key lookups in O(log n + rows of those keys); two partial indexes
-- over non-released rows keep the cancel/cleanup reads independent of the retained tombstone count.
--
-- EXPAND only (new indexes). The runner wraps each file in its own transaction.
CREATE INDEX IF NOT EXISTS ix_repo_locks_run_key ON repo_locks (run_key);
CREATE INDEX IF NOT EXISTS ix_repo_locks_unreleased_run_key ON repo_locks (run_key) WHERE state != 'released';
CREATE INDEX IF NOT EXISTS ix_repo_locks_unreleased_process_key ON repo_locks (process_key) WHERE state != 'released';
