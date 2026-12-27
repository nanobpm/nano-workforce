-- Issue #1327: per-key (type/host, id DESC) indexes backing the "latest sample per job type / host"
-- lookup. app/capacity.ts walks them with a recursive skip-scan (seek to the next key, then its
-- highest id), so a pass costs index seeks per key rather than a scan of every retained sample.
-- EXPAND (additive) only. No BEGIN/COMMIT: the runner wraps each file in its own transaction.
CREATE INDEX IF NOT EXISTS ix_capacity_samples_type_id ON capacity_samples (job_type, id DESC);
CREATE INDEX IF NOT EXISTS ix_capacity_host_samples_host_id ON capacity_host_samples (host, id DESC);
