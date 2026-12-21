-- Issue #1831: the friction `#carry` chain must drain. A sweep records the FRESH window start it read
-- (`fresh_window_start`; `window_start` stays the analysis start, which reaches back to carried work),
-- and how many carried signals it aged out (`carry_expired`, with a per-fingerprint collapsed
-- `carry_expired_detail`) so dropped signals stay auditable.
ALTER TABLE friction_sweeps ADD COLUMN fresh_window_start TEXT;
ALTER TABLE friction_sweeps ADD COLUMN carry_expired INTEGER NOT NULL DEFAULT 0;
ALTER TABLE friction_sweeps ADD COLUMN carry_expired_detail TEXT;
