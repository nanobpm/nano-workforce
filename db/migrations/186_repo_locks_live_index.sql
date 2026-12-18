-- 186_repo_locks_live_index.sql — PR #1363 review: the graph-lock sweep and graph-run cleanup read
-- every LIVE lock across repos (no `repo` predicate), so the repo-leading indexes cannot serve them and
-- the scan grows with retained released history. A partial index over live rows only keeps it bounded.
CREATE INDEX IF NOT EXISTS ix_repo_locks_live ON repo_locks (run_key) WHERE state != 'released' AND state != 'admitted';
