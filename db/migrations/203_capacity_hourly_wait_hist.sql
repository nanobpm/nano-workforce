-- Issue #1265: a mergeable wait distribution on each per-type hourly row.
--
-- `wait_hist` is a JSON array of `[waitSeconds, count]` pairs for the attempts of this type activated
-- in the hour. Summing them across hours gives exact percentiles for ranges older than the 30-day
-- activation ledger. NULL on hours rolled up before this migration: the summary then falls back to the
-- max of the stored hourly p90s and flags the value approximate.
--
-- EXPAND (additive) only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE capacity_hourly ADD COLUMN wait_hist TEXT;
