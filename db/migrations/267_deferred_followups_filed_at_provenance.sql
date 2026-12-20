-- 267_deferred_followups_filed_at_provenance.sql — issue #1408: one clock source for filed_at.
--
-- filed_at_authoritative: 1 once filed_at came from GitHub's own createdAt (an authoritative sync);
-- NULL while it is a provisional local-clock stamp. A non-authoritative re-record never replaces an
-- authoritative stamp (a host clock behind GitHub can't age it backwards); the earliest-wins rule
-- applies only among provisional stamps.
ALTER TABLE deferred_followups ADD COLUMN filed_at_authoritative INTEGER;

-- Canonicalise legacy stamps to the one UTC millisecond ISO form (app/deferredFollowUp.ts
-- canonicalTimestamp), so the text comparison and ORDER BY filed_at order by instant. A value SQLite
-- cannot parse is left as-is.
UPDATE deferred_followups
SET filed_at = strftime('%Y-%m-%dT%H:%M:%fZ', filed_at)
WHERE strftime('%Y-%m-%dT%H:%M:%fZ', filed_at) IS NOT NULL
  AND filed_at <> strftime('%Y-%m-%dT%H:%M:%fZ', filed_at);
