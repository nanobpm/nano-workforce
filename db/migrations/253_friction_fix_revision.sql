-- Issue #1604: a monotonic revision per friction fix, bumped on every (re-)mark.
--
-- checkFixes fences each GitHub write and status update on the fix revision it read (compare-and-set),
-- so an operator re-mark landing mid-check — even one with the same version and deploy time — makes the
-- in-flight check drop its stale verdict instead of closing/reopening the issue on the old evidence.
ALTER TABLE friction_fixes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
