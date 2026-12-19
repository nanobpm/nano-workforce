-- Canonicalise compute_command_usage.produced_at to millisecond ISO-8601 UTC (YYYY-MM-DDTHH:MM:SS.sssZ)
-- so the indexed text range comparisons in computeRows/retention order correctly. The SDK can emit
-- timestamps without fractional seconds, which sort after same-second millisecond bounds. Ingestion now
-- normalises (canonicalProducedAt in app/computeCollect.ts); this backfills rows written before that.
-- Precision must match ingestion, which TRUNCATES sub-millisecond digits (Date.parse). SQLite ROUNDS a
-- parsed fraction (.9999 -> next second), so the fraction is split off first: `frac` is the source's
-- leading fractional digits only, and `base` is the timestamp with that fraction removed (its zone
-- suffix kept), so strftime converts only whole seconds to UTC. Offsets never change the sub-second part.
CREATE TEMP TABLE _compute_produced_at_parts AS
SELECT rowid AS rid,
       produced_at AS src,
       CASE WHEN substr(produced_at, 20, 1) = '.'
            THEN substr(substr(produced_at, 21), 1,
                        length(substr(produced_at, 21)) - length(ltrim(substr(produced_at, 21), '0123456789')))
            ELSE '' END AS frac,
       CASE WHEN substr(produced_at, 20, 1) = '.'
            THEN substr(produced_at, 1, 19) || ltrim(substr(produced_at, 21), '0123456789')
            ELSE produced_at END AS base
  FROM compute_command_usage
 WHERE produced_at IS NOT NULL;

-- Index rid so the correlated per-row lookup below is a seek, not a scan (else the backfill is quadratic).
CREATE UNIQUE INDEX temp._compute_produced_at_parts_rid ON _compute_produced_at_parts(rid);

UPDATE compute_command_usage
   SET produced_at = (
         SELECT strftime('%Y-%m-%dT%H:%M:%S', p.base) || '.' || substr(p.frac || '000', 1, 3) || 'Z'
           FROM _compute_produced_at_parts p WHERE p.rid = compute_command_usage.rowid)
 WHERE rowid IN (
         SELECT rid FROM _compute_produced_at_parts
          WHERE strftime('%Y-%m-%dT%H:%M:%S', base) IS NOT NULL
            AND (substr(src, 20, 1) <> '.' OR frac <> '')
            AND src <> strftime('%Y-%m-%dT%H:%M:%S', base) || '.' || substr(frac || '000', 1, 3) || 'Z');

DROP TABLE _compute_produced_at_parts;
