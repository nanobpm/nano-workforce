-- PR #1791 review: the durable history of close attempts. The close intent row is deleted when a nudge
-- settles, so on its own it cannot tell a genuinely late confirmation of the CURRENT attempt from a
-- delayed confirmation of a SUPERSEDED one (A expires, B completes, A's confirmation arrives). Every
-- request records its generation here with a monotonic sequence; a confirmation that finds no intent row
-- may only recreate one when no newer attempt exists for the PR.
CREATE TABLE IF NOT EXISTS pr_close_attempts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  pr_key TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  requested_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS pr_close_attempts_pr_key ON pr_close_attempts (pr_key, seq);

-- PR #1791 review: backfill the generations of intents that already exist (incl. legacy-converted rows
-- from 280 and parked requests), so every live attempt has a history row ordered BEFORE any attempt
-- recorded from now on and the newer-completion fence applies to it.
INSERT OR IGNORE INTO pr_close_attempts (pr_key, request_id, requested_at)
SELECT pr_key, request_id, requested_at FROM pr_close_intents WHERE request_id IS NOT NULL ORDER BY requested_at;
INSERT OR IGNORE INTO pr_close_attempts (pr_key, request_id, requested_at)
SELECT pr_key, pending_request_id, pending_requested_at FROM pr_close_intents WHERE pending_request_id IS NOT NULL ORDER BY pending_requested_at;
