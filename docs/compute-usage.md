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

Detail rows are kept for **90 days** (`COMPUTE_DETAIL_RETENTION_DAYS`) by `produced_at` (or, when that is
missing, the row's write time). Collection cursor rows (finalized or not) and their tool-call rows
age out by the engine's last-update time (else the time they were first seen — immutable, so repeated polling cannot keep a run alive) too. Aggregates built on this projection should be rolled up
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

- `since` is `24h`, `7d`, `30d` or `90d`; the window is `[now - since, now)`. The summary carries an
  hourly series over the whole window (empty hours are zero points).
- Breakdown and filter dimensions: `command` (family), `kind`, `scope`, `repo`, `model`, `agent`
  (job type), `worker`, `stage` (BPMN element), `status` (commit status) and `repoSource` (how
  `repo` was resolved, see below). A row that cannot be
  attributed keeps the key `unknown`; filter on `unknown` to select those rows. `model` has no
  source yet, so it is always `unknown`.
- Metrics: commands, measured commands, coverage (`measured / commands`), CPU and wall seconds,
  CPU and wall seconds per measured command, maximum and nearest-rank P95 command RSS bytes, and
  counters by commit status and measurement state. CPU and wall time are additive. RSS is a
  per-command OS maximum, never summed. Unmeasured commands count as commands, never as zero cost.
- `collection` (and `getComputeStatus`) reports collector health separately from coverage: last
  pass, lag, `partial`/`budgetExhausted`/`truncated` reads, errors, pending and finalized runs, and
  `complete`.
- Repository ownership (issue #1705, `app/computeRepo.ts`) is **workflow ownership**: the repo of
  the run whose process instance issued the command, not the checkout it ran in. An agent that
  clones a sibling repo is still charged to the run that asked for it, because the projection
  records no checkout. Evidence comes from existing linkage only: `feature_runs`, `plans`,
  `delivery_units` (a plan-task's own child process) and `pull_requests` by `process_key`, and
  `rounds` by `process_instance_key` (PR convergence). The command's own process wins (`repoSource`
  `process`); otherwise its root (`root`). Evidence that names more than one repo is `ambiguous`
  and never falls back to the root, so no arbitrary sibling repo is charged. No evidence at all is
  `unlinked`. Both stay repo `unknown`. Repos compare case-insensitively and are reported in lower
  case, so the summary filter, the breakdown and `computeGuidance` agree. Lookups touch only the
  window's distinct process keys, through indexes (migration 260). They read existing retained rows
  at read time: no transcript rescans, no external calls. Limitations: a process with no linkage
  row (for example maintenance or triage runs, or one whose run row was deleted) stays `unlinked`.
  `app/computeRepo.test.ts` compares coverage against the old feature/plan-only lookup on a fixed
  fixture.
- Access control matches the other Velocity reads: when `NANO_PR_WEBHOOK_SECRET` is set, callers
  must send it in `x-hook-secret`.

## Sampled memory-seconds (issue #1825)

Peak RSS cannot tell a brief spike from sustained load. Workers that implement nano-coder
[#601](https://github.com/nanobpm/nano-coder/issues/601) add an optional `memorySample` to the
`nano.toolResources.v1` block:

```json
{ "kind": "nano.toolResources.v1", "wallUs": 12000000, "userUs": 20000000, "systemUs": 4000000, "maxRssBytes": 1073741824,
  "memorySample": { "version": 1, "rssMiBMs": 6144000, "coveredMs": 11900, "sampleCount": 119, "intervalMs": 100, "scope": "process-tree", "partial": false } }
```

The fixture `test/fixtures/agent-history-memory-sample.json` holds real-shaped history items for
every case, and `app/computeMemory.test.ts` runs it through storage, the API and the UI.

- **Parsing** (`app/toolResources.ts` `parseMemorySample`) keeps only the counters. Sample streams,
  PIDs, paths and arguments are dropped. Each measured command gets a `memory_state` (migration 276):
  `sampled`, `partial`, `none` (no sample: a legacy worker, an unsupported platform or a command
  too short for one interval), `unknown_version` or `malformed`. An invalid sample never invalidates
  the command's CPU, wall or peak RSS. Rows written before #1825 read as `none`.
- **Units.** `gibSeconds = Σ rssMiBMs / 1024000`. The MiB·ms integers are summed first and
  converted once. GiB·s is reported next to CPU seconds.
- **No invention.** GiB·s sums measured samples only. It is never derived from peak × duration and
  never extrapolated over gaps or to unsampled commands. `gibSeconds` is `null` when a bucket has
  commands but none was sampled (unknown, not zero).
- **Partial data stays visible.** Partial samples (missed intervals, unreadable children) count
  toward `gibSeconds`, and they are also reported in `partialGibSeconds` and `memoryPartial`. They
  are an undercount of those commands.
- **Coverage.** Every metric block (summary totals, breakdown groups, test economics rows) carries
  `memorySampled`, `memoryPartial`, `memoryCoverage` (`(sampled + partial) / commands`),
  `memoryCoveredSeconds` and `byMemoryState`. Hourly series points carry `gibSeconds`,
  `memorySampled` and `memoryPartial`.
- **Not host memory.** The producer sums the RSS of every process in the command tree, so pages
  shared between processes count once per process. GiB·s is additive per-process memory over time,
  **not** physical host consumption. Host memory is a separate series (issue
  [#1824](https://github.com/nanobpm/nano-workforce/issues/1824)). Peak and P95 RSS are unchanged.
- Observability only: nothing in admission or scheduling reads these figures.

**How to verify.** Pick a repository whose workers run the upgraded producer, then compare a
filtered read against the Velocity panel:

```sh
d8ctl … compute summary --since=24h --repo=owner/name      # totals.gibSeconds, memoryCoverage, byMemoryState
d8ctl … compute breakdown --since=24h --by=command --repo=owner/name
d8ctl … compute breakdown --since=24h --by=worker
d8ctl … compute tests --since=7d --repo=owner/name          # repos[].gibSeconds per test population
```

`GET /app/api/compute?since=24h&repo=owner/name` returns the same figures. A repository whose
workers are not upgraded yet shows `memoryCoverage` 0 and `gibSeconds` null, never 0. Use
`--repo=unknown` to inspect commands with no repository.

## Drilling into executions (issue #1560)

`app/computeExecutions.ts` lists the individual commands behind an aggregate, from the same rows
and filters as the summary and breakdown, so a filtered list always adds up to the filtered total.

```sh
d8ctl … compute executions --since=24h --command=npm --sort=cpu --limit=20
d8ctl … compute executions --since=7d --repo=owner/name --status=DISCARDED --sort=rss --cursor=<page.nextCursor>
```

- `sort` is `cpu`, `wall` or `rss`, most expensive first. Unmeasured commands (and measured ones
  with no RSS) sort last: unknown is not zero. Ties break on the Agent History identity
  (`agentInstanceKey`, `historyItemKey`), so the order is total and stable.
- Pagination is keyset: pass the previous page's `page.nextCursor`. A command collected between two
  page reads never shifts or repeats rows. `limit` is 1–200 (default 50).
- Filter values are validated: `status` must be `PENDING`, `COMMITTED`, `DISCARDED` or `unknown`,
  `repoSource` one of `process`, `root`, `ambiguous`, `unlinked`; a blank or unknown value is a 400.
- Each row carries identifiers (agent instance, history item, process, root process, definition,
  job, element instance), classification and counters. It never carries the command, its output or
  environment. `transcriptPath` is the Cockpit route focused on the owning process and the row's agent run
  (`#/cockpit/<process>/agent/<agentInstanceKey>`, which opens that run's history), which reads the
  history through its own guarded door. Once the item is older than the engine's history retention
  (`history: "expired"`) or the row has no process, the link is null.
- Velocity: click a breakdown row's value to list its executions, re-sort them, page through them (a cursor keeps page 1's time window)
  and open the transcript.

## Attribution (issue #1558)

`app/computeAttribution.ts` is the ONE read that attributes the projection to deliveries, workflow
stages and agents. The API doors, `d8ctl nwf compute …` and the Velocity **Compute by delivery** panel
all call it.

| Read | Operation | CLI |
| --- | --- | --- |
| Deliveries + cohorts | `GET /app/api/compute/deliveries?since=7d` (`getComputeDeliveries`) | `d8ctl nwf compute deliveries --since=7d` |
| One delivery | `GET /app/api/compute/delivery?id=feature:owner/repo#12` (`getComputeDelivery`) | `d8ctl nwf compute delivery --id=…` |
| One agent instance | `GET /app/api/compute/agent?key=…` (`getComputeAgent`) | `d8ctl nwf compute agent --key=…` |

**Correlation uses existing identifiers only.** An execution's `process_instance_key`, then its
`root_process_instance_key`, is looked up in `delivery_units.process_key` (a plan-task lifts to its
parent epic, so nested processes roll up), then in `pull_requests.process_key` and
`rounds.process_instance_key`. A PR that a delivery unit carries (`pr_key`) rolls up to that unit;
otherwise the delivery is `pr:<owner/repo#N>`. Rounds are persisted at their end, so an execution
belongs to the first round of its process instance whose end is at or after it; one after the last
persisted round (a round still running, or post-loop work) is reported as `round unknown`. The host comes from `agentic_correlation` by `job_key`. The
model is not recorded by any existing identifier, so it is reported as `null` (unknown).

**Rules.**

- Each execution resolves to at most one delivery, so it counts once. Executions with no linkage are
  reported as `unattributed`, never dropped or merged into a delivery.
- Stage (where in the workflow: plan, implement, review, fix-ci, rebase, merge, …) and purpose (the
  command kind: build, test, check, …) are separate breakdowns of the same total. Verification is a
  purpose, not a stage, so it is never counted twice.
- A CPU figure is `null` ("unknown") when nothing in the bucket was measured. Every total carries its
  coverage: measured vs unmeasured executions by reason.
- Superseded (DISCARDED) and in-flight (PENDING) attempts count. The split is reported by attempt
  status.
- A delivery is `completed` when its unit status is in the canonical terminal set (a PR: merged,
  converged, abandoned, closed or failed, or `merged_at` set), or when its engine instance was
  terminated (cancelled); otherwise `in_flight`.
- **Cohorts.** CPU per merged PR covers PRs whose `merged_at` falls in the window. CPU per completed
  feature covers non-plan-task delivery units that completed in the window, timed by the engine's
  terminal transition (`_urban_instance_state`, else `engine_completed_at`) — never `updated_at`,
  which later edits such as a dismissal bump. A unit with no known completion time joins no cohort.
- An explicit merge task (an element named `…merge…`, e.g. `trial-merge`) is the `merge` stage in
  any process. Each cohort reports `completed` (the population), `withExecutions`, `measured` (the
  denominator of `cpuUsPer`), the total and its coverage.

## Repository cost profiles (issue #1561)

`app/computeGuidance.ts` derives a versioned (`version: 1`), bounded profile per repository from
the same canonical read. `getComputeGuidance` (`GET /app/api/compute/guidance?repo=owner/name`,
`d8ctl … compute guidance --repo owner/name`) exposes it. It is a read only: nothing injects it
into an agent prompt, and it changes no admission, toolchain, required check or merge criterion.
Advisory guidance stays a separate, default-off experiment.

- Window: the last 30 days. Groups are known command categories (family + kind) by scope;
  `unknown`, `other` and `compound` are excluded. Each group reports commands, measured commands,
  coverage, median CPU seconds per measured command and nearest-rank P95 command RSS.
- A group is comparable with at least 20 measured commands and at least 80% coverage. Two scopes of
  the same category are compared only when the costlier median CPU is at least 2x the cheaper one
  and at least 1 CPU second more per command.
- `suppressed` names why no comparison is offered: `collection-never-ran`,
  `collection-incomplete` (partial, truncated or erroring collection), `collection-lagging` (lag
  over 24 hours), `no-observations`, `stale` (newest observation over 7 days old), `sparse` (no
  comparable group) or `incomparable` (no material difference). Suppressed profiles keep their
  group numbers but carry no comparisons.
- Profiles are not stratified by platform or toolchain (`stratified: false`): the projection has no
  reliable source for either, so mixed cohorts are pooled rather than split on guesses.
- Cost never implies equivalence. Every profile carries a fixed caveat: a cheaper scope may verify
  less, and cost says nothing about cache state or correctness.
- Output is only allowlisted classifier labels, numbers and fixed templates. A stored label outside
  the allowlist is counted in `untrusted` and dropped.

## Activation guidance experiment (issue #1562)

Off by default. Leave it off while collecting the baseline. Set `NANO_COMPUTE_GUIDANCE=on` to
enable it (`app/computeActivationGuidance.ts`).

- **Cohort.** Each delivery run is put in `control` or `treatment` by a hash of its run key. Retries,
  re-dispatches and relaunches of the same run always get the same arm.
- **What is appended.** Treatment agent nodes get one fixed template at the end of the seeded
  `appendPrompt`. It holds up to three of the repository's profile comparisons, with measured median
  CPU and sample counts. Labels are checked against the classifier allowlists and numbers must be
  finite. A stored string, raw command or transcript text is never used. The template suggests
  targeted checks during development only. It says that every required acceptance check must still
  run, and that it sets no command limit and changes no tool.
- **Fail open.** If the experiment is disabled, the profile is unavailable, stale or suppressed,
  there is no repository, or nothing is comparable, the prompt is unchanged. The profile is read once
  per repository at dispatch from the local projection. There is no network call and no per-command
  work.
- **Exposure log.** While enabled, `compute_guidance_exposures` gets one row per agent node:
  `cohort`, `guidance_version`, `seeded` (guidance was written into the node's prompt), and a `reason` when it was not (`control`,
  `stale`, `unavailable`, `sparse`, …). Seeded is the dispatch-time decision, not exposure: a node
  that never activates (an unselected branch, a cancel while queued) never sees its prompt, so count
  exposure as seeded nodes whose job activated.

## Evaluating guidance cohorts (issue #1563)

`GET /app/api/compute/evaluation?since=30d&minSample=10` (`d8ctl … compute evaluation`) compares
delivery-graph runs launched in the window (`app/computeEvaluation.ts`). It is a read-only report:
it enables no guidance and changes no verification gate.

- **Arms, by assignment.** `baseline` = runs with no exposure rows (guidance disabled at dispatch),
  `control` and `advisory` (the experiment's `treatment`) from `compute_guidance_exposures`. Runs are
  never regrouped by exposure; actual exposure (seeded nodes whose job activated) and the guidance
  versions are reported per arm. An exposure is joined to its activation by the compiled element
  (`compute_guidance_exposures.element_id`, matching the job type `…@<element>_task` literally); rows
  recorded before that column existed count under `unknownActivationNodes`, never as unexposed. Runs
  carrying another experiment's version (compiler, caching …), more than one arm, or more than one
  guidance version are excluded and counted under `population.excluded`.
- **Every attempt counts.** CPU covers the run's own instances and its member PRs
  (`pull_requests.root_request_key`), including superseded and in-flight attempts and failed and
  unfinished runs. `cpuUsPerSuccess` divides that by successful runs (`merged`/`done`/`converged`);
  with zero successes it is `null`.
- **Quality.** Outcomes (succeeded / failed / unfinished), median elapsed time of successful runs,
  verification failures (distinct fix-ci activations), remediation rounds (member-PR rounds that
  addressed findings, distinct per convergence instance and round), escalation rate and member-PR merge rate.
- **Unknown is not zero.** AI credits and the model are not recorded, so they are `null` with reason
  `not-recorded`. Coverage is reported beside CPU.
- **Known gaps.** Activation evidence comes from the latest-attempt activation ledger (pruned after
  30 days), graph CPU resolves through the run's current process key, verification failures count
  fix-ci activations that produced a measured command, and escalations are member-PR escalations
  only. Read these figures as lower bounds until the evidence is retained per launch.
- **Sample sizes.** An arm or segment (repo, stage, model) below `minSample` runs is flagged
  `insufficient-sample` and its comparison is withheld. Control vs advisory is a randomized
  comparison; anything against baseline is observational. No comparison is labelled causal.

## Wrapped versus mixed commands (issue #1706)

`app/commandClassifier.ts` ignores segments that carry no workload of their own, so a single test
run keeps its family, kind and scope when it is wrapped:

- environment assignments and timing/scheduling wrappers: `env`, `time`, `nice`, `ionice`,
  `taskset`, `timeout`, `stdbuf`, `nohup`, `sudo` (`ionice -p` / `taskset -p` act on an existing
  process and are not unwrapped);
- redirections (`> out.log 2>&1`, `&>`), dropped by the tokenizer;
- exit-status plumbing and shell state: `exit`, `return`, `wait`, `ulimit`, `unset`, `set`,
  `shopt`, `[[ … ]]`, `test`, and bare `rc=$?` assignments;
- passive output filters: `tee`, `tail`, `head`, `grep`, `ts`, `nl`, `fold`, `strip-ansi`,
  `ansi2txt` and similar.

Anything else stays conservative. Two or more substantive commands (`npm test && cargo test`,
`npm run build && npm test`) are `compound` and their CPU is never split or charged to tests.
`source`, `xargs` and other dynamic commands count as substantive. Command substitution,
subshells, heredocs and unterminated quotes are `malformed`. Quoted operators are data.

Classification happens when a row is collected. Rows already stored keep the label they were
given; they are not reclassified and no transcript is replayed. So a share of `compound` CPU in a
window that starts before this change is historical, and it falls only as new rows arrive. To
measure what is still unattributed, compare `GET /app/api/compute/breakdown?by=kind` (or
`by=command`) over a window that starts after the upgrade: the `compound` and `unknown` groups'
`cpuSeconds` are the residual.

## Test economics (issue #1707)

`GET /app/api/compute/tests` (`getComputeTestEconomics`, `d8ctl … compute tests --since=7d`) and the
**Test economics** block at the bottom of the Velocity → Compute usage panel answer "where does measured
test CPU go?". It is a derived read over the same canonical rows as `compute summary|breakdown`
(`app/computeTestEconomics.ts` over `computeRows`): the same windows (24h/7d/30d/90d), the same filters
(`kind` is fixed to `test`), the same shared-secret guard and the same repository ownership (#1705) and
classifier scopes (#1706). One request reads the window once — no per-repo requests, no transcript
scans, no external calls.

What it shows:

- **Leaderboard** — repositories ranked by measured test CPU, with the `unknown` (unattributed) row kept.
  Per repo: invocations, measurement coverage, full-suite (workspace) share, median/P95 wall and CPU,
  P95 per-command RSS, how its repo was resolved (`repoSources`), and the **residual** CPU of
  `compound`/`unknown`-kind commands in the same repo (it may hide tests the classifier could not prove,
  and is never charged to tests). The four scopes — `workspace`, `package`, `targeted`, `unknown` — sit
  side by side.
- **Drill-down** (all repos, or the `repo` filter / the panel's *drill-down repo* picker): by runner ×
  scope (the runner is the classifier's command family — the only safe runner signature recorded), by
  workflow stage (BPMN element), repeats within a run (process instance, else job; invocations with no
  run linkage are counted apart), **tests per merged PR** with the explicit denominator (every PR merged
  in the window, linked through `computeAttribution`'s delivery index) and a trend whose empty intervals
  are `no-data`, `unmeasured` or `not-collected` (past the collector's watermark) — never zero.
- **Unavailable dimensions** are named, not invented: there is no per-suite signature (no suite name or
  argv is stored) and no model.
- **Advisory candidates**, per (repo, runner), only with ≥ `minSamples` measured runs at ≥ `minCoverage`
  (the thresholds ship in the response): `missing-light-path` (full-suite runs, no targeted/package run
  seen), `targeted-guidance` (a light path is used but the full suite is ≥ `fullSuiteShare` of runs),
  `expensive-targeted` (targeted median CPU ≥ `expensiveTargetedCpuSeconds`). Workspace and targeted
  runs test different populations, so the read never subtracts one from the other, never claims a saving
  or equivalence, and changes no verification gate.

### Before/after workflow

1. **Before:** `d8ctl … compute tests --since=30d` (or the panel at 30d). Note the top repositories, their
   full-suite share, attribution/measurement coverage and any candidates; check the residual CPU so a
   large `compound`/`unknown` share is not mistaken for "no tests".
2. **Change** one thing for one repo (e.g. document a targeted test command in its `AGENTS.md`, or ship a
   cheaper light path).
3. **After:** wait for a full window to pass (or compare the 7d read a week later) with
   `--repo=<owner/name>`; compare the same repo's same scope rows (run counts, full-suite share and
   per-run medians), the per-run full-suite frequency and tests per merged PR — always with their
   coverage and denominators. Treat a coverage or denominator shift as a confounder, not a result.
