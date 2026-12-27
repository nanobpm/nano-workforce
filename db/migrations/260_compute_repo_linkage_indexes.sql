-- Issue #1705: bounded, indexed repo-ownership lookups for the compute-usage read
-- (app/computeRepo.ts) over PR convergence runs and review rounds.
CREATE INDEX IF NOT EXISTS idx_pull_requests_process_key ON pull_requests (process_key);
CREATE INDEX IF NOT EXISTS idx_rounds_process_instance_key ON rounds (process_instance_key);
