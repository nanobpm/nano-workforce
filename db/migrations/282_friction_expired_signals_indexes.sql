-- Issue #1837: friction_expired_signals is UNIONed into the dedupe fence (by id), the failed_job/incident
-- id set (by kind) and the fix-evidence queries (by fingerprint, occurred_at). Index those access paths;
-- retention is bounded by the collect transaction (FRICTION_EXPIRED_RETENTION_MS in app/friction.ts).
CREATE INDEX IF NOT EXISTS friction_expired_signals_fp_occurred ON friction_expired_signals (fingerprint, occurred_at);
CREATE INDEX IF NOT EXISTS friction_expired_signals_kind ON friction_expired_signals (kind);
CREATE INDEX IF NOT EXISTS friction_expired_signals_expired_at ON friction_expired_signals (expired_at);
