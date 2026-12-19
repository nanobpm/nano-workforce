# Compute usage collection

Issue #1555, part of the compute-usage epic #1551.

The app collects the measured cost of foreground Bash commands from Nano Engine **Agent Instance
History** into a derived SQLite projection. Engine history stays authoritative. The projection is
the one read model for operators and API consumers, so dashboards never scan transcripts on refresh.

## When it runs

Collection is **on by default**. It runs in its own self-scheduling loop in `main.ts`, every minute,
separate from the friction sweep and off the workflow critical path (no BPMN task waits on it). To
turn it off, set `NANO_COMPUTE_COLLECT=off`.

Each pass:

1. **Discovers** agent instances updated since the watermark (minus a 5-minute overlap) through the
   shared bounded `listWindowAgentInstances`. Page and byte limits apply. The overlap re-lists rows
   that became visible late and rows sharing the watermark instant. A window the limits cut short is
   stored with its listing cursor and resumed next pass; the watermark moves to the window end only
   once the whole window is listed, so a large equal-timestamp tie is never skipped.
2. **Reads history incrementally** from each instance's stored cursor through the shared `readPaged`
   (`app/agentHistoryRead.ts`). It reads PENDING, DISCARDED and COMMITTED items. Concurrency, pages
   and bytes are bounded for the whole pass.
3. **Reconciles nonterminal statuses.** Items stored as PENDING are re-read by key until they become
   COMMITTED or DISCARDED.
4. **Final reconciliation.** When an instance is `COMPLETED`, it is read once from the start and then
   marked finalized. A finalized instance is read again only if its `lastUpdatedDate` changes.

## Idempotency

- `compute_command_usage` has one row per `(agent_instance_key, history_item_key)`. Every write is
  an upsert, so a duplicate read, a restart or a status change never charges a command twice.
  Superseded (DISCARDED) attempts are kept with their status, not deleted.
- A run's rows and its cursor commit in one transaction. If the write fails, it rolls back and the
  next pass re-reads the same items.
- A budget stop or a read error stores a safe resume cursor. Resuming may re-read items but never
  skips one.
- A tool result is matched to its call **within its activation** (`jobLeaseToken`, else `jobKey`).
  A `toolCallId` alone is never used, because a retried attempt can reuse it.

## What is stored

- `compute_command_usage`: activation and workflow references (`job_key`,
  `element_instance_key`, `process_instance_key`, `root_process_instance_key`,
  `process_definition_id`, `element_id`), `produced_at`, `commit_status`, the command
  family, kind and scope enums (`app/commandClassifier.ts`), `measurement_state`, and the
  counters (`wall_us`, `user_us`, `system_us`, `cpu_us`, `max_rss_bytes`). The counters are
  NULL unless `measurement_state = 'measured'`, because a missing measurement is not zero.
- `compute_tool_calls`: the classification enums of each Bash call, used for correlation.
- `compute_collect_runs`: the cursor (and the offset already consumed within the cursor's page),
  the rotating PENDING re-read position, the final-reconciliation phase, the last attempt time
  (the work list rotates least-recently-attempted first), the partial flag and the last error code
  for each instance.
- `compute_collect_state`: the discovery watermark, `lag_ms`, `partial`, `budget_exhausted`,
  `last_error`, `runs_pending`, `last_pass_at` and `last_complete_at`.

The projection **never** stores raw commands, arguments, tool output, paths, environment or
credentials. Errors are stored only as allowlisted codes of the form `<stage>:<ErrorClass>[:<http
status>]` (for example `history_read:Error:503`); error messages are never kept. A failure in any
stage (discovery, history read or write) marks the pass partial and sets `last_error`.

## Retention

Detail rows are kept for **90 days** (`COMPUTE_DETAIL_RETENTION_DAYS`) by `produced_at`. Finalized
cursor rows older than that are pruned too. Aggregates built on this projection should be rolled up
before detail expires.

## Backfill

Backfill is safe and needs no special mode. A fresh install starts with a 24-hour lookback, which
matches the engine's transcript retention. History older than the engine retains cannot be
recovered. To re-collect, delete the `compute_collect_state` row and the
`compute_collect_runs` rows. The next passes re-read the retained history and upsert it in place,
with no double counting. Backfill is bounded by the same per-pass budgets, so it catches up over
several passes. `lag_ms` and `runs_pending` show its progress.

## Reading it: `/compute` and `d8ctl nwf compute`

`app/computeUsage.ts` is the one read of the projection (issue #1557). It never scans the engine
or reads transcript text. The Velocity Compute Usage panel and these operations share it:

| Command | Operation | Owner |
| --- | --- | --- |
| `d8ctl nwf compute summary` | `getComputeSummary` — totals, measurement counts, coverage, status split, hourly series, collection health | #1557 |
| `d8ctl nwf compute breakdown --by=<dim>` | `getComputeBreakdown` — one row per value, `unknown` kept | #1557 |
| `d8ctl nwf compute status` | `getComputeStatus` — lag, truncation, errors, completeness | #1557 |
| `d8ctl nwf compute agent` / `delivery` | `getComputeAgent` / `getComputeDelivery` | reserved for #1558 |
| `d8ctl nwf compute executions` | `listComputeExecutions` | reserved for #1560 |
| `d8ctl nwf compute guidance` | `getComputeGuidance` | reserved for #1561 |
| `d8ctl nwf compute cohorts` | `getComputeCohortReport` | reserved for #1563 |

Reserved operations answer 501 until their owner implements them. All take `since=24h|7d|30d|90d`
(window `[from, to)`) and the filters `family`, `kind`, `scope`, `agent` (agent task element),
`stage` (process definition), `status`, `repo`, `model` and `worker`. The projection does not
record repo, model or worker yet, so every call is `unknown` there and a breakdown by them reports
`available: false`.

Semantics:

- Counters sum only measured calls. When nothing in scope was measured they are `null`, not 0.
- CPU (user + system) adds up. RSS is a per-command OS peak: only its max and P95 (nearest rank)
  are reported, never a sum, and it is not concurrent fleet memory.
- Coverage is measured calls over eligible calls. Collection health (`collection` / `status`) is
  reported separately: lag, budget truncation, partial runs, errors and `complete`.
- Superseded (DISCARDED) attempts count. A status change updates the one row per history item.

## Verification

Synthetic, wire-shaped fixtures in `app/computeCollect.test.ts` cover duplicate reads, restarts,
failed transactions, budget exhaustion, equal timestamps, PENDING to DISCARDED or COMMITTED
transitions, and reused call ids. The same file checks the migration on fresh and existing
databases. An isolated end-to-end round trip against a live engine is to be confirmed once the
producers (nano-coder resource telemetry and its relay) are rolled out.
