-- Expression index matching the compute read model's normalised produced time (`AT` in
-- app/computeUsage.ts) so window bounds use an index range scan instead of a full-table scan.
-- The expression must stay byte-identical to `AT` for SQLite to match it.
CREATE INDEX IF NOT EXISTS ix_compute_command_usage_at
  ON compute_command_usage (strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(produced_at, collected_at)));
