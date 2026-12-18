-- PR #1307 review (issue #1257): the frugal-CI fresh-head-run nudge is no longer one-shot per head.
-- Record how many nudges were attempted for `fresh_head_run_head` and when the last one fired, so
-- the poller re-verifies that a run exists for the head SHA and keeps retrying (a non-destructive
-- draft/ready toggle) with exponential backoff, escalating only after a bounded number of failures.
-- NULL/0 = no attempt recorded. Additive (expand) only.
ALTER TABLE pull_requests ADD COLUMN fresh_head_run_attempts INTEGER;
ALTER TABLE pull_requests ADD COLUMN fresh_head_run_at TEXT;
