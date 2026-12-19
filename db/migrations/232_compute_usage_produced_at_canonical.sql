-- Canonicalise compute_command_usage.produced_at to millisecond ISO-8601 UTC (YYYY-MM-DDTHH:MM:SS.sssZ)
-- so the indexed text range comparisons in computeRows/retention order correctly. The SDK can emit
-- timestamps without fractional seconds, which sort after same-second millisecond bounds. Ingestion now
-- normalises (canonicalProducedAt in app/computeCollect.ts); this backfills rows written before that.
-- Precision must match ingestion, which TRUNCATES sub-millisecond digits (Date.parse). SQLite's %f
-- ROUNDS (.1239 -> .124), so the milliseconds are taken from the source's own fraction digits
-- (timezone offsets never change the sub-second part), and %S (whole seconds) supplies the rest.
UPDATE compute_command_usage
   SET produced_at = strftime('%Y-%m-%dT%H:%M:%S', produced_at) || '.' ||
       CASE WHEN substr(produced_at, 20, 1) = '.'
            THEN substr(rtrim(substr(produced_at, 21, 3), 'Zz+-:') || '000', 1, 3)
            ELSE '000' END || 'Z'
 WHERE produced_at IS NOT NULL
   AND strftime('%Y-%m-%dT%H:%M:%S', produced_at) IS NOT NULL
   AND (substr(produced_at, 20, 1) <> '.' OR substr(rtrim(substr(produced_at, 21, 3), 'Zz+-:') || '000', 1, 3) GLOB '[0-9][0-9][0-9]')
   AND produced_at <> strftime('%Y-%m-%dT%H:%M:%S', produced_at) || '.' ||
       CASE WHEN substr(produced_at, 20, 1) = '.'
            THEN substr(rtrim(substr(produced_at, 21, 3), 'Zz+-:') || '000', 1, 3)
            ELSE '000' END || 'Z';
