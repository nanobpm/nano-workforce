-- Issue #2024: the DECLARED agent id (`X-Nano-Agent-Id` request header) — a claim, not a credential.
-- Stored in its own column, never in `submitted_by` / `actor_id`. Additive only.
ALTER TABLE run_submitters ADD COLUMN declared_agent TEXT;
ALTER TABLE task_completions ADD COLUMN declared_agent TEXT;
-- Operator commands (cancel, cancel-pr, acknowledge, incident retry) made with a request: who (the
-- verified attribution, `operator` with auth off) and the declared agent, if any.
CREATE TABLE IF NOT EXISTS operator_actions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  command        TEXT NOT NULL,
  -- The aggregate the command targeted: its base table (`pull_requests`, `plans`, `feature_runs`,
  -- `delivery_graph_runs`, …) or `instance` for a bare engine key. Run keys of different aggregates
  -- can collide (a delivery run may be keyed `o/r#1`), so a subject is (kind, key), never key alone.
  subject_kind   TEXT NOT NULL,
  subject_key    TEXT,
  actor          TEXT NOT NULL,
  declared_agent TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_actions_subject ON operator_actions (subject_kind, subject_key);
-- The web UI's "Declared agents" grid: every submit, answer and operator command that carried a
-- declared agent id, newest first, next to the RECORDED actor: the verified
-- caller with auth on; with auth off it is unauthenticated (NULL, `operator`, or a body-supplied agentId).
CREATE VIEW IF NOT EXISTS declared_agent_activity AS
  SELECT 'submit:' || kind || ':' || subject_key AS activity_key, 'submit ' || kind AS action, subject_key,
         submitted_by AS recorded_actor, declared_agent, submitted_at AS at
    FROM run_submitters WHERE declared_agent IS NOT NULL
  UNION ALL
  SELECT 'answer:' || id, 'answer ' || COALESCE(element_id, 'escalation'), user_task_key,
         actor_id, declared_agent, created_at
    FROM task_completions WHERE declared_agent IS NOT NULL
  UNION ALL
  SELECT 'command:' || id, command, subject_key, actor, declared_agent, created_at
    FROM operator_actions WHERE declared_agent IS NOT NULL;
