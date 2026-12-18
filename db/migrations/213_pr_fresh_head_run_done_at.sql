-- PR #1307 review (issue #1257): durably record when the claimed fresh-head-run nudge FINISHED, so the
-- exhaustion gate waits for the final nudge's completion instead of a wall-clock estimate shorter
-- than its worst case. NULL = in flight (or its process died mid-nudge). Additive (expand) only.
ALTER TABLE pull_requests ADD COLUMN fresh_head_run_done_at TEXT;
