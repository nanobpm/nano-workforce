-- Issue #1409: a dispatched follow-up joins its parent run's epic. `epic_member_runs` records which
-- epic (`plans.plan_key`) a feature run is a member of — one epic per run, keyed on the run. A
-- separate table (not a `feature_runs` column) keeps the `delivery_units` mirror and its parity-tested
-- compat VIEW untouched. Additive (expand-only).
CREATE TABLE IF NOT EXISTS epic_member_runs (
  feature_key TEXT PRIMARY KEY,   -- feature_runs.feature_key of the member run
  epic_key    TEXT NOT NULL,      -- plans.plan_key of the epic it joined
  joined_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_epic_member_runs_epic ON epic_member_runs (epic_key);

-- A re-seed replaces the run's incarnation (and its membership). Snapshot the REPLACED incarnation's
-- membership keyed on its PR first, so a follow-up harvested from that prior PR still resolves the
-- epic it was produced in — and a follow-up of the NEW (standalone) incarnation never inherits it.
CREATE TABLE IF NOT EXISTS epic_member_prior_runs (
  pr_key      TEXT PRIMARY KEY COLLATE NOCASE,  -- the replaced incarnation's PR
  feature_key TEXT NOT NULL,
  epic_key    TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);

-- The epic pages' read model: each member run with its live status from the canonical
-- `feature_read_model` (which promotes an operator-cancelled run to `cancelled`).
DROP VIEW IF EXISTS epic_member_run_read_model;
CREATE VIEW epic_member_run_read_model AS
SELECT
  m.epic_key AS epic_key,
  m.joined_at AS joined_at,
  fr.feature_key AS feature_key,
  fr.title AS title,
  fr.issue_url AS issue_url,
  rm.status AS status,
  fr.pr_key AS pr_key
FROM epic_member_runs m
JOIN feature_runs__tracking fr ON fr.feature_key = m.feature_key
JOIN feature_read_model rm ON rm.feature_key = m.feature_key;
