-- Per-host identity keys for hostMemory telemetry ingest (issue #1833). An operator provisions ONE key
-- per host (`npm run host-key:issue`); the app stores only its SHA-256.
-- Ingest (`ingestHostMemorySamples`) authenticates the key and accepts only samples whose `host` is the
-- key's host, so a holder of the fleet-wide hook secret cannot submit samples for another host.
-- There is no worker-facing issuing endpoint; rotation (`--rotate`) and revocation
-- (`npm run host-key:revoke`) are operator acts. Forward-only and additive.
CREATE TABLE IF NOT EXISTS host_identity_keys (
  host      TEXT PRIMARY KEY,
  key_hash  TEXT NOT NULL UNIQUE,
  issued_at TEXT NOT NULL
);
