-- Issue #1511: the delivery-owner gate lookup matches `plan_key = ? COLLATE NOCASE`; plan_key is
-- BINARY, so without this index the lookup scanned every plan. Mirrors migration 251 for feature_runs.
CREATE INDEX IF NOT EXISTS idx_plans_plan_key_nocase ON plans (plan_key COLLATE NOCASE);
