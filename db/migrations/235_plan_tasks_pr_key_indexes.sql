-- Issue #1529: the repo-lock cover lookup (coveringLockFor) matches plan_tasks by pr_key OR
-- draft_pr_key on every merge-reacquire poll while holding the repo mutex; index both columns.
CREATE INDEX IF NOT EXISTS idx_plan_tasks_pr_key ON plan_tasks(pr_key);
CREATE INDEX IF NOT EXISTS idx_plan_tasks_draft_pr_key ON plan_tasks(draft_pr_key);
