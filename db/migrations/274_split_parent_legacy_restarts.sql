-- 272_split_parent_legacy_restarts.sql — issue #1765 review: a parent restarted BEFORE this upgrade
-- may have had an earlier PR whose (empty) harvest was finalized without a `followup_prior_runs`
-- association, so its history cannot be verified or recovered. Record every such run here; the
-- split-parent pass never settles a parent listed in this table (fail closed). Runs restarted after
-- the upgrade record their prior PRs, so they are unaffected.
CREATE TABLE IF NOT EXISTS split_parent_unverified (
  feature_key TEXT PRIMARY KEY COLLATE NOCASE
);
INSERT OR IGNORE INTO split_parent_unverified (feature_key)
  SELECT feature_key FROM feature_runs WHERE restarts > 0;
