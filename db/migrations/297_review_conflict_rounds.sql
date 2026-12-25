-- 297_review_conflict_rounds.sql — issue #2014: conflict-resolution rounds started from the review wait.
--
-- A PR confirmed conflicted (mergeStateStatus DIRTY) while parked on `waiting_review` gets one
-- conflict-resolution round per head, up to a cap, then escalates. One row per PR: the head the last
-- conflict round was started for, how many rounds ran since the last escalation, and the head that was
-- escalated (so one stuck head escalates once). Written by `app/reviewConflict.ts`.
--
-- FK-free. EXPAND only. No BEGIN/COMMIT (the runner wraps it).
CREATE TABLE IF NOT EXISTS review_conflict_rounds (
  pr_key          TEXT PRIMARY KEY,
  round_head      TEXT,                       -- head SHA the latest conflict round was started for
  rounds          INTEGER NOT NULL DEFAULT 0, -- conflict rounds started since the last escalation
  escalated_head  TEXT,                       -- head SHA that was escalated as unresolved; NULL = none
  updated_at      TEXT NOT NULL
);
