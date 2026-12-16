-- 173_repo_locks_process_key.sql — issue #1315 review: fence the per-repo lock to the owning process
-- incarnation. A feature key is reusable (a blocked run can be redispatched as a fresh instance), so a
-- lock keyed only by `run_key` let the OLD instance's final release clear its replacement's lock. The
-- acquire records the requesting instance's `process_key`; a release names its own and only clears a
-- row it owns. NULL = not yet bound (an `admitted` row written at start, or a pre-173 row).
--
-- EXPAND only (nullable ADD COLUMN). The runner wraps each file in its own transaction.
ALTER TABLE repo_locks ADD COLUMN process_key TEXT;
