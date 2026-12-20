# Pipeline and capacity sampling (issue #1717)

The open-agent-job scan (`pollAgentActivations`) feeds the activation ledger and the per-minute
capacity and pipeline samples. It has a single owner, the **activation collector**
(`app/activationCollector.ts`, started in `main.ts`), not the main reconciliation loop (`pollOnce`):

- first scan immediately at boot, then a fixed 60 s start-to-start cadence;
- single flight: a tick that falls during a running scan is skipped (counted), never queued;
- each scan is bounded (aborted after its timeout) and only a fresh, complete scan writes samples;
- failures are retried on the next tick; shutdown stops the timer and aborts the in-flight scan.

`GET /app/api/pipeline` adds `ageMs` (age of the latest sample) and `collector` (phase
`starting | healthy | slow | failed | recovered | stopped`, timestamps and counters, no error
details). The Velocity page's *Delivery pipeline* panel shows both; a sample older than two minutes
is still reported stale.

## Post-release verification

After the release is deployed, with `$APP` the app's base URL (for example `http://localhost:3000`):

1. Collector health and sample age — repeat a few times over five minutes:

   ```sh
   curl -s "$APP/app/api/pipeline?since=24h" | jq '{ageMs, collector}'
   ```

   Expect `collector.phase` `healthy` (or `recovered`), `ageMs` below 120000, and
   `collector.lastSuccessAt` advancing by about 60 s between reads, including while a long
   reconciliation pass runs.

2. Samples per 15-minute bucket — compare buckets before and after the release:

   ```sh
   curl -s "$APP/app/api/pipeline?since=24h" \
     | jq -r '.series[] | "\(.bucket * 60 | todate)  \(.samples)"'
   ```

   Before the fix, buckets held about 3–5 samples. After it, every full bucket should hold 14–15
   samples. A gap (fewer samples, or a missing bucket) must coincide with a `failed` collector phase
   or downtime, never with a healthy collector.
