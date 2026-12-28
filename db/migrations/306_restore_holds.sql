-- 306_restore_holds.sql — issue #2041: the runs held after a restore (app/restoreHolds.ts). EXPAND only (two new
-- tables, new triggers).
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.

-- The runs the catch-up would have had to guess about. A held run is suspended on the engine and its row says
-- `held` until an operator resumes or cancels it. One row per tracked row of the run, plus one for the root
-- instance even when the app has no row for it.
CREATE TABLE IF NOT EXISTS restore_holds (
  hold_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  root_key       TEXT NOT NULL,             -- the run's root process instance: what resume and cancel act on
  process_key    TEXT NOT NULL,             -- the instance this row's record belongs to (the root or a child)
  process_id     TEXT NOT NULL,
  table_name     TEXT NOT NULL DEFAULT '',  -- '': the app has no row for this instance
  row_key        TEXT,
  repo           TEXT,                      -- no new lock is granted here while the hold is open ('*': anywhere)
  live           INTEGER NOT NULL,          -- 0: the instance has ended, so the run can only be cancelled
  lock_run_key   TEXT,                      -- set: resuming must first take this repo lock
  run_key        TEXT,                      -- the run's lock identity, for a resume that asks for an exclusive lock
  exclusive      INTEGER NOT NULL DEFAULT 0,
  reason         TEXT NOT NULL,
  resume_status  TEXT,                      -- the row's status once resumed (NULL: cannot be resumed)
  state          TEXT NOT NULL DEFAULT 'open',  -- open -> resuming -> resolved
  resolution     TEXT,                      -- resumed | cancelled | ended | superseded
  resolved_by    TEXT,
  held_at        TEXT NOT NULL,
  resolved_at    TEXT,
  UNIQUE (process_key, table_name)
);

