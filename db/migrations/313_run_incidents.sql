-- Issue #2085: the ACTIVE engine incident parking a feature or epic run, on its own instance or on any
-- process it called. Written by the poller's `pollIncidents` pass, removed once the engine reports none.
-- Keyed by the run's process instance, so a relaunched run never inherits its predecessor's incident.
-- A separate table (not feature_runs/plans columns) keeps the delivery_units mirror untouched. EXPAND only.
CREATE TABLE IF NOT EXISTS run_incidents (
  process_key      TEXT PRIMARY KEY,
  kind             TEXT NOT NULL,
  incident_key     TEXT NOT NULL,
  incident_type    TEXT,
  incident_message TEXT,
  incident_since   TEXT,
  updated_at       TEXT NOT NULL
);
