-- Issue #2053: the priority a run was started with (or an operator set later). `subject_key` is
-- `owner/repo#N` for an issue or a PR, and the run key for a delivery graph or a batch.
-- Expand-only: a run with no row has the normal priority (0).
CREATE TABLE IF NOT EXISTS run_priorities (
  subject_key TEXT PRIMARY KEY,
  priority    INTEGER NOT NULL,
  source      TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- The batch that staged a graph revision, and the run that revision became. Two batches can stage the same
-- graph, so the digest alone does not name the batch a run takes its priority from.
CREATE TABLE IF NOT EXISTS batch_graphs (
  digest       TEXT NOT NULL,
  stage_seq    INTEGER NOT NULL,
  batch_run_id TEXT NOT NULL,
  run_key      TEXT,
  PRIMARY KEY (digest, stage_seq)
);
CREATE INDEX IF NOT EXISTS idx_batch_graphs_batch ON batch_graphs (batch_run_id);
CREATE INDEX IF NOT EXISTS idx_batch_graphs_run ON batch_graphs (run_key);