-- Every instance the app suspended for a hold, recorded BEFORE it is suspended. The engine's searches can be out
-- of date, so a resume goes by this list and not only by what a search shows at that moment.
CREATE TABLE IF NOT EXISTS restore_held_instances (
  process_key  TEXT PRIMARY KEY,
  root_key     TEXT NOT NULL,             -- restore_holds.root_key
  recorded_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS restore_held_instances_root ON restore_held_instances (root_key);

-- The one guard that keeps every poller and worker off a held row: its status only changes to a terminal one
-- (the run was cancelled or is gone) until the operator resumes it.
CREATE TRIGGER IF NOT EXISTS restore_hold_pull_requests BEFORE UPDATE OF status ON pull_requests
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'pull_requests' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_feature_runs BEFORE UPDATE OF status ON feature_runs
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'feature_runs' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_plans BEFORE UPDATE OF status ON plans
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'plans' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_triage_runs BEFORE UPDATE OF status ON triage_runs
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'triage_runs' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_batch_runs BEFORE UPDATE OF status ON batch_runs
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'batch_runs' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_release_gates BEFORE UPDATE OF status ON release_gates
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'release_gates' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_delivery_graph_runs BEFORE UPDATE OF status ON delivery_graph_runs
WHEN OLD.status = 'held' AND NEW.status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'delivery_graph_runs' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_plan_conformance BEFORE UPDATE OF review_status ON plan_conformance
WHEN OLD.review_status = 'held' AND NEW.review_status NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'plan_conformance' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;
CREATE TRIGGER IF NOT EXISTS restore_hold_feature_prerequisites BEFORE UPDATE OF state ON feature_prerequisites
WHEN OLD.state = 'held' AND NEW.state NOT IN ('held', 'abandoned', 'cancelled', 'orphaned')
  AND EXISTS (SELECT 1 FROM restore_holds WHERE table_name = 'feature_prerequisites' AND process_key = OLD.process_key AND state = 'open')
BEGIN SELECT RAISE(IGNORE); END;

-- `held` is a live, dispatched state that maps to the canonical delivery-unit status `waiting`. The sync triggers
-- are re-created verbatim plus that one arm (parity-tested in app/deliveryUnit.test.ts).

DROP TRIGGER IF EXISTS feature_runs__du_ai;
CREATE TRIGGER feature_runs__du_ai AFTER INSERT ON feature_runs
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, repo, issue_number, issue_url, title, base_branch, status, process_key, pr_key, converge, auto_merge, human_approval, auto_resolve_escalations, custom_instructions, launched_at, restarts, engine_completed_at, active_worker, lease_until, outcome, delivery_label, pr_linked_pr_key, pr_link_want_pr_key, pr_link_lease_at, acknowledged_at, stage, stage_state, stage_skipped, attention, list_bucket, created_at, updated_at)
  VALUES ('feature:' || NEW.feature_key, 'feature', NEW.feature_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'running' THEN 'running' WHEN NEW.status = 'escalated' THEN 'escalated' WHEN NEW.status = 'opened' THEN 'opened' WHEN NEW.status = 'converging' THEN 'converging' WHEN NEW.status = 'awaiting_operator' THEN 'awaiting_operator' WHEN NEW.status = 'merged' THEN 'merged' WHEN NEW.status = 'converged' THEN 'converged' WHEN NEW.status = 'blocked' THEN 'blocked' WHEN NEW.status = 'skipped' THEN 'skipped' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'waiting_lock' THEN 'waiting' WHEN NEW.status = 'held' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('opened', 'converging', 'merged', 'converged', 'blocked', 'skipped', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('running', 'escalated', 'awaiting_operator', 'waiting_lock', 'held') THEN 'dispatched' ELSE NULL END, NEW.repo, NEW.issue_number, NEW.issue_url, NEW.title, NEW.base_branch, NEW.status, NEW.process_key, NEW.pr_key, NEW.converge, NEW.auto_merge, NEW.human_approval, NEW.auto_resolve_escalations, NEW.custom_instructions, NEW.launched_at, NEW.restarts, NEW.engine_completed_at, NEW.active_worker, NEW.lease_until, NEW.outcome, NEW.delivery_label, NEW.pr_linked_pr_key, NEW.pr_link_want_pr_key, NEW.pr_link_lease_at, NEW.acknowledged_at, NEW.stage, NEW.stage_state, NEW.stage_skipped, NEW.attention, NEW.list_bucket, NEW.created_at, NEW.updated_at);
END;

DROP TRIGGER IF EXISTS feature_runs__du_au;
CREATE TRIGGER feature_runs__du_au AFTER UPDATE ON feature_runs
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, repo, issue_number, issue_url, title, base_branch, status, process_key, pr_key, converge, auto_merge, human_approval, auto_resolve_escalations, custom_instructions, launched_at, restarts, engine_completed_at, active_worker, lease_until, outcome, delivery_label, pr_linked_pr_key, pr_link_want_pr_key, pr_link_lease_at, acknowledged_at, stage, stage_state, stage_skipped, attention, list_bucket, created_at, updated_at)
  VALUES ('feature:' || NEW.feature_key, 'feature', NEW.feature_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'running' THEN 'running' WHEN NEW.status = 'escalated' THEN 'escalated' WHEN NEW.status = 'opened' THEN 'opened' WHEN NEW.status = 'converging' THEN 'converging' WHEN NEW.status = 'awaiting_operator' THEN 'awaiting_operator' WHEN NEW.status = 'merged' THEN 'merged' WHEN NEW.status = 'converged' THEN 'converged' WHEN NEW.status = 'blocked' THEN 'blocked' WHEN NEW.status = 'skipped' THEN 'skipped' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'waiting_lock' THEN 'waiting' WHEN NEW.status = 'held' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('opened', 'converging', 'merged', 'converged', 'blocked', 'skipped', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('running', 'escalated', 'awaiting_operator', 'waiting_lock', 'held') THEN 'dispatched' ELSE NULL END, NEW.repo, NEW.issue_number, NEW.issue_url, NEW.title, NEW.base_branch, NEW.status, NEW.process_key, NEW.pr_key, NEW.converge, NEW.auto_merge, NEW.human_approval, NEW.auto_resolve_escalations, NEW.custom_instructions, NEW.launched_at, NEW.restarts, NEW.engine_completed_at, NEW.active_worker, NEW.lease_until, NEW.outcome, NEW.delivery_label, NEW.pr_linked_pr_key, NEW.pr_link_want_pr_key, NEW.pr_link_lease_at, NEW.acknowledged_at, NEW.stage, NEW.stage_state, NEW.stage_skipped, NEW.attention, NEW.list_bucket, NEW.created_at, NEW.updated_at);
END;

DROP TRIGGER IF EXISTS plans__du_ai;
CREATE TRIGGER plans__du_ai AFTER INSERT ON plans
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, repo, issue_number, issue_url, title, status, task_count, process_key, outcome, gate_wave, blackboard_token, retro_started_at, base_branch, epic_phase, promotion_pr, promotion_state, acknowledged_at, list_bucket, ack_open, wait_gate, wait_gate_label, bound_artifacts, auto_resolve_escalations, auto_merge, created_at, updated_at)
  VALUES ('epic:' || NEW.plan_key, 'epic', NEW.plan_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'planning' THEN 'requested' WHEN NEW.status = 'dispatched' THEN 'running' WHEN NEW.status = 'done' THEN 'done' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'held' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('planning') THEN 'pending' WHEN NEW.status IN ('done', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('dispatched', 'held') THEN 'dispatched' ELSE NULL END, NEW.repo, NEW.issue_number, NEW.issue_url, NEW.title, NEW.status, NEW.task_count, NEW.process_key, NEW.outcome, NEW.gate_wave, NEW.blackboard_token, NEW.retro_started_at, NEW.base_branch, NEW.epic_phase, NEW.promotion_pr, NEW.promotion_state, NEW.acknowledged_at, NEW.list_bucket, NEW.ack_open, NEW.wait_gate, NEW.wait_gate_label, NEW.bound_artifacts, NEW.auto_resolve_escalations, NEW.auto_merge, NEW.created_at, NEW.updated_at);
END;

DROP TRIGGER IF EXISTS plans__du_au;
CREATE TRIGGER plans__du_au AFTER UPDATE ON plans
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, repo, issue_number, issue_url, title, status, task_count, process_key, outcome, gate_wave, blackboard_token, retro_started_at, base_branch, epic_phase, promotion_pr, promotion_state, acknowledged_at, list_bucket, ack_open, wait_gate, wait_gate_label, bound_artifacts, auto_resolve_escalations, auto_merge, created_at, updated_at)
  VALUES ('epic:' || NEW.plan_key, 'epic', NEW.plan_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'planning' THEN 'requested' WHEN NEW.status = 'dispatched' THEN 'running' WHEN NEW.status = 'done' THEN 'done' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'held' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('planning') THEN 'pending' WHEN NEW.status IN ('done', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('dispatched', 'held') THEN 'dispatched' ELSE NULL END, NEW.repo, NEW.issue_number, NEW.issue_url, NEW.title, NEW.status, NEW.task_count, NEW.process_key, NEW.outcome, NEW.gate_wave, NEW.blackboard_token, NEW.retro_started_at, NEW.base_branch, NEW.epic_phase, NEW.promotion_pr, NEW.promotion_state, NEW.acknowledged_at, NEW.list_bucket, NEW.ack_open, NEW.wait_gate, NEW.wait_gate_label, NEW.bound_artifacts, NEW.auto_resolve_escalations, NEW.auto_merge, NEW.created_at, NEW.updated_at);
END;

DROP TRIGGER IF EXISTS delivery_graph_runs__du_ai;
CREATE TRIGGER delivery_graph_runs__du_ai AFTER INSERT ON delivery_graph_runs
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, process_key, process_definition_id, digest, status, side_effecting, node_count, human_node_count, side_effect_count, title, phase, phase_node_id, human_labels, acknowledged_at, auto_resolve_escalations, incident_key, incident_type, incident_message, incident_since, engine_mismatch, created_at, updated_at)
  VALUES ('delivery-graph:' || NEW.run_key, 'delivery-graph', NEW.run_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'awaiting-approval' THEN 'requested' WHEN NEW.status = 'running' THEN 'running' WHEN NEW.status = 'done' THEN 'done' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'held' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('awaiting-approval') THEN 'pending' WHEN NEW.status IN ('done', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('running', 'held') THEN 'dispatched' ELSE NULL END, NEW.process_key, NEW.process_definition_id, NEW.digest, NEW.status, NEW.side_effecting, NEW.node_count, NEW.human_node_count, NEW.side_effect_count, NEW.title, NEW.phase, NEW.phase_node_id, NEW.human_labels, NEW.acknowledged_at, NEW.auto_resolve_escalations, NEW.incident_key, NEW.incident_type, NEW.incident_message, NEW.incident_since, NEW.engine_mismatch, NEW.created_at, NEW.updated_at);
END;

DROP TRIGGER IF EXISTS delivery_graph_runs__du_au;
CREATE TRIGGER delivery_graph_runs__du_au AFTER UPDATE ON delivery_graph_runs
BEGIN
  INSERT OR REPLACE INTO delivery_units (unit_id, kind, legacy_key, legacy_id, parent_unit_id, node_index, delivery_status, dispatch_status, process_key, process_definition_id, digest, status, side_effecting, node_count, human_node_count, side_effect_count, title, phase, phase_node_id, human_labels, acknowledged_at, auto_resolve_escalations, incident_key, incident_type, incident_message, incident_since, engine_mismatch, created_at, updated_at)
  VALUES ('delivery-graph:' || NEW.run_key, 'delivery-graph', NEW.run_key, NULL, NULL, NULL, CASE WHEN NEW.status = 'awaiting-approval' THEN 'requested' WHEN NEW.status = 'running' THEN 'running' WHEN NEW.status = 'done' THEN 'done' WHEN NEW.status = 'failed' THEN 'failed' WHEN NEW.status = 'abandoned' THEN 'abandoned' WHEN NEW.status = 'held' THEN 'waiting' ELSE NULL END, CASE WHEN NEW.status IN ('awaiting-approval') THEN 'pending' WHEN NEW.status IN ('done', 'failed', 'abandoned') THEN 'settled' WHEN NEW.status IN ('running', 'held') THEN 'dispatched' ELSE NULL END, NEW.process_key, NEW.process_definition_id, NEW.digest, NEW.status, NEW.side_effecting, NEW.node_count, NEW.human_node_count, NEW.side_effect_count, NEW.title, NEW.phase, NEW.phase_node_id, NEW.human_labels, NEW.acknowledged_at, NEW.auto_resolve_escalations, NEW.incident_key, NEW.incident_type, NEW.incident_message, NEW.incident_since, NEW.engine_mismatch, NEW.created_at, NEW.updated_at);
END;
