-- Issue #895: the Auto-resolutions view linked subjects only through `subject_url`, which for a
-- delivery subject is usually NULL, so most delivery auto-resolutions had no link back to their run.
-- Re-create the read-model VIEW (forward-only; migration 123 is immutable) to project
-- `delivery_run_key` (the delivery-graph run key for a delivery subject, NULL otherwise), keyed for
-- the `delivery-graph-detail` page link. No table change.

DROP VIEW IF EXISTS escalation_auto_resolutions__read_model;
CREATE VIEW escalation_auto_resolutions__read_model AS
SELECT
  id,
  user_task_key,
  escalation_kind,
  element_id,
  subject_type,
  subject_key,
  subject_url,
  -- Issue #895: a delivery subject has no external URL most of the time (`subject_url` is set only when
  -- the node prompt embeds one), so project its delivery-run key for an in-app link to the
  -- delivery-graph detail page. NULL for every non-delivery subject (PRs keep linking via subject_url).
  CASE WHEN subject_type = 'delivery' THEN subject_key END AS delivery_run_key,
  process_instance_key,
  -- The cockpit "Agent" transcript link keys on `process_key` (the #833 invariant: every Agent →
  -- cockpit link uses keyField `process_key`). The ANSWERING agent ran under `steward_instance_key`
  -- (the steward process), NOT `process_instance_key` (the escalated SUBJECT's process), so project
  -- the steward key under the canonical `process_key` name for that link (issue #889 review).
  steward_instance_key AS process_key,
  question,
  options,
  outcome,
  submitted_variables,
  selected_option,
  rationale,
  evidence,
  steward_instance_key,
  agent_job_key,
  worker,
  model,
  created_at,
  review_state,
  reviewed_by,
  reviewed_at,
  review_note,
  CASE WHEN review_state = 'pending' THEN 1 ELSE 0 END AS pending_review
FROM escalation_auto_resolutions
WHERE outcome IN ('resolved', 'abstained');
