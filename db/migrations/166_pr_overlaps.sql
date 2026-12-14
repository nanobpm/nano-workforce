-- 159_pr_overlaps.sql — issue #1134: automatic overlap detection between in-flight PRs.
--
-- When a PR enrolls, `detectPrOverlaps` (app/prOverlap.ts) compares its changed files with every
-- other in-flight tracked PR in the same repo. Each overlapping pair is recorded here ONCE PER
-- DIRECTION so `/status` (`nwf status`) can show each PR's overlaps with one indexed read:
--   relation = 'waits-on'  → this PR is serialised behind `other_key` (a `pr_dependencies` edge
--                             was added: it merges only after `other_key` lands, then rebases);
--   relation = 'leads'     → `other_key` waits on this PR.
-- `files` is the JSON-encoded sorted list of shared paths.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS pr_overlaps (
  pr_key     TEXT NOT NULL,
  other_key  TEXT NOT NULL,
  relation   TEXT NOT NULL,
  files      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pr_key, other_key)
);
CREATE INDEX IF NOT EXISTS ix_pr_overlaps_other ON pr_overlaps (other_key);

-- Dependency provenance (PR #1137 review): 'overlap' marks an edge derived automatically by overlap
-- detection, which the merge stage may waive once its leader can never land. NULL = an explicit
-- declaration, which always blocks until it merges (and clears an 'overlap' source when re-declared).
ALTER TABLE pr_dependencies ADD COLUMN source TEXT;
