-- Issue #1494: re-create `delivery_graph_read_model` over 212's `engine_mismatch` flag. The effective
-- status folds the flag over the tracking VIEW's terminal edge (a mismatched `running` row never renders
-- Done/abandoned), and `park_label` surfaces the mismatch phase so the run UI shows the warning. The
-- derived columns are emitted VERBATIM from app/deliveryGraphReadModel.ts (drift-guarded); the FROM/JOINs
-- are unchanged from 149. No BEGIN/COMMIT (the runner wraps each file). Numbered after 212.

DROP VIEW IF EXISTS delivery_graph_read_model;

CREATE VIEW delivery_graph_read_model AS
SELECT
  dg.run_key AS run_key,
  dg.process_key AS process_key,
  dg.process_definition_id AS process_definition_id,
  dg.digest AS digest,
  dg.side_effecting AS side_effecting,
  dg.node_count AS node_count,
  dg.human_node_count AS human_node_count,
  dg.side_effect_count AS side_effect_count,
  dg.title AS title,
  dg.phase AS phase,
  dg.phase_node_id AS phase_node_id,
  dg.human_labels AS human_labels,
  dg.created_at AS created_at,
  dg.updated_at AS updated_at,
  dg.acknowledged_at AS acknowledged_at,
  dg.auto_resolve_escalations AS auto_resolve_escalations,
  dg.incident_key AS incident_key,
  dg.incident_type AS incident_type,
  dg.incident_message AS incident_message,
  dg.incident_since AS incident_since,
  dg.engine_mismatch AS engine_mismatch,
  CASE WHEN ((CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'abandoned') AND (NOT COALESCE(("cx"."cancelled_at" IS NULL), 0))) THEN 'cancelled' ELSE CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END END AS status,
  CASE WHEN (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'done') THEN 'Done' WHEN ((CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'failed') OR (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'abandoned')) THEN 'Done' WHEN (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'awaiting-approval') THEN 'Requested' WHEN (COALESCE("pc"."prs_in_flight", 0) > 0) THEN 'Converging' ELSE 'Implementing' END AS stage,
  CASE WHEN (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'done') THEN 'ok' WHEN (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'failed') THEN 'failed' ELSE NULL END AS stage_state,
  CASE WHEN (((CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'done') OR (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'failed') OR (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'abandoned')) AND ("dg"."acknowledged_at" = "dg"."acknowledged_at")) THEN 'history' ELSE 'active' END AS list_bucket,
  CASE WHEN (((CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'done') OR (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'failed') OR (CASE WHEN (("dg"."status" = 'running') AND (NOT COALESCE(("dg"."engine_mismatch" IS NULL), 0))) THEN 'running' ELSE "dg"."derived_status" END = 'abandoned')) AND (NOT COALESCE(COALESCE(("dg"."acknowledged_at" = "dg"."acknowledged_at"), 0), 0))) THEN 1 ELSE 0 END AS ack_open,
  "cx"."cancelled_by" AS cancelled_by,
  "cx"."cancelled_at" AS cancelled_at,
  "cx"."cancel_reason" AS cancel_reason,
  CASE WHEN dg.phase_node_id IS NOT NULL OR (dg.status = 'running' AND dg.engine_mismatch IS NOT NULL) THEN dg.phase ELSE NULL END AS park_label
FROM delivery_graph_runs__tracking dg
LEFT JOIN delivery_graph_pr_counts pc ON dg.run_key = pc.root_request_key
LEFT JOIN delivery_graph_cancellations cx ON dg.process_key = cx.process_key;
