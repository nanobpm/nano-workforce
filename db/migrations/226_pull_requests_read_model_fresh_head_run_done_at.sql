-- Re-create the `pull_requests_read_model` VIEW so it re-exports the new base column
-- `fresh_head_run_done_at` (213, PR #1307 review) — the VIEW must pass through EVERY base
-- `pull_requests` column (app/pullRequestReadModel.test.ts DRIFT GUARD). A mechanical re-emission
-- of 212; the derived columns are unchanged.
-- No BEGIN/COMMIT (the runner wraps each file). Numbered after 213.
DROP VIEW IF EXISTS pull_requests_read_model;

CREATE VIEW pull_requests_read_model AS
SELECT
  pr.pr_key AS pr_key,
  pr.repo AS repo,
  pr.number AS number,
  pr.url AS url,
  pr.title AS title,
  pr.current_round AS current_round,
  pr.process_key AS process_key,
  pr.waiting_since AS waiting_since,
  pr.last_review_id AS last_review_id,
  pr.outcome AS outcome,
  pr.created_at AS created_at,
  pr.updated_at AS updated_at,
  pr.converged_at AS converged_at,
  pr.merged_at AS merged_at,
  pr.active_worker AS active_worker,
  pr.lease_until AS lease_until,
  pr.last_nudge_at AS last_nudge_at,
  pr.fresh_head_run_head AS fresh_head_run_head,
  pr.abandon_token AS abandon_token,
  pr.incident_key AS incident_key,
  pr.incident_type AS incident_type,
  pr.incident_since AS incident_since,
  pr.incident_message AS incident_message,
  pr.last_round_head AS last_round_head,
  pr.last_progress_job_key AS last_progress_job_key,
  pr.last_progress_result AS last_progress_result,
  pr.last_progress_agent_watermark AS last_progress_agent_watermark,
  pr.churn_escalated_round AS churn_escalated_round,
  pr.root_request_key AS root_request_key,
  pr.epic_phase_label AS epic_phase_label,
  pr.acknowledged_at AS acknowledged_at,
  pr.auto_resolve_escalations AS auto_resolve_escalations,
  pr.termination_reason AS termination_reason,
  pr.termination_process_key AS termination_process_key,
  pr.retire_pending_key AS retire_pending_key,
  pr.merge_requested AS merge_requested,
  pr.merge_human_approval AS merge_human_approval,
  pr.custom_instructions AS custom_instructions,
  pr.custom_instructions_text AS custom_instructions_text,
  pr.human_approval_submitted AS human_approval_submitted,
  pr.max_rounds AS max_rounds,
  pr.waiting_deps_since AS waiting_deps_since,
  pr.nwf_closed_at AS nwf_closed_at,
  pr.fresh_head_run_attempts AS fresh_head_run_attempts,
  pr.fresh_head_run_at AS fresh_head_run_at,
  pr.no_head_run_job_key AS no_head_run_job_key,
  pr.fresh_head_run_done_at AS fresh_head_run_done_at,
  CASE WHEN ((("pr"."derived_status" = 'merged') OR ("pr"."derived_status" = 'converged') OR ("pr"."derived_status" = 'abandoned') OR ("pr"."derived_status" = 'closed') OR ("pr"."derived_status" = 'failed')) AND ("pr"."acknowledged_at" = "pr"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN ((("pr"."derived_status" = 'merged') OR ("pr"."derived_status" = 'converged') OR ("pr"."derived_status" = 'abandoned') OR ("pr"."derived_status" = 'closed') OR ("pr"."derived_status" = 'failed')) AND (NOT COALESCE(COALESCE(("pr"."acknowledged_at" = "pr"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  CASE WHEN ((CASE WHEN (NOT COALESCE(("pr"."derived_status" IS NULL), 0)) THEN "pr"."derived_status" ELSE "pr"."status" END = 'abandoned') AND (NOT COALESCE(("cx"."cancelled_at" IS NULL), 0))) THEN 'cancelled' ELSE CASE WHEN (NOT COALESCE(("pr"."derived_status" IS NULL), 0)) THEN "pr"."derived_status" ELSE "pr"."status" END END AS status,
  "cx"."cancelled_by" AS cancelled_by,
  "cx"."cancelled_at" AS cancelled_at,
  "cx"."cancel_reason" AS cancel_reason
FROM pull_requests__tracking pr
LEFT JOIN delivery_graph_cancellations cx ON pr.process_key = cx.process_key;
