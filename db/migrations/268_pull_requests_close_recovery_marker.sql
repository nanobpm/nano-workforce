-- 268_pull_requests_close_recovery_marker.sql — issue #1711: a second recovery-marker slot.
--
-- `fresh_head_run_head` holds ONE recovery marker (reopen-pending/-closed or toggle-pending/-converted).
-- When a close+reopen nudge loses its row to a resubmission (owner replacement) while the close is in
-- flight, the replacement may already hold its own draft-toggle marker there. The close evidence
-- (`reopen-pending:<head>` for an UNKNOWN close outcome, `reopen-closed:<head>` for a CONFIRMED one)
-- then lands here instead, so neither recovery state is lost and closed-PR consumers recover or escalate
-- instead of abandoning an app-closed PR. NULL when no side-slot close evidence is outstanding.
ALTER TABLE pull_requests ADD COLUMN close_recovery_marker TEXT;
