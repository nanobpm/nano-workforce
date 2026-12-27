-- 298_followup_harvests_incomplete_notice.sql — issue #2021: the pending PR notice of a harvest
-- finalized without its full commit list, written with the harvest and delivered by its own retried
-- pass. `incomplete_notice` holds the comment body until it is on the PR (NULL = nothing to deliver).
-- EXPAND only (nullable columns).
ALTER TABLE followup_harvests ADD COLUMN incomplete_notice TEXT;
ALTER TABLE followup_harvests ADD COLUMN incomplete_notice_attempts INTEGER;
ALTER TABLE followup_harvests ADD COLUMN incomplete_notice_last_at TEXT;
