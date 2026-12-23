-- Issue #1865: measure the close-request lease (CLOSE_REQUEST_LEASE_MS) against real close latency.
-- Nullable, additive. `first_closed_at` is when the attempt's close was first confirmed by a CLOSED read
-- (confirmClosed); `dropped_never_closed_at` is when the attempt was dropped as never-closed (an OPEN read
-- past the lease, observeOpen). Recorded only where those reads already happen: no extra GitHub calls.
ALTER TABLE pr_close_attempts ADD COLUMN first_closed_at TEXT;
ALTER TABLE pr_close_attempts ADD COLUMN dropped_never_closed_at TEXT;
