-- Opt-in activation guidance exposures (issue #1562): one row per delivery agent node recording the
-- stable delivery-level cohort, the guidance version and whether guidance was SEEDED into the node's
-- prompt at dispatch (with a reason when it was suppressed). Seeded is not exposed: a node on an
-- unselected branch or cancelled while queued never activates, so actual exposure is seeded AND the
-- node's job activated (agent activation ledger). Written only while NANO_COMPUTE_GUIDANCE is enabled.
-- Keyed per launched process instance: a same-key relaunch starts a new instance and records its own
-- rows, so earlier launches' seed decisions are kept (cohort stays derived from run_key).
CREATE TABLE IF NOT EXISTS compute_guidance_exposures (
  run_key TEXT NOT NULL,
  process_instance_key TEXT NOT NULL,
  node_id TEXT NOT NULL,
  repo TEXT,
  cohort TEXT NOT NULL,
  guidance_version TEXT NOT NULL,
  seeded INTEGER NOT NULL,
  reason TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (process_instance_key, node_id)
);
