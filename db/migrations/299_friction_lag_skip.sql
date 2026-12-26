-- Issue #2030: a friction sweep whose watermark lagged past NANO_FRICTION_MAX_LAG skips forward to
-- `now − interval`; the skipped (unanalysed) range is recorded on its sweep row for `nwf status` and
-- the summary.
ALTER TABLE friction_sweeps ADD COLUMN skipped_from TEXT;
ALTER TABLE friction_sweeps ADD COLUMN skipped_to TEXT;
