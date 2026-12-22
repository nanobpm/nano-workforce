-- Issue #1605: an immutable first-seen timestamp for compute_collect_runs, so a run with no engine
-- last_updated_date ages out of the 90-day retention even while each pass rewrites updated_at.
ALTER TABLE compute_collect_runs ADD COLUMN first_seen_at TEXT;
UPDATE compute_collect_runs SET first_seen_at = updated_at WHERE first_seen_at IS NULL;
