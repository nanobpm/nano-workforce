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

## Verification

Synthetic, wire-shaped fixtures in `app/computeCollect.test.ts` cover duplicate reads, restarts,
failed transactions, budget exhaustion, equal timestamps, PENDING to DISCARDED or COMMITTED
transitions, and reused call ids. The same file checks the migration on fresh and existing
databases. An isolated end-to-end round trip against a live engine is to be confirmed once the
producers (nano-coder resource telemetry and its relay) are rolled out.

## Reading the projection (issue #1557)

One canonical read, `app/computeUsage.ts`, serves Velocity and the CLI. It reads only the
projection (plus the app's own `feature_runs` and `agent_job_attempts` for attribution), never the
engine or transcripts, and never returns raw commands, output or environment.

| Operation | Path | CLI |
| --- | --- | --- |
| `getComputeSummary` | `GET /app/api/compute` | `d8ctl … compute summary` |
| `getComputeBreakdown` | `GET /app/api/compute/breakdown?by=…` | `d8ctl … compute breakdown` |
| `getComputeStatus` | `GET /app/api/compute/status` | `d8ctl … compute status` |
| `listComputeExecutions` | `GET /app/api/compute/executions` | `d8ctl … compute executions` |

- `since` is `24h`, `7d`, `30d` or `90d`; the window is `[now - since, now)`. The summary carries an
  hourly series over the whole window (empty hours are zero points).
- Breakdown and filter dimensions: `command` (family), `kind`, `scope`, `repo`, `model`, `agent`
  (job type), `worker`, `stage` (BPMN element) and `status` (commit status). A row that cannot be
  attributed keeps the key `unknown`; filter on `unknown` to select those rows. `model` has no
  source yet, so it is always `unknown`.
- Metrics: commands, measured commands, coverage (`measured / commands`), CPU and wall seconds,
  CPU and wall seconds per measured command, maximum and nearest-rank P95 command RSS bytes, and
  counters by commit status and measurement state. CPU and wall time are additive. RSS is a
  per-command OS maximum, never summed. Unmeasured commands count as commands, never as zero cost.
- `collection` (and `getComputeStatus`) reports collector health separately from coverage: last
  pass, lag, `partial`/`budgetExhausted`/`truncated` reads, errors, pending and finalized runs, and
  `complete`.
- Access control matches the other Velocity reads: when `NANO_PR_WEBHOOK_SECRET` is set, callers
  must send it in `x-hook-secret`.

## Drilling down to executions (issue #1560)

`listComputeExecutions` lists the individual commands behind an aggregate. It reads the same rows
and accepts the same filters as the summary and breakdown, so a drill-down total always equals the
aggregate it came from.

- `order` is `cpu` (default), `wall` or `rss`, highest first. Unmeasured commands sort last with
  `null` counters. Ties are broken by agent instance key, then history item key.
- `limit` is 1–200 (default 50). Pass `page.endCursor` back as `cursor` for the next page. The cursor
  pins the first page's window and its membership (rows collected after the first page are left
  out), so pages do not shift as time passes and never skip or repeat a row.
- `from` and `to` (together) pin an exact window; the span must equal `since`.
- Invalid `since`, `order`, `limit`, `status` (must be `PENDING`, `COMMITTED`, `DISCARDED` or
  `unknown`), `from`/`to` or `cursor` values (including a cursor whose window does not span
  `since`) are rejected with 400.
- Each execution carries workflow, agent and history identifiers, the classification enums and the
  counters. It never carries the command, arguments or output.
- `historyUrl` points at `getAgentInstanceHistory` for the execution's agent instance, selecting
  its exact history item (`historyItemKey`), so it resolves however long the history is. That read applies its own access check, and transcript data is not copied
  into the projection. History the engine has already expired reads as empty, while the projection
  row stays listed.
- Every breakdown group carries `executionsUrl`: the executions query for that row, pinned to the
  breakdown's exact `from`/`to` window and its insertion watermark (`asOf`), so it matches the
  aggregate when followed later — even if a command inside that window is collected in between.
  Velocity rows link through it, then on to `historyUrl`.
- `executionsUrl` and `historyUrl` are app-mount-relative (no leading slash): resolve them against
  the app's mount base (`new URL(link, appMountBase)`), so they work standalone and under the
  console App-View proxy alike.
