-- 255_issue_claims.sql — issue #1349 (PR #1669 review): the durable cross-instance issue-claim ledger.
--
-- One row per (repo, issue_number, run_key). The claim step writes `claiming` BEFORE it assigns us on
-- GitHub, so a replayed claim job (assignment landed, completion lost) recovers that THIS run added the
-- assignment, and a pre-existing assignment is never mistaken for run-owned. `state` is
-- 'claiming' | 'held' | 'release_pending' | 'released' | 'retained'. The poller (`pollIssueClaims`,
-- app/issueClaimStore.ts) drains claims of ended runs and retries failed releases.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS issue_claims (
  repo         TEXT NOT NULL,
  issue_number INTEGER NOT NULL,
  run_key      TEXT NOT NULL,
  state        TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  -- The process instance that acquired the row: a replacement run reuses run_key, so a stale release
  -- job from the replaced instance is rejected by this, not by run_key (PR #1669 review).
  instance_key TEXT,
  -- JSON array of the assignees read BEFORE this run's acquisition write (recorded with `claiming`): a
  -- replayed take-over yields to any login outside it (PR #1669 review).
  prior_holders TEXT,
  PRIMARY KEY (repo, issue_number, run_key)
);
CREATE INDEX IF NOT EXISTS ix_issue_claims_state ON issue_claims (state);
