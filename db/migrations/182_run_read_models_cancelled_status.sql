-- Fold operator-cancel provenance into the feature / plan(epic) / PR read models (issue #995).
--
-- #994 (migrations 143-146) added `run_cancellations` + the `delivery_graph_cancellations` rollup VIEW
-- (one committed row per cancelled process key) and folded it into `delivery_graph_read_model` only.
-- This re-creates the other three run read-model VIEWs with the SAME fold: `status` is now a DERIVED
-- column — the terminal-folded status, promoted from `abandoned` to `cancelled` when the operator
-- cancel door committed a cancellation for the run's process key — plus `cancelled_by` /
-- `cancelled_at` / `cancel_reason`. The ONE rule is `cancelledStatusExpr` (app/runTerminal.ts), the
-- SQL twin of `effectiveTerminalStatus`.
--
-- Every DERIVED column is emitted VERBATIM from its declaration (app/featureReadModel.ts,
-- app/planReadModel.ts, app/pullRequestReadModel.ts — `sqlSelectFor`); every other column, FROM and
-- JOIN is unchanged from 181 / 150 / 155 (the feature VIEW keeps 181's
-- engine_completed_at-gated list_bucket / ack_open). The drift guards point at THIS migration. Forward-only
-- DROP+CREATE; no BEGIN/COMMIT (the runner wraps each file).

DROP VIEW IF EXISTS feature_read_model;
DROP VIEW IF EXISTS plan_read_model;
DROP VIEW IF EXISTS pull_requests_read_model;

CREATE VIEW feature_read_model AS
SELECT
  fr.feature_key AS feature_key,
  fr.repo AS repo,
  fr.issue_number AS issue_number,
  fr.issue_url AS issue_url,
  fr.title AS title,
  fr.base_branch AS base_branch,
  fr.process_key AS process_key,
  fr.pr_key AS pr_key,
  fr.converge AS converge,
  fr.auto_merge AS auto_merge,
  fr.outcome AS outcome,
  fr.delivery_label AS delivery_label,
  fr.acknowledged_at AS acknowledged_at,
  fr.created_at AS created_at,
  fr.updated_at AS updated_at,
  CASE WHEN (("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned')) THEN 'Done' WHEN ("fr"."derived_status" = 'converging') THEN 'Converging' WHEN (("fr"."pr_key" <> '') OR ("fr"."derived_status" = 'opened')) THEN 'PR open' WHEN (("fr"."derived_status" = 'running') OR ("fr"."derived_status" = 'escalated') OR ("fr"."derived_status" = 'awaiting_operator')) THEN 'Implementing' ELSE 'Requested' END AS stage,
  CASE WHEN (CASE WHEN (("fr"."derived_status" = 'abandoned') AND (NOT COALESCE(("cx"."cancelled_at" IS NULL), 0))) THEN 'cancelled' ELSE "fr"."derived_status" END = 'cancelled') THEN NULL WHEN (("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged')) THEN 'ok' WHEN ("fr"."derived_status" = 'blocked') THEN 'blocked' WHEN (("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned')) THEN 'failed' ELSE NULL END AS stage_state,
  CASE WHEN (NOT COALESCE("fr"."converge", 0)) THEN 'Converging Merging' WHEN (NOT COALESCE("fr"."auto_merge", 0)) THEN 'Merging' ELSE '' END AS stage_skipped,
  CASE WHEN EXISTS (SELECT 1 FROM "user_tasks" AS "__urban_proj_0" WHERE (("__urban_proj_0"."subject_type" = 'feature') AND ("__urban_proj_0"."subject_key" = "fr"."feature_key") AND ("__urban_proj_0"."element_id" = 'feature-blocked'))) THEN 'blocked' WHEN EXISTS (SELECT 1 FROM "user_tasks" AS "__urban_proj_0" WHERE (("__urban_proj_0"."subject_type" = 'feature') AND ("__urban_proj_0"."subject_key" = "fr"."feature_key") AND ("__urban_proj_0"."element_id" = 'feature-escalation'))) THEN '⚠' ELSE NULL END AS attention,
  CASE WHEN (((("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned') OR ("fr"."derived_status" = 'opened')) AND (NOT COALESCE(COALESCE((COALESCE(("fr"."derived_status" = 'opened'), 0) AND (NOT COALESCE(COALESCE(("fr"."engine_completed_at" = "fr"."engine_completed_at"), 0), 0))), 0), 0))) AND ("fr"."acknowledged_at" = "fr"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN (((("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned') OR ("fr"."derived_status" = 'opened')) AND (NOT COALESCE(COALESCE((COALESCE(("fr"."derived_status" = 'opened'), 0) AND (NOT COALESCE(COALESCE(("fr"."engine_completed_at" = "fr"."engine_completed_at"), 0), 0))), 0), 0))) AND (NOT COALESCE(COALESCE(("fr"."acknowledged_at" = "fr"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  (SELECT s.timeout || ' (' || s.source || ')' || CASE WHEN s.implement_timeout IS NOT NULL THEN '; implement: ' || s.implement_timeout || ' (' || COALESCE(s.implement_source, 'default') || ')' ELSE '' END FROM run_agent_sla s WHERE s.subject_key = fr.feature_key) AS agent_sla,
  CASE WHEN (("fr"."derived_status" = 'abandoned') AND (NOT COALESCE(("cx"."cancelled_at" IS NULL), 0))) THEN 'cancelled' ELSE "fr"."derived_status" END AS status,
  "cx"."cancelled_by" AS cancelled_by,
  "cx"."cancelled_at" AS cancelled_at,
  "cx"."cancel_reason" AS cancel_reason
FROM feature_runs__tracking fr
LEFT JOIN delivery_graph_cancellations cx ON fr.process_key = cx.process_key;

CREATE VIEW plan_read_model AS
SELECT
  pl.plan_key AS plan_key,
  pl.repo AS repo,
  pl.issue_number AS issue_number,
  pl.issue_url AS issue_url,
  pl.title AS title,
  pl.task_count AS task_count,
  pl.process_key AS process_key,
  pl.outcome AS outcome,
  pl.updated_at AS updated_at,
  pl.epic_phase AS epic_phase,
  pl.base_branch AS base_branch,
  pl.wait_gate_label AS wait_gate_label,
  pl.bound_artifacts AS bound_artifacts,
  pl.promotion_pr AS promotion_pr,
  pl.promotion_state AS promotion_state,
  pl.acknowledged_at AS acknowledged_at,
  CASE WHEN ((NOT COALESCE(COALESCE(("pl"."status" = 'done'), 0), 0)) OR (COALESCE("dc"."prs_opened", 0) = 0)) THEN NULL WHEN (COALESCE("dc"."prs_in_flight", 0) > 0) THEN 'converging' WHEN (COALESCE("dc"."prs_merged", 0) = COALESCE("dc"."prs_opened", 0)) THEN 'landed' ELSE NULL END AS delivery,
  "wp"."wave_count" AS wave_count,
  "wp"."current_wave" AS current_wave,
  CASE WHEN (((("pl"."derived_status" = 'done') OR ("pl"."derived_status" = 'failed') OR ("pl"."derived_status" = 'abandoned')) AND (NOT COALESCE(COALESCE((CASE WHEN ((NOT COALESCE(COALESCE(("pl"."status" = 'done'), 0), 0)) OR (COALESCE("dc"."prs_opened", 0) = 0)) THEN NULL WHEN (COALESCE("dc"."prs_in_flight", 0) > 0) THEN 'converging' WHEN (COALESCE("dc"."prs_merged", 0) = COALESCE("dc"."prs_opened", 0)) THEN 'landed' ELSE NULL END = 'converging'), 0), 0))) AND ("pl"."acknowledged_at" = "pl"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN (((("pl"."derived_status" = 'done') OR ("pl"."derived_status" = 'failed') OR ("pl"."derived_status" = 'abandoned')) AND (NOT COALESCE(COALESCE((CASE WHEN ((NOT COALESCE(COALESCE(("pl"."status" = 'done'), 0), 0)) OR (COALESCE("dc"."prs_opened", 0) = 0)) THEN NULL WHEN (COALESCE("dc"."prs_in_flight", 0) > 0) THEN 'converging' WHEN (COALESCE("dc"."prs_merged", 0) = COALESCE("dc"."prs_opened", 0)) THEN 'landed' ELSE NULL END = 'converging'), 0), 0))) AND (NOT COALESCE(COALESCE(("pl"."acknowledged_at" = "pl"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  CASE
    WHEN pl.status IS NOT 'done' OR COALESCE(dc.prs_opened, 0) = 0 THEN NULL
    WHEN COALESCE(dc.prs_in_flight, 0) > 0 THEN dc.prs_merged || '/' || dc.prs_opened || ' slices merged, ' || dc.prs_in_flight || ' converging'
    WHEN dc.prs_merged = dc.prs_opened THEN dc.prs_opened || '/' || dc.prs_opened || ' slices merged'
    ELSE NULL
  END AS delivery_label,
  (wp.current_wave + 1) || '/' || wp.wave_count AS wave_label,
  CASE WHEN ((CASE WHEN (NOT COALESCE(("pl"."derived_status" IS NULL), 0)) THEN "pl"."derived_status" ELSE "pl"."status" END = 'abandoned') AND (NOT COALESCE(("cx"."cancelled_at" IS NULL), 0))) THEN 'cancelled' ELSE CASE WHEN (NOT COALESCE(("pl"."derived_status" IS NULL), 0)) THEN "pl"."derived_status" ELSE "pl"."status" END END AS status,
  "cx"."cancelled_by" AS cancelled_by,
  "cx"."cancelled_at" AS cancelled_at,
  "cx"."cancel_reason" AS cancel_reason
FROM plans__tracking pl
LEFT JOIN plan_delivery_counts dc ON pl.plan_key = dc.plan_key
LEFT JOIN plan_wave_progress wp ON pl.plan_key = wp.plan_key
LEFT JOIN delivery_graph_cancellations cx ON pl.process_key = cx.process_key;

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
  CASE WHEN ((("pr"."derived_status" = 'merged') OR ("pr"."derived_status" = 'converged') OR ("pr"."derived_status" = 'abandoned') OR ("pr"."derived_status" = 'closed') OR ("pr"."derived_status" = 'failed')) AND ("pr"."acknowledged_at" = "pr"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN ((("pr"."derived_status" = 'merged') OR ("pr"."derived_status" = 'converged') OR ("pr"."derived_status" = 'abandoned') OR ("pr"."derived_status" = 'closed') OR ("pr"."derived_status" = 'failed')) AND (NOT COALESCE(COALESCE(("pr"."acknowledged_at" = "pr"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  CASE WHEN ((CASE WHEN (NOT COALESCE(("pr"."derived_status" IS NULL), 0)) THEN "pr"."derived_status" ELSE "pr"."status" END = 'abandoned') AND (NOT COALESCE(("cx"."cancelled_at" IS NULL), 0))) THEN 'cancelled' ELSE CASE WHEN (NOT COALESCE(("pr"."derived_status" IS NULL), 0)) THEN "pr"."derived_status" ELSE "pr"."status" END END AS status,
  "cx"."cancelled_by" AS cancelled_by,
  "cx"."cancelled_at" AS cancelled_at,
  "cx"."cancel_reason" AS cancel_reason
FROM pull_requests__tracking pr
LEFT JOIN delivery_graph_cancellations cx ON pr.process_key = cx.process_key;
