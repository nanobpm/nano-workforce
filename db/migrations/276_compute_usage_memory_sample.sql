-- Issue #1825: the optional sampled memory integral of a foreground Bash command
-- (`nano.toolResources.v1` `memorySample`, producer nano-coder #601). EXPAND (additive) only:
-- legacy rows keep NULLs. Only allowlisted counters are stored — never a sample stream.
-- memory_state: sampled | partial | none | unknown_version | malformed (app/toolResources.ts);
-- NULL when the command itself was not measured. The counters are NULL unless the state is
-- sampled or partial: a missing sample is not zero.
ALTER TABLE compute_command_usage ADD COLUMN memory_state TEXT;
ALTER TABLE compute_command_usage ADD COLUMN rss_mib_ms INTEGER;
ALTER TABLE compute_command_usage ADD COLUMN memory_covered_ms INTEGER;
ALTER TABLE compute_command_usage ADD COLUMN memory_sample_count INTEGER;
ALTER TABLE compute_command_usage ADD COLUMN memory_interval_ms INTEGER;
