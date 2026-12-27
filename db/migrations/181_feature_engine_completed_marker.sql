-- 181_feature_engine_completed_marker.sql — issue #810 §B: engine-completion-gated dismissability.
-- `record-feature` writes `status=opened` BEFORE the feature instance has run its gateways to End, so a
-- raise-only / keyless `opened` row was briefly dismissable while its instance was still ACTIVE. The
-- poller now stamps `engine_completed_at` once it observes the instance settled, and the
-- `feature_read_model` VIEW gates an `opened` row's dismissability (`list_bucket`/`ack_open`) on that
-- marker — superseding the `converge=1 AND pr_key` mid-handoff heuristic (112/148). The VIEW is
-- re-created VERBATIM from 178 except the two regenerated derived columns (drift-guarded by
-- app/featureReadModel.test.ts). EXPAND only. No BEGIN/COMMIT (the runner wraps each file).

ALTER TABLE feature_runs ADD COLUMN engine_completed_at TEXT;

-- Mirrored through the `delivery_units` aggregate (ADR 0006, parity-tested in app/deliveryUnit.test.ts).
ALTER TABLE delivery_units ADD COLUMN engine_completed_at TEXT;

DROP TRIGGER IF EXISTS feature_runs__du_ai;
CREATE TRIGGER feature_runs__du_ai AFTER INSERT ON feature_runs
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, repo, issue_number, issue_url, title, base_branch, status, process_key, pr_key, converge, auto_merge, human_approval, auto_resolve_escalations, custom_instructions, engine_completed_at, active_worker, lease_until, outcome, delivery_label, pr_linked_pr_key, pr_link_want_pr_key, pr_link_lease_at, acknowledged_at, stage, stage_state, stage_skipped, attention, list_bucket, created_at, updated_at)
  VALUES ('feature:' || NEW.feature_key, 'feature', NEW.feature_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'running' THEN 'running' WHEN NEW.status = 'escalated' THEN 'escalated' WHEN NEW.status = 'opened' THEN 'opened' WHEN NEW.status = 'converging' THEN 'converging' WHEN NEW.status = 'awaiting_operator' THEN 'awaiting_operator' WHEN NEW.status = 'merged' THEN 'merged' WHEN NEW.status = 'converged' THEN 'converged' WHEN NEW.status = 'blocked' THEN 'blocked' WHEN NEW.status = 'skipped' THEN 'skipped' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'waiting_lock' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('opened', 'converging', 'merged', 'converged', 'blocked', 'skipped', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('running', 'escalated', 'awaiting_operator', 'waiting_lock') THEN 'dispatched' ELSE NULL END, NEW.repo, NEW.issue_number, NEW.issue_url, NEW.title, NEW.base_branch, NEW.status, NEW.process_key, NEW.pr_key, NEW.converge, NEW.auto_merge, NEW.human_approval, NEW.auto_resolve_escalations, NEW.custom_instructions, NEW.engine_completed_at, NEW.active_worker, NEW.lease_until, NEW.outcome, NEW.delivery_label, NEW.pr_linked_pr_key, NEW.pr_link_want_pr_key, NEW.pr_link_lease_at, NEW.acknowledged_at, NEW.stage, NEW.stage_state, NEW.stage_skipped, NEW.attention, NEW.list_bucket, NEW.created_at, NEW.updated_at);
END;

DROP TRIGGER IF EXISTS feature_runs__du_au;
CREATE TRIGGER feature_runs__du_au AFTER UPDATE ON feature_runs
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, repo, issue_number, issue_url, title, base_branch, status, process_key, pr_key, converge, auto_merge, human_approval, auto_resolve_escalations, custom_instructions, engine_completed_at, active_worker, lease_until, outcome, delivery_label, pr_linked_pr_key, pr_link_want_pr_key, pr_link_lease_at, acknowledged_at, stage, stage_state, stage_skipped, attention, list_bucket, created_at, updated_at)
  VALUES ('feature:' || NEW.feature_key, 'feature', NEW.feature_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'running' THEN 'running' WHEN NEW.status = 'escalated' THEN 'escalated' WHEN NEW.status = 'opened' THEN 'opened' WHEN NEW.status = 'converging' THEN 'converging' WHEN NEW.status = 'awaiting_operator' THEN 'awaiting_operator' WHEN NEW.status = 'merged' THEN 'merged' WHEN NEW.status = 'converged' THEN 'converged' WHEN NEW.status = 'blocked' THEN 'blocked' WHEN NEW.status = 'skipped' THEN 'skipped' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'waiting_lock' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('opened', 'converging', 'merged', 'converged', 'blocked', 'skipped', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('running', 'escalated', 'awaiting_operator', 'waiting_lock') THEN 'dispatched' ELSE NULL END, NEW.repo, NEW.issue_number, NEW.issue_url, NEW.title, NEW.base_branch, NEW.status, NEW.process_key, NEW.pr_key, NEW.converge, NEW.auto_merge, NEW.human_approval, NEW.auto_resolve_escalations, NEW.custom_instructions, NEW.engine_completed_at, NEW.active_worker, NEW.lease_until, NEW.outcome, NEW.delivery_label, NEW.pr_linked_pr_key, NEW.pr_link_want_pr_key, NEW.pr_link_lease_at, NEW.acknowledged_at, NEW.stage, NEW.stage_state, NEW.stage_skipped, NEW.attention, NEW.list_bucket, NEW.created_at, NEW.updated_at);
END;

DROP VIEW IF EXISTS feature_runs__units;
CREATE VIEW feature_runs__units AS
SELECT
  du.legacy_key AS feature_key,
  du.repo AS repo,
  du.issue_number AS issue_number,
  du.issue_url AS issue_url,
  du.base_branch AS base_branch,
  du.status AS status,
  du.process_key AS process_key,
  du.pr_key AS pr_key,
  du.converge AS converge,
  du.auto_merge AS auto_merge,
  du.human_approval AS human_approval,
  du.auto_resolve_escalations AS auto_resolve_escalations,
  du.custom_instructions AS custom_instructions,
  du.engine_completed_at AS engine_completed_at,
  du.active_worker AS active_worker,
  du.lease_until AS lease_until,
  du.outcome AS outcome,
  du.created_at AS created_at,
  du.updated_at AS updated_at,
  du.delivery_label AS delivery_label,
  du.pr_linked_pr_key AS pr_linked_pr_key,
  du.pr_link_want_pr_key AS pr_link_want_pr_key,
  du.pr_link_lease_at AS pr_link_lease_at,
  du.title AS title,
  du.acknowledged_at AS acknowledged_at,
  du.stage AS stage,
  du.stage_state AS stage_state,
  du.stage_skipped AS stage_skipped,
  du.attention AS attention,
  du.list_bucket AS list_bucket
FROM delivery_units du
WHERE du.kind = 'feature';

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
  CASE WHEN (((("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned') OR ("fr"."derived_status" = 'opened')) AND (NOT COALESCE(COALESCE((COALESCE(("fr"."derived_status" = 'opened'), 0) AND (NOT COALESCE(COALESCE(("fr"."engine_completed_at" = "fr"."engine_completed_at"), 0), 0))), 0), 0))) AND ("fr"."acknowledged_at" = "fr"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN (((("fr"."derived_status" = 'merged') OR ("fr"."derived_status" = 'converged') OR ("fr"."derived_status" = 'blocked') OR ("fr"."derived_status" = 'failed') OR ("fr"."derived_status" = 'skipped') OR ("fr"."derived_status" = 'abandoned') OR ("fr"."derived_status" = 'opened')) AND (NOT COALESCE(COALESCE((COALESCE(("fr"."derived_status" = 'opened'), 0) AND (NOT COALESCE(COALESCE(("fr"."engine_completed_at" = "fr"."engine_completed_at"), 0), 0))), 0), 0))) AND (NOT COALESCE(COALESCE(("fr"."acknowledged_at" = "fr"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  (SELECT s.timeout || ' (' || s.source || ')' || CASE WHEN s.implement_timeout IS NOT NULL THEN '; implement: ' || s.implement_timeout || ' (' || COALESCE(s.implement_source, 'default') || ')' ELSE '' END FROM run_agent_sla s WHERE s.subject_key = fr.feature_key) AS agent_sla
FROM feature_runs__tracking fr;
