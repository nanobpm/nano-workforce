-- 220_issue_claims.sql — issue #1349: the cross-instance claim ledger.
--
-- GitHub issue/PR assignment is the cross-instance lock (app/claim.ts). One row per subject (issue or
-- PR number) nwf ASSIGNED ITSELF to, keyed by the owning run (`owner_key`: the featureKey or prKey).
-- Release (cancel / abandon / terminal failure) removes ONLY these assignments — never one nwf did not
-- add, and never another login's. A completed run leaves its rows (and the assignment) in place.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS issue_claims (
  owner_key   TEXT NOT NULL,
  repo        TEXT NOT NULL,
  number      INTEGER NOT NULL,
  login       TEXT NOT NULL,
  added_at    TEXT NOT NULL,
  released_at TEXT,
  PRIMARY KEY (owner_key, repo, number)
);
CREATE INDEX IF NOT EXISTS ix_issue_claims_owner ON issue_claims (owner_key);
