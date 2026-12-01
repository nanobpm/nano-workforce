-- 159_auto_accept.sql — issue #1133: opt-in auto-accept of residual "Needs a closer look" findings.
--
-- `auto_accept_policies` holds the PER-RUN opt-in (`autoAcceptAfterRounds` on the feature / convergence
-- start doors). It is keyed by the run's subject — the PR key (`owner/repo#N`) of a convergence loop, or
-- the issue key of a feature run (GitHub issues and PRs share one number space per repo, so the keys
-- never collide). The converge-gate resolves the policy for a PR from its own key, then from the issues
-- it closes; the repo-level default lives in the repo's merge-protocol descriptor (app/mergeProtocol.ts).
--
-- `auto_accept_decisions` is the run's record of every classifier decision (accept or escalate) for a
-- PR head, the follow-up issue filed for an accepted head, and when that follow-up was dispatched (only
-- after the PR merged — `pollAutoAcceptFollowUps`).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS auto_accept_policies (
  subject_key  TEXT PRIMARY KEY COLLATE NOCASE,   -- owner/repo#N (PR or issue); GitHub owner/name are case-insensitive, so one identity across case variants
  after_rounds INTEGER NOT NULL,   -- 0 = explicitly off for this run
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auto_accept_decisions (
  pr_key         TEXT NOT NULL,
  head_sha       TEXT NOT NULL,
  round          INTEGER,
  after_rounds   INTEGER,
  decision       TEXT NOT NULL,   -- 'accept' | 'escalate'
  category       TEXT,            -- the classifier's escalation category (security / divergence / failing-check / scoped-in), NULL on accept
  reason         TEXT NOT NULL,
  base_branch    TEXT,
  followup_issue TEXT,            -- owner/repo#N of the filed follow-up (accept only)
  followup_url   TEXT,
  comment_posted INTEGER NOT NULL DEFAULT 0,
  dispatched_at  TEXT,            -- when the follow-up run was started (after the PR merged)
  dispatch_attempts INTEGER NOT NULL DEFAULT 0, -- failed follow-up start attempts
  dispatch_error TEXT,            -- last start error (kept for visibility; the row keeps retrying with backoff)
  dispatch_last_attempt_at TEXT,  -- when the last failed start happened (drives the retry backoff)
  dispatch_claimed_at TEXT,       -- set just before a start attempt; recovery recognises a run launched since (replay-safe)
  created_at     TEXT NOT NULL,
  PRIMARY KEY (pr_key, head_sha)
);
CREATE INDEX IF NOT EXISTS ix_auto_accept_decisions_pending ON auto_accept_decisions (decision, dispatched_at);
