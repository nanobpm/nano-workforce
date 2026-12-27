# Host memory telemetry (issue #1824)

Per-command peak RSS (the compute ledger) cannot tell how much memory a worker host had in use **at
the same moment**. Summing command peaks double counts, and multiplying one host reading by the worker
count invents data. A worker host's supervisor therefore reports **simultaneous host measurements**,
which Velocity → Capacity shows per host. This telemetry is advisory: it does not change admission
control.

## Transport (for the supervisor)

```
POST <app>/app/api/agentic/host-memory
content-type: application/json
x-hook-secret: <the agentic ingest secret>

{ "samples": [ <hostMemory v1 sample>, … ] }
```

- **Authentication.** Workers use the secret they already hold for the agentic channel:
  `NANO_AGENTIC_SECRET`, or `NANO_PR_WEBHOOK_SECRET` when no agentic secret is set. No operator
  credential is needed on workers. This route **fails closed**: when the app has no secret set, every
  batch is refused with `401`.
- **Identity binding (issue #1833).** The shared secret only proves "a worker of this fleet", so each
  host also proves *which* host it is with a per-host key, sent as `x-host-key: <per-host key>` on every
  ingest. A batch without a valid key is refused with `401`, and every sample whose `host` is not the
  key's host is rejected by index. The host must also be an enrolled worker host: one that a connected
  worker declared at enrolment, or that the capacity sampler recorded in the last 7 days.
- **Key provisioning (operator).** Keys are issued by an operator on the app host, never by the
  workers: there is no issuing endpoint, because any self-service claim would be authorised by the
  shared secret alone and let any holder of it take over a host identity.

  1. On the app host, issue the key. It is printed once on stdout; the app stores only its hash:

     ```
     npm run host-key:issue -- <path/to/app.sqlite> <host>
     ```

  2. Install the key in that worker host's supervisor config (the supervisor reads it from its config
     and sends it as `x-host-key`). Keep the config file readable only by the supervisor's user.
  3. Restart or reload the supervisor so it picks the key up.

  `host-key:issue` refuses a host that already holds a key, so a repeated run cannot silently cut off
  a live supervisor.
- **Key rotation and revocation (operator).** To rotate a key (scheduled rotation, a suspected leak, a
  rebuilt host), run `npm run host-key:issue -- <path/to/app.sqlite> <host> --rotate`, then install the
  new key in the supervisor config and reload it. The old key stops working at once, so samples sent in
  between are refused with `401`; the supervisor buffers and resends them. To retire a host, run
  `npm run host-key:revoke -- <path/to/app.sqlite> <host>`. A supervisor that gets `401` from ingest
  should report that its key is missing or revoked; it cannot fix this itself.
- **Response.** `200 { accepted, duplicates, rejected: [{ index, error }] }`. Samples are validated one
  at a time. A bad sample is rejected by index and the rest of the batch is still stored. `400` means
  the body is not a batch or holds more than 1000 samples. `503` means the store was busy and nothing
  was stored, so retry the same batch. Retrying is safe because duplicates are ignored.
- **Cadence.** Sample every 30–60 s. Samples for one host closer than 10 s apart are rejected. Buffer
  samples while the app is unreachable and send them later. Samples older than the 30-day retention
  window are rejected.

## The `hostMemory` v1 sample

The wire contract is `hostMemory.v1` in `app/contracts.ts`. The producer fixture is
[`docs/fixtures/host-memory-v1.json`](fixtures/host-memory-v1.json); `app/hostMemory.test.ts` ingests
it, so it always conforms.

| Field | Type | Meaning |
| --- | --- | --- |
| `version` | `1` | Wire version. Any other value is rejected for that sample, so a mixed-version batch keeps its v1 samples. |
| `host` | string token | The worker host (letters, digits, `.`, `_`, `-`). |
| `sampledAt` | UTC ISO (`…Z`) | When the readings were taken. At most 5 minutes in the future. |
| `source` | lowercase token | The producer, e.g. `c8ctl-plugin-nano`. |
| `totalBytes`, `availableBytes` | integer \| null | Host physical memory and memory available to new work. |
| `workerTreeRssBytes` | integer \| null | Summed RSS of every live worker process tree **at `sampledAt`**. This is an estimate: shared pages count once per process. |
| `workerCount` | integer \| null | Live workers on the host. |
| `missingWorkerCount` | integer \| null | Workers whose tree could not be measured (partial coverage). |
| `swapUsedBytes` | integer \| null | Swap in use. |
| `swapInBytesPerSec`, `swapOutBytesPerSec` | number \| null | Swap activity since the previous sample. |
| `pressure` | `normal` \| `warning` \| `critical` \| null | Normalised pressure level. |
| `pressureSource` | lowercase token \| null | The platform signal behind `pressure`, e.g. `linux-psi` or `macos-memory-pressure`. Required when `pressure` is set. |

Every field is required. If a platform cannot read a metric, send `null`. Never leave the field out
and never send `0`, because the app shows a missing reading as missing, not as zero. Numbers must be
finite and nonnegative. Unknown fields are rejected, so raw commands, paths and PID lists can never be
sent.

Suggested pressure normalisation: on Linux, use PSI `some avg10` from `/proc/pressure/memory`
(`< 10` normal, `< 40` warning, otherwise critical; source `linux-psi`). On macOS, use the kernel
memory-pressure level (1/2/4 → normal/warning/critical; source `macos-memory-pressure`).

## Reading it

- `d8ctl … capacity host-memory --since=1h|24h|7d|30d [--host=<host>]`, which calls
  `GET /app/api/capacity/host-memory` (operation `getHostMemory`).
- Velocity → Capacity → **Host memory** shows one card per host.

For each host the read returns:

- the latest sample and its freshness: `live` up to 5 minutes old, `stale` up to 30 minutes old,
  `offline` after that;
- the current and peak **sampled** concurrent worker RSS. These are shown apart from the host's
  available/total memory, pressure and swap activity;
- a bounded history of at most about 360 buckets.

Each bucket reports what was sampled inside it: the maximum worker RSS, the minimum available memory,
the maximum swap figures and the worst pressure. A bucket with no samples is a **gap** with every
value `null`. Gaps are counted in `missingBuckets`, drawn as breaks in the chart, and never bridged
from neighbouring buckets. `partial` marks buckets where some worker trees were not measured; `coverageUnknown` marks buckets
where a sample sent `missingWorkerCount: null`, so coverage is unknown (shown distinctly, never as complete).
`sampledAt` must be a real calendar date (e.g. `2026-02-30` is rejected, not rolled over).
