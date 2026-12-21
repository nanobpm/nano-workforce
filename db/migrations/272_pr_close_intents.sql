-- Issue #1782: the close-intent state machine. ONE durable record per PR says "nwf is closing (or has
-- closed) this PR for a close+reopen fresh-head-run nudge". It replaces the `reopen-pending:<head>` /
-- `reopen-closed:<head>` string markers kept in `pull_requests.fresh_head_run_head`, which every owner
-- replacement, resubmission and rollback had to move consistently. The record is keyed by PR, not by
-- run, so a change of owner never moves, duplicates or erases it.
--
-- States (no row = none):
--   close-requested  persisted BEFORE `gh pr close`; the close may be in flight or may never have landed
--   closed-observed  the close is confirmed landed; nwf owes a reopen
-- A confirmed reopen (or an OPEN read of a closed-observed PR) settles the intent by deleting the row.
CREATE TABLE IF NOT EXISTS pr_close_intents (
  pr_key TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('close-requested', 'closed-observed')),
  head TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Forward conversion (expand phase): every live reopen marker becomes a close intent. The markers stay
-- in `fresh_head_run_head` until a later contract phase drops them; the code no longer reads them.
INSERT OR IGNORE INTO pr_close_intents (pr_key, state, head, requested_at, updated_at)
SELECT pr_key,
       CASE WHEN fresh_head_run_head LIKE 'reopen-closed:%' THEN 'closed-observed' ELSE 'close-requested' END,
       CASE WHEN fresh_head_run_head LIKE 'reopen-closed:%' THEN substr(fresh_head_run_head, 15) ELSE substr(fresh_head_run_head, 16) END,
       COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
       COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
FROM pull_requests
WHERE fresh_head_run_head LIKE 'reopen-pending:%' OR fresh_head_run_head LIKE 'reopen-closed:%';
