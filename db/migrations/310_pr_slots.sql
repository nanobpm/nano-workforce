-- 310_pr_slots.sql — issue #2052: per-repo limit on PRs in flight (merge-protocol `prLimit`).
--
-- One row per start that asked for a PR slot in a repo with a limit. `state` is 'held' | 'granted';
-- `want` is how many PRs the start would open (a plan wave asks for one per slice), `granted` how many
-- it may open now. `reason` says why a held start waits. `lock_seen` marks a graph step whose repo lock
-- was observed, so a missing lock row afterwards means the step is done. The grant rule (FIFO) lives in
-- app/prSlots.ts (`planSlots`). A repo without a limit has no rows.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS pr_slots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  repo         TEXT NOT NULL,
  run_key      TEXT NOT NULL,
  state        TEXT NOT NULL,
  want         INTEGER NOT NULL DEFAULT 1,
  granted      INTEGER NOT NULL DEFAULT 0,
  reason       TEXT,
  process_key  TEXT,
  lock_seen    INTEGER NOT NULL DEFAULT 0,
  started_by   TEXT,
  requested_at TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pr_slots_repo_run ON pr_slots (repo, run_key);
