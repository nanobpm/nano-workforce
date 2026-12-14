-- Delivery Graphs: persist the generated-branch scope a launch chose (issue #1175 review). The scope is
-- derived at dispatch from the pre-claim row: a relaunch of a FINISHED run gets `<runKey>:<processKey>`,
-- and a later failed/stale re-run of THAT relaunch must reuse it rather than fall back to the bare run
-- key, whose branches the original execution already merged. A SIDE table (like 113's run identity) so
-- the drift-guarded delivery_graph_runs read-model/compat views need not carry it. No row ⇒ the run key.
-- Additive — the runner wraps each file in its own transaction.

CREATE TABLE IF NOT EXISTS delivery_graph_run_branch_scope (
  run_key TEXT PRIMARY KEY,
  branch_scope TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
