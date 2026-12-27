-- 211_followups.sql — issue #1259: harvest agent-filed follow-ups on merge and surface them as a task
-- (or auto-dispatch). EXPAND only (four new tables + indexes).
--
-- `followup_harvests` is the persisted harvested set: one row per merged PR the poller pass
-- (`pollFollowUps`, app/followUps.ts) has harvested, so a PR is harvested — and its review task opened —
-- exactly once across passes and restarts. `followups` is one row per (merged PR, follow-up issue), the
-- source of the Follow-ups page and the dispatch stage. `followup_policies` holds the per-run
-- `followUps=task|dispatch|off` override (the repo default lives in the merge-protocol descriptor).
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.
CREATE TABLE IF NOT EXISTS followup_harvests (
  pr_key             TEXT PRIMARY KEY,  -- owner/repo#N of the merged PR
  harvested_at       TEXT NOT NULL,
  followup_count     INTEGER NOT NULL DEFAULT 0,
  review_claimed_at  TEXT,              -- set just before the followup-review instance is started
  review_process_key TEXT,              -- the followup-review instance (the ONE user task per PR)
  reviewed_at        TEXT               -- when pr.followups-apply recorded the operator's decisions
);

CREATE TABLE IF NOT EXISTS followups (
  pr_key                   TEXT NOT NULL,  -- the merged parent PR
  issue_ref                TEXT NOT NULL,  -- owner/repo#N of the follow-up issue
  issue_url                TEXT NOT NULL,
  source                   TEXT NOT NULL,  -- linked | provenance | auto-accept
  parent_ref               TEXT,           -- the parent issue/epic the PR delivered
  epic_key                 TEXT,           -- the epic the follow-up joins (NULL when the parent is no epic)
  depth                    INTEGER NOT NULL DEFAULT 1, -- follow-up-of-follow-up chain depth
  policy                   TEXT NOT NULL,  -- task | dispatch | off (as resolved at harvest)
  status                   TEXT NOT NULL,  -- review | approved | held | close | dispatched | closed | skipped | listed | auto-accept
  reason                   TEXT,
  base_branch              TEXT NOT NULL,  -- inherited from the parent run
  converge                 INTEGER NOT NULL DEFAULT 1,
  auto_merge               INTEGER NOT NULL DEFAULT 0,
  dispatch_attempts        INTEGER NOT NULL DEFAULT 0,
  dispatch_error           TEXT,
  dispatch_last_attempt_at TEXT,
  dispatch_claimed_at      TEXT,
  dispatched_at            TEXT,
  close_attempts           INTEGER NOT NULL DEFAULT 0,  -- failed close attempts (backoff, like dispatch)
  close_error              TEXT,
  close_last_attempt_at    TEXT,
  created_at               TEXT NOT NULL,
  updated_at               TEXT NOT NULL,
  PRIMARY KEY (pr_key, issue_ref)
);
CREATE INDEX IF NOT EXISTS ix_followups_status ON followups (status);
CREATE INDEX IF NOT EXISTS ix_followups_epic ON followups (epic_key);
CREATE INDEX IF NOT EXISTS ix_followups_issue ON followups (issue_ref);

CREATE TABLE IF NOT EXISTS followup_policies (
  subject_key TEXT PRIMARY KEY COLLATE NOCASE, -- PR or issue owner/repo#N
  policy      TEXT NOT NULL,                   -- task | dispatch | off
  updated_at  TEXT NOT NULL
);

-- Throttle for the GitHub merge probe of a review-only run parked at `converged` (not yet merged):
-- one row per probed PR, so the probe runs at most once per FOLLOWUP_MERGE_PROBE_MS, not every pass.
CREATE TABLE IF NOT EXISTS followup_merge_probes (
  pr_key    TEXT PRIMARY KEY,
  probed_at TEXT NOT NULL
);
