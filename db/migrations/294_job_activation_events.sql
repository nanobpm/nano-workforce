-- 294_job_activation_events.sql — issue #683: a per-activation history of every open agent job, so an
-- operator can see when a job timed out and was reactivated (possibly on another worker).
--
-- `agent_job_attempts` (171) keeps ONE row per engine job key with the FIRST activation only, so a
-- lease that lapses and is re-taken by another worker (same job key, same transcript stream) leaves no
-- trail. This table keeps one row per ACTIVATION (lease) of a job: `attempt` is monotonic per
-- `job_key`. The activation poll pass (`pollAgentActivationsImpl`) derives it from the same engine read
-- it already does (`worker` + `deadline` per open job); see `app/jobActivationEvents.ts`:
--
-- - a leasing worker on a job with no open row opens a new attempt (attempt > 1 = a reactivation);
-- - a different worker closes the open row as `timed_out` and opens the next attempt (a same-worker
--   deadline change is a renewal: the search cannot tell it from a re-take);
-- - a job seen queued again (no worker) closes its open row as `timed_out`;
-- - a job missing from a COMPLETE sweep AND confirmed absent by a targeted engine read closes its open
--   row as `ended` (completed, failed or cancelled: the search cannot tell them apart) and is stamped
--   `job_gone_at`.
--
-- Advisory read model only: nothing gates on it. Bounded by the hourly prune (retention + row cap).
-- FK-free (the job lives in the engine store). EXPAND only. No BEGIN/COMMIT (the runner wraps it).
CREATE TABLE IF NOT EXISTS job_activation_events (
  id                   TEXT PRIMARY KEY,  -- surrogate: `<job_key>:<attempt>`
  job_key              TEXT NOT NULL,
  attempt              INTEGER NOT NULL,  -- 1 = first activation; > 1 = reactivation of the same job
  process_instance_key TEXT NOT NULL,
  job_type             TEXT NOT NULL,     -- plain job type (no delivery-graph `@<el>` qualifier)
  element_id           TEXT,
  worker               TEXT NOT NULL,     -- the leasing worker's name
  activated_at         TEXT NOT NULL,     -- ISO ts the poller first saw this lease
  lease_until          TEXT,              -- latest observed lock deadline of this lease
  last_seen_at         TEXT NOT NULL,     -- ISO ts the poller last saw this lease held
  ended_at             TEXT,              -- NULL while the lease is open
  end_reason           TEXT,              -- NULL while open; `timed_out` | `ended`
  job_gone_at          TEXT               -- set once the JOB is confirmed gone from the engine; until then
                                          -- prune keeps the job's latest attempt (the attempt watermark)
);
CREATE INDEX IF NOT EXISTS ix_job_activation_events_job ON job_activation_events (job_key, attempt);
CREATE INDEX IF NOT EXISTS ix_job_activation_events_activated ON job_activation_events (activated_at);
