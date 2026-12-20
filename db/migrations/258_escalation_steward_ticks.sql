-- 258_escalation_steward_ticks.sql — issue #1703: read-only steward eligibility diagnostics.
--
-- One row per escalation-steward collect tick: per-outcome totals and per-task lines (identifiers and
-- the outcome only — never the question text). Bounded retention is enforced by the writer
-- (`recordStewardTick`, app/escalationSteward.ts).
--
-- EXPAND only. The runner wraps each file in its own transaction, so no BEGIN/COMMIT here.
CREATE TABLE IF NOT EXISTS escalation_steward_ticks (
  tick_key        TEXT PRIMARY KEY,
  at              TEXT NOT NULL,
  skipped_overlap INTEGER NOT NULL DEFAULT 0,
  open_count      INTEGER NOT NULL DEFAULT 0,
  totals          TEXT NOT NULL,
  tasks           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_escalation_steward_ticks_at ON escalation_steward_ticks (at);
