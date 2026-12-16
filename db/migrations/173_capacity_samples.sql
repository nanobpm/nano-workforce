-- 173_capacity_samples.sql — issue #1262: worker idle capacity and queue depth over time.
--
-- The cockpit supply view is a live snapshot, and `agent_job_activations` (119) keeps one attempt
-- per (instance, job type). Neither answers "how much of the time do workers sit idle while work
-- queues?". These tables record that history and keep it bounded.
--
--   • capacity_samples      — CHANGE-ONLY raw samples, one row per job type each time its
--                             (queued, running, capable_slots, idle_slots) tuple changes. A row holds
--                             until the next row for the same type. Kept 48h (app/capacity.ts).
--   • capacity_host_samples — the same change-only rule for per-host slots/idle slots. Kept 48h.
--   • capacity_hourly       — the hourly rollup per (job_type, hour), upserted by surrogate id
--                             `<job_type>|<hourIso>`, so a re-run is idempotent. Kept 1 year.
--   • agent_job_attempts    — one row per engine job KEY (append per attempt), so a retry no longer
--                             overwrites the earlier attempt's queue wait. Pruned after 30 days.
--
-- EXPAND (additive) only: new tables and indexes; nothing is dropped or renamed. The runner wraps
-- each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.
CREATE TABLE IF NOT EXISTS capacity_samples (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type            TEXT NOT NULL,
  sampled_at          TEXT NOT NULL,     -- ISO ts this state started
  queued              INTEGER NOT NULL,  -- CREATED jobs with no leasing worker
  oldest_queued_age_s INTEGER NOT NULL,  -- age of the oldest queued job at sampled_at (0 = none)
  running             INTEGER NOT NULL,  -- CREATED jobs with a leasing worker
  capable_slots       INTEGER NOT NULL,  -- live worker slots that can serve this type
  idle_slots          INTEGER NOT NULL   -- of those, slots with no current job
);
CREATE INDEX IF NOT EXISTS ix_capacity_samples_type_ts ON capacity_samples (job_type, sampled_at);
CREATE INDEX IF NOT EXISTS ix_capacity_samples_ts ON capacity_samples (sampled_at);

CREATE TABLE IF NOT EXISTS capacity_host_samples (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  host       TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  slots      INTEGER NOT NULL,
  idle_slots INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_capacity_host_samples_host_ts ON capacity_host_samples (host, sampled_at);

CREATE TABLE IF NOT EXISTS capacity_hourly (
  id                         TEXT PRIMARY KEY,  -- `<job_type>|<hour>`
  job_type                   TEXT NOT NULL,
  hour                       TEXT NOT NULL,     -- ISO ts of the hour start (UTC)
  avg_queued                 REAL NOT NULL,     -- time-weighted over the hour
  max_queued                 INTEGER NOT NULL,
  max_oldest_queued_age_s    INTEGER NOT NULL,
  idle_slot_minutes          REAL NOT NULL,
  busy_slot_minutes          REAL NOT NULL,
  capable_slot_minutes       REAL NOT NULL,
  queued_minutes             REAL NOT NULL,     -- minutes this type had >=1 queued job
  idle_minutes               REAL NOT NULL,     -- minutes the fleet had >=1 idle slot
  idle_while_queued_minutes  REAL NOT NULL,     -- minutes with fleet idle capacity AND this type queued
  wait_p50_s                 INTEGER,           -- queue wait of attempts STARTED this hour; NULL = none
  wait_p90_s                 INTEGER,
  wait_max_s                 INTEGER,
  jobs_started               INTEGER NOT NULL,
  updated_at                 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_capacity_hourly_hour ON capacity_hourly (hour);

CREATE TABLE IF NOT EXISTS agent_job_attempts (
  job_key              TEXT PRIMARY KEY,
  process_instance_key TEXT NOT NULL,
  job_type             TEXT NOT NULL,     -- the plain job type (no delivery-graph `@<el>` suffix)
  first_seen_at        TEXT NOT NULL,
  activated_at         TEXT,
  worker               TEXT,
  updated_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_agent_job_attempts_activated ON agent_job_attempts (activated_at);
CREATE INDEX IF NOT EXISTS ix_agent_job_attempts_seen ON agent_job_attempts (first_seen_at);
