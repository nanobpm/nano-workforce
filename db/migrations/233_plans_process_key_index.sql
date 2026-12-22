-- Compute usage falls back to the plan (epic) run owning a command's root process instance to
-- attribute its repo (app/computeUsage.ts computeRows). Without an index that correlated lookup
-- scans plans once per unmatched command. Additive (expand-only).
CREATE INDEX IF NOT EXISTS idx_plans_process_key ON plans(process_key);
