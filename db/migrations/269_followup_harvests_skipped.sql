-- 269_followup_harvests_skipped.sql — issue #1765: mark a harvest finalized WITHOUT parsing the PR
-- (a merge older than the no-backfill window) so the split-parent settlement pass never reads its
-- empty row as "zero follow-ups were collected". EXPAND only (nullable column).
ALTER TABLE followup_harvests ADD COLUMN skipped INTEGER;
