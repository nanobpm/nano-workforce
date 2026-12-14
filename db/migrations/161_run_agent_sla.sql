-- 161_run_agent_sla.sql — issue #1160: per-run agent SLA override.
-- One row per run (a feature run's `feature_key` or a PR's `pr_key`) recording the EFFECTIVE agent
-- SLA it was seeded with and where that came from (`explicit` | `label:<name>` | `default`), so the
-- feature page shows it, the SLA escalation names it, and the merge stage re-seeds it.
-- The `feature_read_model` VIEW is re-created VERBATIM from 148 plus one display column `agent_sla`.
-- EXPAND only. No BEGIN/COMMIT (the runner wraps each file).

CREATE TABLE IF NOT EXISTS run_agent_sla (
  subject_key TEXT PRIMARY KEY COLLATE NOCASE,  -- owner/repo#N (feature run or PR)
  timeout     TEXT NOT NULL,                    -- ISO-8601 duration seeded as `agentSlaTimeout`
  source      TEXT NOT NULL,                    -- 'explicit' | 'label:<name>' | 'default'
  updated_at  TEXT NOT NULL
);

DROP VIEW IF EXISTS feature_read_model;

CREATE VIEW feature_read_model AS
SELECT
  fr.feature_key AS feature_key,
  fr.repo AS repo,
  fr.issue_number AS issue_number,
  fr.issue_url AS issue_url,
  fr.title AS title,
  fr.base_branch AS base_branch,
  fr.status AS status,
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
  CASE WHEN (("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged')) THEN 'ok' WHEN ("fr"."derived_status" = 'blocked') THEN 'blocked' WHEN (("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned')) THEN 'failed' ELSE NULL END AS stage_state,
  CASE WHEN (NOT COALESCE("fr"."converge", 0)) THEN 'Converging Merging' WHEN (NOT COALESCE("fr"."auto_merge", 0)) THEN 'Merging' ELSE '' END AS stage_skipped,
  CASE WHEN EXISTS (SELECT 1 FROM "user_tasks" AS "__urban_proj_0" WHERE (("__urban_proj_0"."subject_type" = 'feature') AND ("__urban_proj_0"."subject_key" = "fr"."feature_key") AND ("__urban_proj_0"."element_id" = 'feature-blocked'))) THEN 'blocked' WHEN EXISTS (SELECT 1 FROM "user_tasks" AS "__urban_proj_0" WHERE (("__urban_proj_0"."subject_type" = 'feature') AND ("__urban_proj_0"."subject_key" = "fr"."feature_key") AND ("__urban_proj_0"."element_id" = 'feature-escalation'))) THEN '⚠' ELSE NULL END AS attention,
  CASE WHEN (((("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned') OR ("fr"."derived_status" = 'opened')) AND (NOT COALESCE(COALESCE((COALESCE(("fr"."derived_status" = 'opened'), 0) AND COALESCE(("fr"."converge" = 1), 0) AND COALESCE(("fr"."pr_key" = "fr"."pr_key"), 0)), 0), 0))) AND ("fr"."acknowledged_at" = "fr"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN (((("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned') OR ("fr"."derived_status" = 'opened')) AND (NOT COALESCE(COALESCE((COALESCE(("fr"."derived_status" = 'opened'), 0) AND COALESCE(("fr"."converge" = 1), 0) AND COALESCE(("fr"."pr_key" = "fr"."pr_key"), 0)), 0), 0))) AND (NOT COALESCE(COALESCE(("fr"."acknowledged_at" = "fr"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  (SELECT s.timeout || ' (' || s.source || ')' FROM run_agent_sla s WHERE s.subject_key = fr.feature_key) AS agent_sla
FROM feature_runs__tracking fr;
