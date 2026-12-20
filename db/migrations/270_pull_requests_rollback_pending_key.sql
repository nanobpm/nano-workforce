-- PR #1613 review (issue #1366): a merge-loop instance `commitMergeStart` is creating, or created but
-- could not confirm as published or rolled back. Distinct from `retire_pending_key` (a handed-off
-- PREDECESSOR): this instance never owned the row, so the poller retires it regardless of the owner.
-- The sentinel 'creating' is written BEFORE the engine create (the recoverable intent); NULL when idle.
ALTER TABLE pull_requests ADD COLUMN rollback_pending_key TEXT;
