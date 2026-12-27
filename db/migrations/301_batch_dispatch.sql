-- 301_batch_dispatch.sql — issue #1291: batch dispatch (resources/processes/batch-plan.bpmn,
-- app/batchDispatch.ts). EXPAND only (two new tables + indexes); nothing is dropped or renamed.
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.

-- One row per `nwf start batch` request.
CREATE TABLE IF NOT EXISTS batch_runs (
  run_id        TEXT PRIMARY KEY,
  repo          TEXT NOT NULL,     -- owner/repo
  name          TEXT NOT NULL,     -- the generated delivery graph's name
  base_branch   TEXT NOT NULL,
  max_parallel  INTEGER NOT NULL,
  plan_only       INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL,     -- planning | planned (plan-only) | staged | failed | abandoned
  issues        TEXT NOT NULL,     -- JSON [{ number, title, labels }]
  policy        TEXT NOT NULL,     -- JSON { ignore, areas, editAnywhere }: the repo's policy at the start
  origin        TEXT NOT NULL,     -- the public origin of the request, for the review URL
  process_key   TEXT,              -- the batch-plan process-instance key
  footprints    TEXT,              -- JSON [{ issue, files, areas, confidence }]
  plan          TEXT,              -- JSON { waves, edges, after }
  digest        TEXT,              -- the staged proposal
  review_url    TEXT,
  error         TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_batch_runs_created ON batch_runs (created_at);

-- The latest staged prediction per issue, and how it compared with the files its merged PR changed.
CREATE TABLE IF NOT EXISTS issue_footprints (
  issue_key       TEXT PRIMARY KEY,  -- owner/repo#N
  repo            TEXT NOT NULL,
  issue_number    INTEGER NOT NULL,
  run_id          TEXT NOT NULL,     -- the batch run that made the prediction
  footprint       TEXT NOT NULL,     -- JSON { issue, files, areas, confidence }
  policy          TEXT NOT NULL,     -- JSON policy the prediction was scheduled with
  predicted_at    TEXT NOT NULL,
  checked_at      TEXT,              -- last look for a merged PR
  pr_key          TEXT,              -- the merged PR it was compared with
  predicted_units INTEGER,
  actual_units    INTEGER,
  hit_units       INTEGER,           -- units both predicted and changed
  compared_at     TEXT
);
CREATE INDEX IF NOT EXISTS ix_issue_footprints_pending ON issue_footprints (compared_at, checked_at);
