-- Issue #1519 (PR #1546 review): restart evidence independent of PR existence/harvest status.
-- `followup_prior_runs` only records a replaced run that opened an un-harvested PR, so a run that
-- ended before opening a PR left no trace and a later run's PR could claim its branch-only follow-ups.
-- Every re-seed of a feature run bumps this counter; a branch-only follow-up match fails closed once
-- it is non-zero. Additive (expand): defaulted column.
ALTER TABLE feature_runs ADD COLUMN restarts INTEGER NOT NULL DEFAULT 0;
