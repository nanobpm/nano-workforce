-- One aggregate per observed UTC minute, no task identities or transcripts.
CREATE TABLE IF NOT EXISTS pipeline_samples (
  minute INTEGER PRIMARY KEY,
  observed INTEGER NOT NULL,
  idle INTEGER NOT NULL,
  busy INTEGER NOT NULL,
  ready INTEGER NOT NULL,
  convergence INTEGER NOT NULL,
  review INTEGER NOT NULL,
  dependencies INTEGER NOT NULL,
  merge_wait INTEGER NOT NULL,
  merging INTEGER NOT NULL,
  attention INTEGER NOT NULL,
  other INTEGER NOT NULL
);
