-- 165_closer_look_owner.sql — issue #1176: an 'awaiting' closer-look row records the run (engine
-- process instance) that parked it. Every read checks that owner, so a row left behind by a
-- cancelled or replaced run can never be mistaken for the current run's assessment wait.
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
ALTER TABLE closer_look_rounds ADD COLUMN process_key TEXT;
