-- 271_split_parent_nocase_indexes.sql — issue #1765: the split-parent pass compares keys
-- case-insensitively with lower(...). Expression indexes matching those exact expressions let SQLite
-- use an index instead of scanning the growing follow-up / run tables on every poll.
CREATE INDEX IF NOT EXISTS idx_followup_harvests_pr_key_lower ON followup_harvests (lower(pr_key));
CREATE INDEX IF NOT EXISTS idx_followups_pr_key_lower ON followups (lower(pr_key));
CREATE INDEX IF NOT EXISTS idx_followups_parent_ref_lower ON followups (lower(parent_ref));
CREATE INDEX IF NOT EXISTS idx_followup_prior_runs_feature_key_lower ON followup_prior_runs (lower(feature_key));
CREATE INDEX IF NOT EXISTS idx_feature_runs_feature_key_lower ON feature_runs (lower(feature_key));
