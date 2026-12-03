-- Triage page read model (PR #1158 review): the Triage page grid renders the EFFECTIVE status, the SQL
-- twin of `effectiveTerminalStatus` (app/runTerminal.ts) that GET /app/api/triage serves through
-- `toEffectiveTriageView` — the terminated edge (`abandoned`) promoted to `cancelled` when the operator
-- cancel door COMMITTED a cancellation for the run's process key, else the terminal-folded
-- `derived_status`. Reuses the canonical `delivery_graph_cancellations` rollup (committed-only, keyed
-- by process_key) so the page and the API share one cancellation source. No BEGIN/COMMIT (the runner
-- wraps it).

CREATE VIEW IF NOT EXISTS "triage_runs_view" AS
SELECT
  t."triage_key" AS "triage_key",
  t."repo" AS "repo",
  t."issue_number" AS "issue_number",
  t."issue_url" AS "issue_url",
  t."title" AS "title",
  t."status" AS "status",
  t."process_key" AS "process_key",
  t."run_id" AS "run_id",
  t."missing" AS "missing",
  t."summary" AS "summary",
  t."issue_author" AS "issue_author",
  t."info_requested_at" AS "info_requested_at",
  t."request_url" AS "request_url",
  t."request_comment_id" AS "request_comment_id",
  t."reply_count" AS "reply_count",
  t."video_url" AS "video_url",
  t."video_summary" AS "video_summary",
  t."video_attempts" AS "video_attempts",
  t."review_feedback" AS "review_feedback",
  t."posted_url" AS "posted_url",
  t."created_at" AS "created_at",
  t."updated_at" AS "updated_at",
  t."derived_status" AS "derived_status",
  CASE
    WHEN t."derived_status" = 'abandoned' AND cx."cancelled_at" IS NOT NULL THEN 'cancelled'
    ELSE t."derived_status"
  END AS "effective_status"
FROM "triage_runs__tracking" t
LEFT JOIN "delivery_graph_cancellations" cx ON t."process_key" = cx."process_key";
