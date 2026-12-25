-- 296_agent_budgets.sql — issue #891: queue / progress / ceiling budgets for agent jobs.
--
-- `agent_job_progress` keeps the last observed PROGRESS of one agent job (transcript activity or a WIP
-- checkpoint; a renewed lease is not progress) plus its element instance, which names its checkpoint
-- ref `refs/nano/wip/<element_instance_key>`. Written by the app-side watchdog (`app/agentWatchdog.ts`)
-- after each complete activation sweep.
--
-- `agent_budget_alerts` keeps every budget that ran out: a queue alert is grouped per job type
-- (`queue:<job_type>`), the others are per job (`<job_key>:<limit>`). It dedupes the human escalations
-- and carries the verdict of an in-process check to the step that records the escalation.
--
-- FK-free (the jobs live in the engine store). EXPAND only. No BEGIN/COMMIT (the runner wraps it).
CREATE TABLE IF NOT EXISTS agent_job_progress (
  job_key              TEXT PRIMARY KEY,
  process_instance_key TEXT NOT NULL,
  job_type             TEXT NOT NULL,
  element_instance_key TEXT,
  worker_instance      TEXT,              -- the agentic-channel instance that relayed the job's transcript
  observable           INTEGER NOT NULL DEFAULT 0, -- 1 = progress could be observed at `updated_at`
  progress_at          TEXT,              -- ISO ts the job is known to have progressed; NULL = never observed
  repeat_count         INTEGER NOT NULL DEFAULT 0, -- consecutive repeated tool calls
  repeated_call        TEXT,              -- the repeated tool, while the agent is looping
  open_call            TEXT,              -- the job's latest tool call while it has no result yet
  open_call_at         TEXT,              -- ISO ts that open call started
  updated_at           TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_budget_alerts (
  id                       TEXT PRIMARY KEY,
  limit_kind               TEXT NOT NULL,     -- queue | progress | ceiling
  job_type                 TEXT NOT NULL,
  job_key                  TEXT,              -- NULL for a grouped queue alert
  process_instance_key     TEXT,
  question                 TEXT NOT NULL,
  checkpoint_ref           TEXT,              -- verified WIP checkpoint to resume from
  escalation_instance_key  TEXT,              -- human-escalation instance; NULL = raised by the process
  raised_at                TEXT NOT NULL,
  resolved_at              TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_budget_alerts_open ON agent_budget_alerts (resolved_at);
CREATE INDEX IF NOT EXISTS idx_agent_budget_alerts_job ON agent_budget_alerts (job_key);
