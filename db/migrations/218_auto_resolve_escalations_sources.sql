-- PR #1371 review (issue #1357): record WHERE a live PR loop's / feature run's
-- `auto_resolve_escalations` came from — `explicit` (the caller passed it) or `default`
-- (NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT supplied it) — so a resubmission that omits the field cannot
-- widen an operator's explicit opt-out via the project default. A side table (keyed `pr:<key>` /
-- `feature:<key>`) rather than base columns, so the pull_requests read-model VIEW and the feature_runs
-- delivery-unit triggers are untouched. Additive; a subject with no row reads as `explicit`.
CREATE TABLE IF NOT EXISTS auto_resolve_escalations_sources (
  subject_key TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
