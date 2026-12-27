-- Compute usage charges a job's commands to the worker recorded on its attempt row
-- (app/computeUsage.ts computeRows). That row keeps only the FIRST leasing worker, so a job
-- re-leased to a different worker (whose first lease ran no commands) would charge the later
-- worker's commands to the first one. Record the first time the poller observes a DIFFERENT
-- leasing worker for the same job key; compute usage then leaves the worker `unknown`.
-- Additive (expand-only). No BEGIN/COMMIT: the runner wraps each file.
ALTER TABLE agent_job_attempts ADD COLUMN worker_changed_at TEXT;
