-- Issue #1782 / PR #1791 review: a request parked by a takeover (pending_* columns) can have its own
-- close CONFIRMED while the takeover's reopen is still in flight. Persist that confirmation and its close
-- evidence with the parked request, so settling the takeover restores it as `closed-observed` (with the
-- evidence a recovery reopen needs) instead of an evidence-less `close-requested`.
ALTER TABLE pr_close_intents ADD COLUMN pending_confirmed INTEGER;
ALTER TABLE pr_close_intents ADD COLUMN pending_closed_since_ms INTEGER;
ALTER TABLE pr_close_intents ADD COLUMN pending_closed_event_id INTEGER;
