-- PR #1307 review (issue #1257): the merge-stall-probe persists its `no-head-run` verdict keyed by
-- the probing job key, atomically with the park on `merging`, so a redelivery after a failed job
-- completion replays the escalation instead of re-reading the parked row as `waiting`.
-- NULL = no verdict recorded. Additive (expand) only.
ALTER TABLE pull_requests ADD COLUMN no_head_run_job_key TEXT;
