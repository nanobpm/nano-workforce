-- Issue #755: a worker's job history reads its newest element-instance keys on every Cockpit poll. This
-- index lets that read stop at its limit instead of loading the worker's whole job attribution.
-- Expand-only. The canonical DDL is AGENTIC_CORRELATION_SCHEMA_SQL in app/agentic/correlation-store.ts.
CREATE INDEX IF NOT EXISTS ix_agentic_correlation_instance_placed ON agentic_correlation (instance, completed_at DESC, job_key DESC, element_instance_key) WHERE element_instance_key > '';
