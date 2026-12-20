-- Run-level guidance assignment evidence (PR #1685 review). Written for EVERY delivery-graph dispatch
-- BEFORE launch, independently of launch success and of exposure recording, so the evaluation report
-- can tell a confirmed guidance-disabled run (`guidance_enabled = 0` -> baseline) from a run with no
-- assignment evidence (no row, e.g. pre-dating this table or a failed write -> excluded as unknown).
CREATE TABLE IF NOT EXISTS compute_guidance_assignments (
  run_key TEXT PRIMARY KEY,
  guidance_enabled INTEGER NOT NULL,
  recorded_at TEXT NOT NULL
);
