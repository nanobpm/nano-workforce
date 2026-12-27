-- Issue #1222: a GitHub-confirmed merge is immutable, so the self-heal pass (healFalseMerges) records
-- the confirmation durably here and never re-reads that PR from GitHub again (survives restarts).
CREATE TABLE IF NOT EXISTS pr_merge_verifications (
  pr_key      TEXT PRIMARY KEY,
  verified_at TEXT NOT NULL
);
