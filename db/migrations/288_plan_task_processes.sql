-- Issue #1624: the implement-cell child process instance → plan-task link, for compute attribution.
-- `pr.slice-branch` (the first step of each implement-cell instance) records its OWN process instance
-- key against the plan task it implements, so `AttributionIndex` (app/computeAttribution.ts) resolves
-- an implement-cell execution to its plan-task unit (and that unit's PR) instead of the epic root with
-- no PR. A retried/re-dispatched slice gets a new instance, hence one row per process key. Additive.
CREATE TABLE IF NOT EXISTS plan_task_processes (
  process_key TEXT NOT NULL PRIMARY KEY,
  plan_key    TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_plan_task_processes_task ON plan_task_processes(plan_key, task_id);
