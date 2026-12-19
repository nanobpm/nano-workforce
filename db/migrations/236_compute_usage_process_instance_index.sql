-- Index the per-execution process instance so the per-delivery read
-- (process_instance_key IN (...) OR root_process_instance_key IN (...)) uses indexed
-- searches on both arms instead of scanning every retained execution.
CREATE INDEX IF NOT EXISTS ix_compute_command_usage_own_pi ON compute_command_usage (process_instance_key);
