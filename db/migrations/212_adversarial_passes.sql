-- 211_adversarial_passes.sql — issue #1361: measure the adversarial-review stage.
--
-- One row per `senior:adversarial-review` pass, written by `pr.adversarial-triage`
-- (workers/adversarial-triage/worker.ts) right after the pass, with the severity split computed by
-- the canonical `triageAdversarialFindings` (app/adversarialTriage.ts). `findings_blocking > 0` is a
-- "hit" (the pass re-dispatched review-round). Additive only. No BEGIN/COMMIT (the runner wraps it).

CREATE TABLE IF NOT EXISTS adversarial_passes (
  pass_key             TEXT PRIMARY KEY,          -- the triage job's engine job key (stable across retries)
  adversarial_job_key  TEXT,                      -- the adversarial-review attempt this pass timed (null: unobserved)
  pr_key               TEXT NOT NULL,
  process_instance_key TEXT,
  round                INTEGER NOT NULL,
  pass                 INTEGER NOT NULL,
  findings_blocking    INTEGER NOT NULL,
  findings_minor       INTEGER NOT NULL,
  findings_generated   INTEGER NOT NULL,
  duration_ms          INTEGER,
  created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_adversarial_passes_pr ON adversarial_passes (pr_key);
CREATE INDEX IF NOT EXISTS ix_adversarial_passes_created ON adversarial_passes (created_at);

-- Velocity panel read model: per-day hit rate of the stage, plus the mean rounds-to-merge of the PRs
-- merged that day (the outcome the stage exists to shorten).
CREATE VIEW IF NOT EXISTS "adversarial_hit_rate" AS
SELECT
  d.day AS day,
  COALESCE(p.passes, 0) AS passes,
  COALESCE(p.blocking_passes, 0) AS blocking_passes,
  CASE WHEN p.passes > 0 THEN ROUND(100.0 * p.blocking_passes / p.passes, 1) END AS hit_rate_pct,
  COALESCE(p.findings_blocking, 0) AS findings_blocking,
  COALESCE(p.findings_minor, 0) AS findings_minor,
  p.avg_duration_s AS avg_duration_s,
  COALESCE(m.merged, 0) AS merged,
  m.avg_rounds_to_merge AS avg_rounds_to_merge
FROM (
  -- Union of pass days and merge days: a merge-only day (no passes, e.g. the stage disabled) still
  -- shows its merge count and rounds-to-merge.
  SELECT substr(created_at, 1, 10) AS day FROM adversarial_passes
  UNION
  SELECT substr(merged_at, 1, 10) AS day FROM pull_requests WHERE merged_at IS NOT NULL
) d
LEFT JOIN (
  SELECT
    substr(created_at, 1, 10) AS day,
    COUNT(*) AS passes,
    SUM(CASE WHEN findings_blocking > 0 THEN 1 ELSE 0 END) AS blocking_passes,
    SUM(findings_blocking) AS findings_blocking,
    SUM(findings_minor) AS findings_minor,
    CAST(AVG(duration_ms) / 1000 AS INTEGER) AS avg_duration_s
  FROM adversarial_passes
  GROUP BY substr(created_at, 1, 10)
) p ON p.day = d.day
LEFT JOIN (
  SELECT
    substr(merged_at, 1, 10) AS day,
    COUNT(*) AS merged,
    ROUND(AVG(current_round), 1) AS avg_rounds_to_merge
  FROM pull_requests
  WHERE merged_at IS NOT NULL
  GROUP BY substr(merged_at, 1, 10)
) m ON m.day = d.day;
