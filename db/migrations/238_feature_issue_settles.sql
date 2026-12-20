-- Issue #1511: an issue left open after its feature run delivered wedges every readiness gate on it.
-- The poller starts one `issue-delivery-settle` instance per MERGED feature-run incarnation and records
-- it here; the row is both the once-only claim and the subject link for that instance's escalation.
-- `settle_key` is the engine instance key, or the transient claim `starting` while it is created.
-- A separate table (not a feature_runs column) keeps the delivery_units mirror untouched. EXPAND only.
CREATE TABLE IF NOT EXISTS feature_issue_settles (
  feature_key TEXT NOT NULL,
  run_process_key TEXT NOT NULL,
  settle_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (feature_key, run_process_key)
);
CREATE INDEX IF NOT EXISTS feature_issue_settles_settle_key ON feature_issue_settles(settle_key);
-- Runs already merged before this release are not retro-settled.
INSERT OR IGNORE INTO feature_issue_settles (feature_key, run_process_key, settle_key, created_at)
SELECT feature_key, process_key, 'pre-1511', datetime('now') FROM feature_runs WHERE status = 'merged' AND process_key IS NOT NULL;
