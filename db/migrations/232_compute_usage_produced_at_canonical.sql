-- Canonicalise compute_command_usage.produced_at to millisecond ISO-8601 UTC (YYYY-MM-DDTHH:MM:SS.sssZ)
-- so the indexed text range comparisons in computeRows/retention order correctly. The SDK can emit
-- timestamps without fractional seconds, which sort after same-second millisecond bounds. Ingestion now
-- normalises (canonicalProducedAt in app/computeCollect.ts); this backfills rows written before that.
UPDATE compute_command_usage
   SET produced_at = strftime('%Y-%m-%dT%H:%M:%fZ', produced_at)
 WHERE produced_at IS NOT NULL
   AND strftime('%Y-%m-%dT%H:%M:%fZ', produced_at) IS NOT NULL
   AND produced_at <> strftime('%Y-%m-%dT%H:%M:%fZ', produced_at);
