-- 174_backfill_agent_job_attempts.sql — issue #1262: seed `agent_job_attempts` (171) from the existing
-- activation ledger (119) on upgrade.
--
-- Without this, an install upgraded with jobs in flight starts `agent_job_attempts` empty, so the
-- poller's first sight of each live job records `first_seen_at = now` — losing a queued job's known
-- age and recording an already-running job as freshly started with zero wait. The ledger row of each
-- job's CURRENT attempt (`job_key`) already carries its true timestamps and worker; copy them. Rows
-- without a job key cannot be matched to an attempt and are skipped; an existing attempt row is never
-- overwritten (INSERT OR IGNORE), so this is safe on a fresh DB and idempotent. The delivery-graph
-- `@<el>` qualifier is stripped to the plain job type, as `recordAgentJobAttempt` does.
--
-- EXPAND (additive) only: data backfill, no schema change. The runner wraps each file in its own
-- transaction, so this file must NOT contain BEGIN/COMMIT.
INSERT OR IGNORE INTO agent_job_attempts
  (job_key, process_instance_key, job_type, first_seen_at, activated_at, worker, updated_at)
SELECT
  job_key,
  process_instance_key,
  CASE WHEN instr(job_type, '@') > 0 THEN substr(job_type, 1, instr(job_type, '@') - 1) ELSE job_type END,
  first_seen_at,
  activated_at,
  worker,
  updated_at
FROM agent_job_activations
WHERE job_key IS NOT NULL AND job_key <> '';
