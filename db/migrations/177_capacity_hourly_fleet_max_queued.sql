-- Issue #1343: the fleet-wide deepest queue per hour.
--
-- `capacity_hourly.max_queued` is each job type's OWN peak within the hour. Summing those across types
-- overstates the deepest queue when the peaks happened at different instants. `fleet_max_queued` is
-- the maximum, over sample instants within the hour, of the total queued across ALL job types. The
-- rollup writes the same value on every type's row for that hour. NULL on hours rolled up before this
-- migration: the summary then falls back to the summed per-type peaks and flags the value approximate.
--
-- EXPAND (additive) only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE capacity_hourly ADD COLUMN fleet_max_queued INTEGER;
