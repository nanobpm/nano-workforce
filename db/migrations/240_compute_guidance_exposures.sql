-- Opt-in activation guidance exposures (issue #1562): one row per delivery agent node recording the
-- stable delivery-level cohort, the guidance version and whether guidance was actually shown (with a
-- reason when it was suppressed). Written only while NANO_COMPUTE_GUIDANCE is enabled.
CREATE TABLE IF NOT EXISTS compute_guidance_exposures (
  run_key TEXT NOT NULL,
  node_id TEXT NOT NULL,
  repo TEXT,
  cohort TEXT NOT NULL,
  guidance_version TEXT NOT NULL,
  exposed INTEGER NOT NULL,
  reason TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (run_key, node_id)
);
