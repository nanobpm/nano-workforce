-- 269_followup_harvests_legacy_unverified.sql — issue #1765: an empty harvest finalized BEFORE 268
-- cannot be told apart from a no-backfill skip (both stored followup_count = 0, skipped = NULL), so
-- the split-parent pass must never read it as "zero follow-ups were collected". Mark every such
-- legacy row unverified (skipped = 1): settlement ignores it rather than raising a false task.
UPDATE followup_harvests SET skipped = 1 WHERE skipped IS NULL AND followup_count = 0;
