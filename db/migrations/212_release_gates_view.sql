-- Deferred page read model (issue #1359 review): the release-gate grid renders the EFFECTIVE status —
-- the terminal-folded `derived_status` of the `release_gates__tracking` VIEW (ADR-0065), promoted to
-- `cancelled` when the operator cancel door committed a cancellation for the gate's process key — so a
-- cancelled/terminated gate never stays frozen at `collecting`/`awaiting_approval`. Mirrors
-- `triage_runs_view` (163). No BEGIN/COMMIT (the runner wraps it).
CREATE VIEW IF NOT EXISTS "release_gates_view" AS
SELECT
  g."gate_key" AS "gate_key",
  g."repo" AS "repo",
  g."mode" AS "mode",
  g."last_release_tag" AS "last_release_tag",
  g."status" AS "status",
  g."process_key" AS "process_key",
  g."item_count" AS "item_count",
  g."listing" AS "listing",
  g."known_limitations" AS "known_limitations",
  g."decision" AS "decision",
  g."triage" AS "triage",
  g."created_at" AS "created_at",
  g."updated_at" AS "updated_at",
  g."derived_status" AS "derived_status",
  CASE
    WHEN g."derived_status" = 'abandoned' AND cx."cancelled_at" IS NOT NULL THEN 'cancelled'
    ELSE g."derived_status"
  END AS "effective_status"
FROM "release_gates__tracking" g
LEFT JOIN "delivery_graph_cancellations" cx ON g."process_key" = cx."process_key";
