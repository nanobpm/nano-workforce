-- 185_github_usage.sql — issue #1345: measure GitHub quota spend per pool, nwf site and agent command.
--
-- nwf, every worker's agents (via the supervisor's `gh` broker) and the operator's own `gh` share ONE
-- user's GitHub quota pools, and GitHub reports no per-client usage. These tables make the spend
-- visible and attributable (app/githubUsage.ts owns the read/write logic):
--
--   • github_rate_samples   — CHANGE-ONLY samples of `GET /rate_limit` per pool (`core`, `graphql`):
--                             a row each time a pool's (limit, used, remaining, reset) changes. Kept 48h.
--   • github_calls          — one raw row per attributed GitHub call: nwf's own (source `nwf`, key = the
--                             call-site label) and agent calls ingested from the supervisor broker
--                             (source `agent`, key = the normalised command class). Kept 48h.
--   • github_pool_hourly    — the hourly pool burn per (pool, hour), upserted by `<pool>|<hour>`. 1 year.
--   • github_usage_hourly   — the hourly attributed spend per (pool, source, key, host, job_type, hour),
--                             upserted by surrogate id, so a re-run is idempotent. Kept 1 year.
--   • github_usage_rollup   — the one-row rollup watermark (the newest complete hour folded).
--
-- EXPAND (additive) only: new tables and indexes. No BEGIN/COMMIT (the runner wraps each file).
CREATE TABLE IF NOT EXISTS github_rate_samples (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pool        TEXT NOT NULL,
  sampled_at  TEXT NOT NULL,
  rate_limit  INTEGER NOT NULL,
  used        INTEGER NOT NULL,
  remaining   INTEGER NOT NULL,
  reset_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_github_rate_samples_pool_ts ON github_rate_samples (pool, sampled_at);
CREATE INDEX IF NOT EXISTS ix_github_rate_samples_ts ON github_rate_samples (sampled_at);

CREATE TABLE IF NOT EXISTS github_calls (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           TEXT NOT NULL,
  source       TEXT NOT NULL,              -- nwf | agent
  key          TEXT NOT NULL,              -- nwf: call-site label; agent: normalised command class
  pool         TEXT NOT NULL,              -- core | graphql | …
  transport    TEXT NOT NULL DEFAULT '',   -- nwf: gh | token; agent: broker
  status       INTEGER,                    -- HTTP status (token) or exit code (gh / agent)
  rate_limited INTEGER NOT NULL DEFAULT 0,
  cost         REAL,                       -- NULL = counted, not costed
  host         TEXT NOT NULL DEFAULT '',
  worker       TEXT NOT NULL DEFAULT '',
  job_type     TEXT NOT NULL DEFAULT '',
  job_key      TEXT,
  repo         TEXT,
  duration_ms  INTEGER
);
CREATE INDEX IF NOT EXISTS ix_github_calls_ts ON github_calls (ts);

CREATE TABLE IF NOT EXISTS github_pool_hourly (
  id            TEXT PRIMARY KEY,          -- `<pool>|<hour>`
  pool          TEXT NOT NULL,
  hour          TEXT NOT NULL,
  used          INTEGER NOT NULL,          -- points spent from the pool in the hour (all clients)
  rate_limit    INTEGER,                   -- the pool's limit (max seen in the hour)
  min_remaining INTEGER,
  exhausted     INTEGER NOT NULL DEFAULT 0,
  covered_minutes REAL NOT NULL,           -- minutes of the hour the samples cover
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_github_pool_hourly_hour ON github_pool_hourly (hour);

CREATE TABLE IF NOT EXISTS github_usage_hourly (
  id                 TEXT PRIMARY KEY,     -- `<pool>|<source>|<key>|<host>|<job_type>|<hour>`
  pool               TEXT NOT NULL,
  source             TEXT NOT NULL,
  key                TEXT NOT NULL,
  host               TEXT NOT NULL,
  job_type           TEXT NOT NULL,
  hour               TEXT NOT NULL,
  calls              INTEGER NOT NULL,
  costed_calls       INTEGER NOT NULL,
  cost               REAL NOT NULL,
  rate_limited_calls INTEGER NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_github_usage_hourly_hour ON github_usage_hourly (hour);

CREATE TABLE IF NOT EXISTS github_usage_rollup (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  last_hour TEXT NOT NULL
);
