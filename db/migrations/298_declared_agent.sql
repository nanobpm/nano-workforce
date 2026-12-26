-- Issue #2024: the DECLARED agent id (`X-Nano-Agent-Id` request header) — a claim, not a credential.
-- Stored in its own column, never in `submitted_by` / `actor_id`. Additive only.
ALTER TABLE run_submitters ADD COLUMN declared_agent TEXT;
ALTER TABLE task_completions ADD COLUMN declared_agent TEXT;
-- Operator commands (cancel, cancel-pr, acknowledge, incident retry) made with a request: who (the
-- verified attribution, `operator` with auth off) and the declared agent, if any.
CREATE TABLE IF NOT EXISTS operator_actions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  command        TEXT NOT NULL,
  subject_key    TEXT,
  actor          TEXT NOT NULL,
  declared_agent TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_actions_subject ON operator_actions (subject_key);
-- The web UI's "Declared agents" grid: every submit, answer and operator command that carried a
-- declared agent id, newest first, next to the VERIFIED attribution (NULL/`operator` with auth off).
CREATE VIEW IF NOT EXISTS declared_agent_activity AS
  SELECT 'submit:' || kind || ':' || subject_key AS activity_key, 'submit ' || kind AS action, subject_key,
         submitted_by AS verified_actor, declared_agent, submitted_at AS at
    FROM run_submitters WHERE declared_agent IS NOT NULL
  UNION ALL
  SELECT 'answer:' || id, 'answer ' || COALESCE(element_id, 'escalation'), user_task_key,
         actor_id, declared_agent, created_at
    FROM task_completions WHERE declared_agent IS NOT NULL
  UNION ALL
  SELECT 'command:' || id, command, subject_key, actor, declared_agent, created_at
    FROM operator_actions WHERE declared_agent IS NOT NULL;
