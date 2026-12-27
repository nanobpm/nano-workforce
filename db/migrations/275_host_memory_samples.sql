-- Host memory samples (issue #1824): simultaneous host measurements a worker host's supervisor
-- reports (wire contract `hostMemory.v1`, app/contracts.ts; ingest `ingestHostMemorySamples`).
-- One row per (host, sampled_at): a re-sent sample is a duplicate and is ignored, never double counted.
-- Unsupported metrics are NULL — never 0 — so a missing reading is never read as "no pressure".
-- Retention and per-host spacing are enforced by app/hostMemory.ts. Forward-only and additive.
CREATE TABLE IF NOT EXISTS host_memory_samples (
  host                   TEXT NOT NULL,
  sampled_at             TEXT NOT NULL,   -- UTC ISO, normalised
  received_at            TEXT NOT NULL,
  version                INTEGER NOT NULL,
  source                 TEXT NOT NULL,
  total_bytes            INTEGER,
  available_bytes        INTEGER,
  worker_tree_rss_bytes  INTEGER,
  worker_count           INTEGER,
  missing_worker_count   INTEGER,
  swap_used_bytes        INTEGER,
  swap_in_bytes_per_sec  REAL,
  swap_out_bytes_per_sec REAL,
  pressure               TEXT,
  pressure_source        TEXT,
  PRIMARY KEY (host, sampled_at)
);
CREATE INDEX IF NOT EXISTS ix_host_memory_samples_ts ON host_memory_samples (sampled_at);
