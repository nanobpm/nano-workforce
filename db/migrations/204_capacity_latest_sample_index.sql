-- Issue #1327: per-key (type/host, id DESC) indexes so the "latest sample per job type / host" lookup
-- (GROUP BY key, MAX(id)) is a seek per key instead of a correlated MAX(id) scan per retained row.
-- EXPAND (additive) only. No BEGIN/COMMIT: the runner wraps each file in its own transaction.
CREATE INDEX IF NOT EXISTS ix_capacity_samples_type_id ON capacity_samples (job_type, id DESC);
CREATE INDEX IF NOT EXISTS ix_capacity_host_samples_host_id ON capacity_host_samples (host, id DESC);
