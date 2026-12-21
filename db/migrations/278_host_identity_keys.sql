-- Per-host identity keys for hostMemory telemetry ingest (issue #1833). A worker host's supervisor
-- claims ONE key per host at enrolment (operation `issueHostKey`); the app stores only its SHA-256.
-- Ingest (`ingestHostMemorySamples`) authenticates the key and accepts only samples whose `host` is the
-- key's host, so a holder of the fleet-wide hook secret cannot submit samples for another host.
-- Trust on first claim: a host that already holds a key cannot be re-claimed until an operator revokes
-- it (`npm run host-key:revoke`). Forward-only and additive.
CREATE TABLE IF NOT EXISTS host_identity_keys (
  host      TEXT PRIMARY KEY,
  key_hash  TEXT NOT NULL UNIQUE,
  issued_at TEXT NOT NULL
);
