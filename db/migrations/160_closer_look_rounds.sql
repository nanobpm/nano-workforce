-- 160_closer_look_rounds.sql — issue #1145: a "Needs a closer look" verdict with no open thread is
-- answered by the round agent first, then re-reviewed once, and only then escalated to a human.
-- One row per PR records how far through that sequence the PR is (see app/closerLook.ts).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS closer_look_rounds (
  pr_key     TEXT PRIMARY KEY COLLATE NOCASE,  -- owner/repo#N
  phase      TEXT NOT NULL,                    -- 'agent-round' | 're-review'
  head_sha   TEXT NOT NULL,                    -- the head the phase was entered on
  updated_at TEXT NOT NULL
);
