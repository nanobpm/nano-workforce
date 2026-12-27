-- Index (job_key, activation_key) so host-ambiguity detection for the requested jobs
-- (a job leased more than once) is an indexed lookup, not a scan of every retained execution.
CREATE INDEX IF NOT EXISTS ix_compute_command_usage_job_activation ON compute_command_usage (job_key, activation_key);
