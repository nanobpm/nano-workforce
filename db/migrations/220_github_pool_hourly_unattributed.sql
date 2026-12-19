-- 220_github_pool_hourly_unattributed.sql — issue #1410: per-snapshot quota attribution.
--
-- The hourly pool row carries the hour's unattributed spend computed PER SNAPSHOT (each sample
-- interval's burn matched only against the calls stamped in that interval) by the rollup. NULL on
-- hours rolled before this migration: the summary then falls back to the hour-level clamp.
--
-- EXPAND (additive) only. No BEGIN/COMMIT (the runner wraps each file).
ALTER TABLE github_pool_hourly ADD COLUMN unattributed REAL;
