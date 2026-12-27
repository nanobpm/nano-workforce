-- Compute usage attributes each command's repo by looking up the feature run owning its process
-- instance (app/computeUsage.ts computeRows). Without an index that correlated lookup scans
-- feature_runs once per command. Additive (expand-only).
CREATE INDEX IF NOT EXISTS idx_feature_runs_process_key ON feature_runs(process_key);
