-- 297_review_conflict_rounds.sql — issue #2014: conflict-resolution rounds started from the review wait.
--
-- A PR confirmed conflicted (mergeStateStatus DIRTY) while parked on `waiting_review` gets one
-- conflict-resolution round per head, up to a cap, then escalates. Written by `app/reviewConflict.ts`.
--
-- FK-free. EXPAND only. No BEGIN/COMMIT (the runner wraps it).

-- One row per PR: how many conflict rounds ran since the last escalation.
CREATE TABLE IF NOT EXISTS review_conflict_rounds (
  pr_key          TEXT PRIMARY KEY,
  rounds          INTEGER NOT NULL DEFAULT 0, -- conflict rounds started since the last escalation
  updated_at      TEXT NOT NULL
);

-- One row per handled head, kept separately from the counter so a PR returning to an earlier head
-- (A -> B -> A, e.g. a reset) never repeats that head's round or escalation.
CREATE TABLE IF NOT EXISTS review_conflict_heads (
  pr_key          TEXT NOT NULL,
  head_sha        TEXT NOT NULL,
  disposition     TEXT NOT NULL,              -- 'round' (a conflict round ran) | 'escalated'
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (pr_key, head_sha)
);
