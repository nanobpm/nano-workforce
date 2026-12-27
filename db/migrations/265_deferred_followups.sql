-- 177_deferred_followups.sql — issue #1359: track `deferred-from-review` follow-ups and gate releases.
--
-- deferred_followups: one row per deferred follow-up issue (filed by nwf, or labelled by hand and
-- picked up by a release-gate refresh). `state` is 'open' / 'closed'. Read by the Deferred page.
-- release_gates: one row per release-gate run (resources/processes/release-gate.bpmn).
--
-- EXPAND only. The runner wraps each file in its own transaction.
CREATE TABLE IF NOT EXISTS deferred_followups (
  issue_key TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  issue_url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  source_pr_url TEXT,
  source_sha7 TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  filed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- Monotonic write revision (MAX(rev)+1 on every write): orders refreshes and filings even when
  -- they land in the same millisecond, so a stale snapshot never overwrites a newer write.
  rev INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_deferred_followups_repo_state ON deferred_followups (repo COLLATE NOCASE, state);
-- MAX(rev) runs on every write and every refresh: index it so it is an O(log n) seek, not a scan.
CREATE INDEX IF NOT EXISTS ix_deferred_followups_rev ON deferred_followups (rev);

CREATE VIEW IF NOT EXISTS deferred_followups_open AS
SELECT
  issue_key,
  repo,
  issue_number,
  issue_url,
  title,
  source_pr_url,
  source_sha7,
  filed_at,
  updated_at,
  CAST(julianday('now') - julianday(filed_at) AS INTEGER) AS age_days
FROM deferred_followups
WHERE state = 'open';

CREATE TABLE IF NOT EXISTS release_gates (
  gate_key TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  mode TEXT NOT NULL,
  last_release_tag TEXT,
  status TEXT NOT NULL,
  process_key TEXT,
  item_count INTEGER,
  listing TEXT,
  known_limitations TEXT,
  decision TEXT,
  triage TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_release_gates_repo ON release_gates (repo COLLATE NOCASE, created_at);
