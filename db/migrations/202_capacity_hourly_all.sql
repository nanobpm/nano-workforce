-- Issue #1265: a TRUE all-types hourly capacity aggregate.
--
-- `capacity_hourly` holds one row per job type × hour. Folding those rows into an all-types view
-- (sum of per-type peaks, max of per-type minutes and percentiles) misstates the fleet: queued minutes
-- and idle-while-queued minutes of different types overlap or not depending on WHEN they happened, and
-- per-type percentiles cannot be combined. `capacity_hourly_all` stores one row per hour computed from
-- the SIMULTANEOUS queue state across every type (Σ queued at each instant), so peak depth, queued
-- minutes and idle-while-queued minutes are exact, and its waits are pooled over every type.
--
-- `wait_hist`: the hour's mergeable wait distribution, a JSON array of `[waitSeconds, count]` pairs
-- (sparse, exact). Summing these across hours yields exact percentiles over the full population,
-- including hours older than the 30-day activation ledger.
--
-- Hours rolled up before this migration have no row here: the summary falls back to folding the
-- per-type rows and flags the figures approximate. EXPAND (additive) only; no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS capacity_hourly_all (
  hour                       TEXT PRIMARY KEY,  -- ISO ts of the hour start (UTC)
  covered_from               TEXT NOT NULL,     -- first sampled instant within the hour
  avg_queued                 REAL NOT NULL,     -- time-weighted Σ queued over the covered span
  max_queued                 INTEGER NOT NULL,  -- max Σ queued at any instant
  max_oldest_queued_age_s    INTEGER NOT NULL,
  idle_slot_minutes          REAL NOT NULL,     -- fleet slot minutes (all hosts)
  busy_slot_minutes          REAL NOT NULL,
  queued_minutes             REAL NOT NULL,     -- minutes with >=1 job of ANY type queued
  idle_minutes               REAL NOT NULL,     -- minutes the fleet had >=1 idle slot
  idle_while_queued_minutes  REAL NOT NULL,     -- minutes with fleet idle capacity AND any type queued
  wait_p50_s                 INTEGER,           -- pooled over every type; NULL = no activations
  wait_p90_s                 INTEGER,
  wait_max_s                 INTEGER,
  jobs_started               INTEGER NOT NULL,
  wait_hist                  TEXT NOT NULL,     -- JSON [[waitSeconds, count], ...]
  updated_at                 TEXT NOT NULL
);
