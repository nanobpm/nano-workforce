-- Issue #1870: an operator's answer to a convergence escalation (churn, needs a closer look, round cap)
-- is a DESIGN RULING on the PR, binding every later review round and the assessor. The ruling is the
-- answered escalation row itself (no parallel store): these columns record the ruling metadata the
-- answer path derives — never from answer text or agent output.
--   ruling_by          the operator who answered (auth identity); NULL = this answer is not a ruling
--   ruling_kind        churn | closer-look | round-cap
--   ruling_file        the contested file, when the escalation named one
--   ruling_superseded_by  the escalations.id of the ruling that explicitly replaced this one (history kept)
ALTER TABLE escalations ADD COLUMN ruling_by TEXT;
ALTER TABLE escalations ADD COLUMN ruling_kind TEXT;
ALTER TABLE escalations ADD COLUMN ruling_file TEXT;
ALTER TABLE escalations ADD COLUMN ruling_superseded_by INTEGER;
CREATE INDEX IF NOT EXISTS idx_esc_ruling ON escalations(pr_key, ruling_by);
