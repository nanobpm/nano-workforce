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
  updated_at TEXT NOT NULL,
  -- Close evidence (PR #1780): the earliest time nwf's own close could have landed, and the id of its
  -- `closed` event. A confirmed close without it never authorises a reopen (the merge path escalates).
  closed_since_ms INTEGER,
  closed_event_id INTEGER,
  -- The unique generation of the close attempt: a same-head retry gets a new one, so an earlier attempt's
  -- late cleanup can never settle (or reopen on) the retry's intent. Converted legacy rows get one too
  -- (PR #1791 review), so an upgraded install keeps the same isolation as a new intent.
  request_id TEXT,
  -- PR #1791 interleaving test: another attempt's UNCONFIRMED request that a late confirmed close took
  -- over. That request's close may still be in flight, so settling the taken-over row restores it as a
  -- `close-requested` intent instead of deleting it (its recovery evidence is never lost).
  pending_head TEXT,
  pending_request_id TEXT,
  pending_requested_at TEXT
);

-- Forward conversion (expand phase): every live reopen marker becomes a close intent. The markers stay
-- in `fresh_head_run_head` until a later contract phase drops them; the code no longer reads them.
-- A confirmed-close marker carries its evidence as `reopen-closed:<head>@<sinceMs>[~<eventId>]`.
INSERT OR IGNORE INTO pr_close_intents (pr_key, state, head, requested_at, updated_at, closed_since_ms, closed_event_id, request_id)
SELECT pr_key,
       state,
       CASE WHEN instr(rest, '@') > 0 THEN substr(rest, 1, instr(rest, '@') - 1) ELSE rest END,
       ts,
       ts,
       CASE WHEN ev GLOB '[0-9]*' THEN CAST(CASE WHEN instr(ev, '~') > 0 THEN substr(ev, 1, instr(ev, '~') - 1) ELSE ev END AS INTEGER) END,
       CASE WHEN ev GLOB '[0-9]*~[0-9]*' THEN CAST(substr(ev, instr(ev, '~') + 1) AS INTEGER) END,
       'legacy-' || lower(hex(randomblob(16)))
FROM (
  SELECT pr_key,
         rest,
         ts,
         CASE WHEN state = 'closed-observed' AND instr(rest, '@') > 0 THEN substr(rest, instr(rest, '@') + 1) END AS ev,
         state
  FROM (
    SELECT pr_key,
           CASE WHEN fresh_head_run_head LIKE 'reopen-closed:%' THEN 'closed-observed' ELSE 'close-requested' END AS state,
           CASE WHEN fresh_head_run_head LIKE 'reopen-closed:%' THEN substr(fresh_head_run_head, 15) ELSE substr(fresh_head_run_head, 16) END AS rest,
           COALESCE(updated_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS ts
    FROM pull_requests
    WHERE fresh_head_run_head LIKE 'reopen-pending:%' OR fresh_head_run_head LIKE 'reopen-closed:%'
  )
);
