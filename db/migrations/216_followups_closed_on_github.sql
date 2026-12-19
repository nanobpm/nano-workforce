-- Issue #1259 review: closing a follow-up is two GitHub writes (close, then the attribution comment).
-- Checkpoint the successful close here so a failed comment retries only the comment, instead of the
-- retry seeing its own close as "issue closed before the decision was applied" and skipping the row.
ALTER TABLE followups ADD COLUMN closed_on_github_at TEXT;
