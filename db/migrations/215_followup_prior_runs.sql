-- Issue #1259 review: a feature re-seed nulls `feature_runs.pr_key`, so a raise-only (`converge: 0`)
-- previous run's PR — never enrolled in `pull_requests` — would vanish from follow-up discovery and
-- lose its parent settings. The re-seed records the producing PR + the run's settings here first, so
-- the follow-up harvest still discovers that PR and attributes its follow-ups to the right parent.
CREATE TABLE IF NOT EXISTS followup_prior_runs (
  pr_key      TEXT PRIMARY KEY COLLATE NOCASE,
  feature_key TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  converge    INTEGER NOT NULL,
  auto_merge  INTEGER NOT NULL,
  recorded_at TEXT NOT NULL
);
