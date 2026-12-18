-- 177_repo_locks_rev.sql — issue #1319: lock-row incarnation counter.
--
-- `rev` is bumped by every writer that rebinds/coalesces a row (`rebindRepoLocks`) or grants it, so the
-- reconciler's release and grant CASes key on the OBSERVED incarnation, not on field values a rebind can
-- reproduce unchanged (a reopened PR rebinding an identical hold, or a queued exclusive alias coalescing
-- into an approved queued shared row).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE repo_locks ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
