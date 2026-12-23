-- Issue #1865: measure the close-request lease (CLOSE_REQUEST_LEASE_MS) against real close latency.
-- Nullable, additive. `first_closed_at` is when the attempt's close was first confirmed by a CLOSED read
-- (confirmClosed); `dropped_never_closed_at` is when the attempt was dropped as never-closed (an OPEN read
-- past the lease, observeOpen). Recorded only where those reads already happen: no extra GitHub calls.
-- These are a best-effort measurement aid, written after the transition commits: samples can be missing after a
-- crash or a failed write, and never affect close or reopen handling.
ALTER TABLE pr_close_attempts ADD COLUMN first_closed_at TEXT;
ALTER TABLE pr_close_attempts ADD COLUMN dropped_never_closed_at TEXT;
