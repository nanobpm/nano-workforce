-- Issue #1595: the repo-lock cover lookup (coveringLockFor) matches feature_runs by pr_key on every
-- poll-driven reacquire while holding the repo mutex; index it (plan_tasks is covered by 235).
-- Additive (expand-only).
CREATE INDEX IF NOT EXISTS idx_feature_runs_pr_key ON feature_runs(pr_key);
