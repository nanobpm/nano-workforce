<<<<<<<< HEAD:db/migrations/181_repo_locks_park_fence.sql
-- 181_repo_locks_park_fence.sql — issue #1384 review: fence re-acquisition of a PARKED repo lock.
========
-- 215_repo_locks_park_fence.sql — issue #1384 review: fence re-acquisition of a PARKED repo lock.
>>>>>>>> 1d5d45f (chore: renumber #1384 migrations to 214-216 after main took 211):db/migrations/215_repo_locks_park_fence.sql
--
-- A feature run parked behind an unmerged parent PR releases its lock as `parked`. Only the run's
-- post-wait resume may re-queue it: `park_fence` records the engine job key of the parking release,
-- and an acquire re-queues a parked row only when its own job key is newer, so a delayed duplicate of
-- a pre-park acquire (same process key) can no longer regrant the lock during the wait.
--
-- EXPAND only (nullable column). The runner wraps each file in its own transaction.
ALTER TABLE repo_locks ADD COLUMN park_fence TEXT;
