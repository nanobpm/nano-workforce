-- 295_job_activation_stats_view.sql — issue #683: per-job-type activation stats over the retained
-- `job_activation_events` window (294), for the operator Activations page. Derived, never stored:
-- activations, distinct jobs, reactivations (attempt > 1), timeouts, open leases, and the mean held
-- duration of closed leases in seconds. No BEGIN/COMMIT (the runner wraps it).
CREATE VIEW IF NOT EXISTS "job_activation_stats_view" AS
SELECT
  e."job_type" AS "job_type",
  COUNT(*) AS "activations",
  COUNT(DISTINCT e."job_key") AS "jobs",
  SUM(CASE WHEN e."attempt" > 1 THEN 1 ELSE 0 END) AS "reactivations",
  SUM(CASE WHEN e."end_reason" = 'timed_out' THEN 1 ELSE 0 END) AS "timeouts",
  SUM(CASE WHEN e."ended_at" IS NULL THEN 1 ELSE 0 END) AS "open_leases",
  CAST(ROUND(AVG(CASE WHEN e."ended_at" IS NOT NULL
    THEN (julianday(e."ended_at") - julianday(e."activated_at")) * 86400.0 END)) AS INTEGER) AS "avg_held_s",
  MAX(e."activated_at") AS "last_activated_at"
FROM "job_activation_events" e
GROUP BY e."job_type";
