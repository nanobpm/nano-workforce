-- Issue #1257: the frugal-CI `reopen` nudge closes then reopens a PR. When nwf closed the PR but
-- every reopen attempt failed, record WHEN nwf closed it, so the merge path treats the closed PR as
-- "needs a reopen" (and escalates if it still can't) instead of abandoning it as closed-by-a-human.
-- NULL = nwf did not leave this PR closed. Additive (expand) only.
ALTER TABLE pull_requests ADD COLUMN nwf_closed_at TEXT;
