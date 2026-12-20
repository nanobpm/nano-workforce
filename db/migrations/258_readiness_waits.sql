-- Issue #1407: per-wait identity for the convergence loop's `readiness-ready` waits.
-- Every review / assessment wait of a PR used to correlate on `prKey` alone, so a delayed publish
-- (buffered by the engine) could release a LATER wait on the same PR without a new review. The
-- parking worker now arms a per-wait correlation key (`<prKey>@wait:<jobKey>`), stores it here and
-- hands it to the process, whose subscription correlates on it; publishers read it back from this
-- table. A side table (keyed by `pr_key`) so the pull_requests read-model VIEW stays untouched.
-- Additive: a PR with no row keeps the legacy `prKey` correlation.
CREATE TABLE IF NOT EXISTS readiness_waits (
  pr_key TEXT PRIMARY KEY,
  wait_key TEXT NOT NULL,
  armed_at TEXT NOT NULL
);
