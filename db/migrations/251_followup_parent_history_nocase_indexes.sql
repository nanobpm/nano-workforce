-- Issue #1565: the follow-up harvest resolves a branch-only candidate's parent history with
-- `feature_key = ? COLLATE NOCASE` on feature_runs and followup_prior_runs. Those columns use the
-- default BINARY collation, so the lookups scanned the table. NOCASE indexes make them index-backed.
CREATE INDEX IF NOT EXISTS idx_feature_runs_feature_key_nocase ON feature_runs (feature_key COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_followup_prior_runs_feature_key_nocase ON followup_prior_runs (feature_key COLLATE NOCASE);
