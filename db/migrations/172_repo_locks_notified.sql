-- 172_repo_locks_notified.sql — issue #1319: durable lock-granted delivery.
--
-- `notified_at` is set once the `lock-granted` message for a held row was published. A held row with
-- NULL `notified_at` (publish failed, or the app crashed between the queued->held CAS and the publish)
-- is replayed by the repo-lock reconciler on the next poll pass.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE repo_locks ADD COLUMN notified_at TEXT;
-- Rows already held before this column existed were granted by their own acquire path (no pending
-- message): mark them delivered so the reconciler never replays a spurious `lock-granted`.
UPDATE repo_locks SET notified_at = COALESCE(granted_at, requested_at) WHERE state = 'held';
