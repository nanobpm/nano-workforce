-- Issue #1398: the assessor agent's record of each thread-less "Needs a closer look" verdict it assessed.
--
-- One row per (PR, head): the decision (accept / send-back / escalate), the assessor's category and
-- reason, the narrow instruction handed to the loop on a send-back, and the follow-up issue filed on an
-- accept. The send-back count per PR is the churn cap (more than two send-backs escalates to a human).
-- Read by `nwf show` (the run view's `closerLookAssessments`) and the friction sweep.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS closer_look_assessments (
  pr_key       TEXT NOT NULL,
  head_sha     TEXT NOT NULL,
  decision     TEXT NOT NULL,   -- 'accept' | 'send-back' | 'escalate'
  category     TEXT,            -- the assessor's concern category (e.g. security, correctness, trade-off)
  reason       TEXT NOT NULL,
  instruction  TEXT,            -- send-back only: the narrow fix instruction
  followup_url TEXT,            -- accept only: the deferred-from-review follow-up issue
  comment_posted INTEGER,       -- accept only: 1 once the `nano-assessment: accept` comment is on the PR
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (pr_key, head_sha)
);
CREATE INDEX IF NOT EXISTS idx_closer_look_assessments_pr ON closer_look_assessments (pr_key);
