-- 185_friction_sweep_replay.sql — issue #1078: durable replay of failed friction filings.
-- A sweep whose filing step failed keeps its analyst `findings` (JSON, redacted) so a later sweep
-- can re-file them; `replay_attempts` bounds how often one failed sweep is retried.
-- EXPAND only. No BEGIN/COMMIT (the runner wraps each file).

ALTER TABLE friction_sweeps ADD COLUMN findings TEXT;
ALTER TABLE friction_sweeps ADD COLUMN replay_attempts INTEGER NOT NULL DEFAULT 0;
