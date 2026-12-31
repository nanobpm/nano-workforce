# Nano Workforce — agent operator guide

You are helping a human operate a running **Nano Workforce** instance: a durable
orchestration app that drives pull requests to **review convergence** and **merges** them,
takes whole issues through **plan → implement → converge** across a fleet of coding agents,
and runs agent-authored **delivery graphs**.

- **App control API base:** `__BASE__`
- **Engine (Camunda-8 v2 REST) base:** `__ENGINE__`
- **Source repository:** `nanobpm/nano-workforce`

**CLI first.** Drive this instance with the generated `c8ctl nwf …` commands (built from
this instance's OpenAPI spec). The bootstrap skill at `__BASE__/agent/skill` sets that up, and
the driver skill at `__BASE__/agent/skill?variant=driver` is the playbook for it.
**Alternatives:** over MCP, call the projected tool named in each recipe; with neither CLI nor
MCP, use the curl door in the §10 crosswalk. If the deployment sets
`NANO_PR_WEBHOOK_SECRET`, add `-H "x-hook-secret: <secret>"` to **every** request — the
read endpoints (`/version`, `/status`, `/escalations`, `/agent`, `/agent/guide`, …) are
guarded too, not only the POSTs.

---

## 0. Orient yourself first

Confirm what is running and what is in flight before you act.

```bash
curl -sS __BASE__/version | jq   # tool: getVersion: app/urban version, git sha, uptime
curl -sS __BASE__/status  | jq   # tool: listActivePrs: every PR in flight
```

`/status` also carries the running app's build identity as a top-level `version` object
(`{ version, gitSha }`, the same source as `/version` — env override, then the live `.git`
checkout, then the release-baked `build-info.json` an npm install ships), so the endpoint
everyone polls answers "is the fix live?" in one call.

`/status` lists every in-flight PR and delivery-graph run as ONE Camunda-shaped list,
`items` (with `page.totalItems`); each row has a `kind` of `"pr"` or `"delivery"`. A follow-up parked
behind a parent PR is `"parked"`. A feature or epic run appears (`"feature"` / `"epic"`) only while
it is parked on an engine incident; use `/run?key=` to look one up at any time. (The
legacy `prs`/`deliveries` arrays and `count` were removed in the breaking release after v0.212.0 — #972.)

**Filter server-side, not with `jq`** (#1060): `/status?kind=pr|delivery|parked|feature|epic&repo=o/r&key=o/r%23N&status=escalated&hasEscalation=true&updatedSince=<ISO>`;
`/escalations?kind=feature|epic|plan|pr|delivery|agent&repo=o/r&key=o/r%23N`. Filters AND together,
repeated values OR (URL-encode `#` in `key` as `%23`), `page.totalItems` is the filtered count, an unknown value is a `400`.

Each PR row carries `prKey` (`owner/repo#123`), `status`, `round`, `processInstanceKey`
(the **engine process-instance key**, the bridge to §5), `openEscalation`,
`activeWorker`/`leaseUntil` (an agent holds the round, or the job is just queued), and
`updatedAt`.

It also carries the run's **merge intent** as a structured `merge` block (so "will this PR
merge?" is a read, not a guess):

```json
"merge": { "requested": true, "enabled": true, "effective": false, "blockedBy": "human-approval" }
```

| field | meaning |
|---|---|
| `requested` | the run's merge intent — the `autoMerge` process variable on its convergence loop (a loop seeded before that variable existed derives it from the inverse of the legacy flag). |
| `enabled` | the deployment's global `NANO_PR_AUTO_MERGE` switch. |
| `effective` | `requested && enabled && !humanApproval` — the run merges with no further gate. |
| `blockedBy` | why a *requested* merge will not proceed: `"env"` (the global switch is off) or `"human-approval"` (parked at the merge-approval task). `null` when the merge is effective — and when the run is converge-only (`requested: false`), which is a *choice*, not a block. |

The same intent is on the engine variables of the loop itself: query the instance
(`processInstanceKey`) for `autoMerge` — it is always seeded, so a missing `autoMerge` means a loop
started before this version (read `convergeOnly` and invert it there).

---

## 1. Submit a PR for review convergence

One PR → one durable `convergence-loop`. Each round runs a `senior:pr-review` agent. Between
rounds the process waits durably for the next review (the poller republishes `review-ready`),
so review latency never holds an agent slot.

```bash
# tool: startConvergenceLoop
curl -sS -X POST __BASE__/actions/start/convergence-loop \
  -H 'content-type: application/json' \
  -d '{ "pr": "owner/repo#42", "autoMerge": true, "maxRounds": 8, "dependsOn": ["owner/repo#40"] }'
```

| field | type | meaning |
|---|---|---|
| `pr` (or `url`) | string | `owner/repo#123` or a PR URL. Required. |
| `autoMerge` | boolean | `false` = review only, stop at `converged`. `true` = converge **then merge**. **Omitted = merge** (the merge path is the default). Merging also requires `NANO_PR_AUTO_MERGE` on (the default); a per-request value only ever narrows to review-only, it never forces a merge when the global switch is off. Choose deliberately — to guarantee review-only, set `autoMerge: false` explicitly. |
| `maxRounds` | integer | round cap before escalating (1–100; default `NANO_PR_MAX_ROUNDS`, 20). |
| `dependsOn` | string[] | `prKey`s that must land before this one merges. |
| `autoResolveEscalations` | boolean | opt in to the escalation steward (§3). Absent ⇒ the project default `NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT` (itself `false` unless set); an explicit `false` always opts out. |
| `autoAcceptAfterRounds` | integer | OPT-IN auto-accept of residual "Needs a closer look" findings after N rounds (§3, *Auto-accept residual findings*). 0–100; `0` = off; omitted = the repo default. Also accepted by the feature start door. |
| `agentSlaTimeout` | string | OPTIONAL per-run agent SLA (issue #1160): an ISO-8601 duration (e.g. `"PT4H"`) bounding this run's agent steps instead of the global `NANO_PR_AGENT_SLA_TIMEOUT` (default `PT2H`). It is the ceiling: the absolute limit from when a worker claims the job, however much progress it makes; waiting for a worker never counts. A claimed job also escalates after `PT30M` without progress (`NANO_PR_AGENT_PROGRESS_LIMIT`), and an unclaimed one raises a capacity escalation after `PT1H` (`NANO_PR_AGENT_QUEUE_LIMIT`) without being cancelled (issue #891). Capped at `PT8H`; a malformed, zero or larger value is a `400` (`nwf start feature\|pr --agentSlaTimeout=PT4H`). Omitted ⇒ a `size:large` label on the issue/PR selects `PT4H`, else the global default (precedence: explicit > label > per-job-type default > global default). The implement (`senior:feature`) job alone has a per-type default of `PT6H` (`NANO_PR_AGENT_SLA_TIMEOUT_FEATURE`, issue #1336; source `type:senior:feature`), which a size label never shortens; every other agent job keeps `PT2H` unless `NANO_PR_AGENT_CEILINGS` lists its type. A feature's PR (convergence + merge loops) inherits the run's SLA. Echoed as `effective.agentSla` `{timeout, source}`, shown as **Agent SLA** on the feature page, and named in the SLA escalation question. Also accepted by the feature start door. |
| `priority` | integer | OPTIONAL run priority (issue #2053): `2` critical, `1` high, `0` normal, `-1` low; anything else is a `400`. When workers are busy, or a repo's `prLimit` holds starts, higher goes first, then the older. Long waits raise it, so low-priority work still runs. It orders jobs within one job type only: it does not choose between job types, interrupt running work, or speed up GitHub's CI queue. Omitted ⇒ the issue's or PR's priority label, else the priority of the run that opened the PR, else `0`. Also accepted by the feature, epic, epic-set, graph and batch start doors (a batch: the most urgent label among its issues). Shown on `/status`. An operator changes a running run with `nwf priority set <key> <priority>`. |
| `customInstructions` | string | OPTIONAL free-text steering appended to **every** converge round's agent prompt (review-round and adversarial-review) under a `## Operator custom instructions` block — e.g. `"commit as josh.wulf@camunda.com"`, `"don't touch file X"`, `"keep the diff small"`. Blank/whitespace is treated as absent (the prompt stays byte-identical to no-instructions); a non-string is a `400`. Persists across reconverge re-dispatches. Read it back as `hasCustomInstructions` on the PR's `/status` row. |

The local adversarial-review stage (a `senior:adversarial-review` pass before each Copilot review) is **off by default** (#883): `NANO_PR_MAX_ADVERSARIAL_PASSES` defaults to `0`. Set it to `1` or more in the deployment env to opt in.

Overlapping PRs (shared changed files) are **not** ordered automatically (issue #1496): overlaps
are not detected (issue #1931) and the merge queue and rebase agent handle conflicts. To
make a PR wait, declare it with `Depends-on: owner/repo#N` in the PR body or `dependsOn`. A
repo can opt into automatic ordering with `"overlap": { "serialize": true, "minSharedFiles": N }`
in its merge-protocol descriptor.

Idempotent on the PR key: re-POSTing refreshes the record instead of starting a second
loop. The 202 response echoes `prKey` and `processInstanceKey`.

`autoMerge` must be a JSON **boolean** — a string (`"true"`) is a `400` at every start door
(`startConvergenceLoop`, `startFeature`), never a silent review-only run. To *read* the intent
back, use the `merge` block in `/status` (§0). There is **no supported way to flip merge
intent on a running loop**. Direct variable writes onto a live instance (e.g. `autoMerge=true`)
are **unsupported and timing-dependent, not reliable no-ops**: the agent tasks guard-restore the
seeded value, so a write is usually overwritten — but a write that lands while the loop awaits
merge approval is never restored and reaches `pr.finalize`, where it can change whether merging
starts. To change the intent, cancel the run (`cancelInstance`, §7) and re-submit with the
intent you want.

---

## 2. Submit an epic (plan → implement → converge)

A planning agent splits an issue into levelled tasks. One implementation agent per task
opens a PR, and every PR is enrolled in its own convergence loop (§1).

```bash
# tool: startPlanFanout
curl -sS -X POST __BASE__/actions/start/plan-fanout \
  -H 'content-type: application/json' \
  -d '{ "issue": "owner/repo#123", "baseBranch": "epic/agent-protocol" }'

# Single issue → one PR, no planning (tool: startFeature). Adds `converge` and `autoMerge`.
curl -sS -X POST __BASE__/actions/start/feature \
  -H 'content-type: application/json' \
  -d '{ "issue": "owner/repo#123", "baseBranch": "main", "confirmDefaultBase": true, "converge": true, "autoMerge": true }'
```

**`start/feature` merge-intent flags.** The flags form an implication chain —
`humanApproval ⇒ autoMerge ⇒ converge` — so a `true` flag is never silently dropped:

| `converge` | `autoMerge` | `humanApproval` | Result |
|---|---|---|---|
| omitted/`false` | omitted/`false` | omitted/`false` | implement + open the PR, then stop (no review, no merge) |
| `true` | omitted/`false` | omitted/`false` | converge review, no merge |
| omitted/`true` | `true` | omitted/`false` | `autoMerge: true` **implies `converge: true`** — converge, then merge |
| omitted/`true` | omitted/`true` | `true` | implies `autoMerge` + `converge` — converge, human approval, merge |
| `false` | `true` | any | `400` — `autoMerge requires converge: true` (contradiction) |
| `false` | omitted | `true` | `400` — `humanApproval requires converge: true` (contradiction) |
| any | `false` | `true` | `400` — `humanApproval requires autoMerge: true` |

A started run's 202 echoes the **effective** `converge`, `autoMerge`, `humanApproval`, so the
caller sees the implied value. A non-boolean flag (e.g. `"true"`) is a `400`.

**`start/feature` repo lock (`exclusive`).** Every feature run takes a per-repo lock before it
implements. The default is **shared**: shared runs work side by side and only wait behind an
exclusive one. `exclusive: true` (`nwf start feature --exclusive=true`) waits until every other run
in the repo has finished — including runs started before the lock shipped, which count as implicit
shared holders — and no other run starts while it holds the repo. A waiting run shows status
`waiting_lock`. The lock is released when the run ends, and on `nwf cancel`.

**How the repo lock behaves (issues #1290, #1315–#1320).** One readers-writer lock per repo, held
in `repo_locks` (`app/repoLockStore.ts`; the grant rule is `planGrants` in `app/repoLock.ts`: FIFO with
writer priority — shared runs are granted side by side unless an exclusive request is held or queued
ahead; an exclusive request is granted when it is first in the queue and nothing is held).

- **Where it is acquired.** Every run that writes to a repo takes the lock in a `lock-wait`
  subprocess (`lock.acquire` → granted? → else an event-based wait on `lock-granted` racing a
  re-check timer, then acquire again): `feature.bpmn` before implementing (its run's mode);
  `plan-fanout.bpmn` once per plan, before planning, under the run key `plan:<planKey>` (one hold
  for the whole plan, not per cell); compiled delivery-graph agent steps (`app/deliveryGraphCompiler.ts`)
  per step, always `shared` — a graph is never dispatched exclusive, so its steps never block each
  other; `convergence-loop.bpmn` (PR runs, always `shared`) before the first round, unless the PR is
  covered by a parent hold (below). A PR run already in flight when an exclusive request arrives
  keeps its shared hold and finishes. Runs started before the lock shipped count as
  implicit shared holders until they end.
- **Covering holds vs. PR-owned rows.** A child PR run is **covered** by its parent's hold when that
  hold is `held`: the owning feature run (`feature_runs.pr_key`) or the owning plan-fanout run
  (`plan:<planKey>`, via `plan_tasks.pr_key`/`draft_pr_key`) — see `grantCoveredPrRun`. A queued parent
  covers nothing yet (the child keeps waiting), and an `exclusive` request is never satisfied by a
  merely `shared` cover.
  - *Feature parent.* A child with no PR-owned row stays row-less and runs under the feature's row,
    so `nwf lock status` shows only the feature's run key, and that is the key to release. If the PR
    already acquired its own row before the feature association was recorded, that row is kept (and a
    queued one is granted in place under the cover — `grantRowRedundantUnderCover`), so **both** keys
    are holders and both must be released. The feature's
    own `lock-release` passes `retainWhileChildPrLive`, so its hold (and its mode) is **retained** while
    the child PR run is live — an exclusive feature keeps exclusive protection through convergence and
    merge — and is freed when the PR run's terminal release finds the PR settled.
  - *Plan parent.* The plan hold is never retained for, or parked by, one slice. A row-less slice
    granted under it gets its **own** row under its `pr_key` (its requested mode, `held` — or `queued`
    if it asked for `exclusive` under the plan's `shared` hold), so it keeps protection after the plan's
    hold ends. The plan's `plan:` prefix keeps its row and `lock-granted` correlation distinct from a
    feature run of the same issue key (`lockRunKeyOf`).
  - *No cover.* The PR run acquires its own row under its `pr_key`.

  A PR-owned row follows the PR across its convergence/merge instances (`rebindRepoLock`) and is fenced
  by `process_key` (`fencePrOwner` on cancel, plus the incarnation guard on release), so a superseded
  instance's late release never frees its successor's lock. Locks are released on the owning process's
  terminal and cancel paths (merged, abandoned, cancelled, failed) and by `nwf cancel`.
- **Bounded wait (`drainTimeout`).** Each `lock-wait` carries an interrupting timer boundary
  (`lockDrainTimeout`, default `PT6H`). When it fires, a `lock-drain-escalation` asks a human, naming
  the repo: `{ "resolution": "wait" }` waits another round, `{ "resolution": "abandon" }` ends the run
  (and releases its row). On a delivery-graph agent step, `abandon` skips only that step: its lock row and the
  GitHub issue claims it added are released at once, even while other steps wait. An issue another step of
  the graph also closes stays assigned until the graph ends.
- **Reconciler (restart safety).** A poller pass (`pollRepoLocks`, `app/repoLockReconciler.ts`)
  tombstones any live row whose run has reached a terminal state in the read model (a run it does
  not know is left alone) and re-runs the grant rule, so an exclusive request is granted on the pass
  after the last holder ends, even if a `lock-granted` publish was lost. A run whose PR is still in the
  merge queue keeps its hold, even when the run was cancelled. The hold ends once GitHub confirms the PR
  merged (`pr_merge_verifications`) or closed; for a cancelled run the poller asks GitHub
  (`settleEndedQueueEntries`, `app/endedQueueEntries.ts`).
- **Inspect and override.** `nwf lock status [repo]` (`GET /app/api/locks?repo=owner/repo`) lists,
  per repo, the holders (`implicit: true` for legacy runs), the FIFO queue (`position`, `since`, and
  `waitingFor` — the runs it drains behind), and `exclusivePending`/`draining`, summarised as e.g.
  `exclusive pending: o/r#12, draining 4 runs`. `nwf lock release <repo> <runKey>`
  (`POST /app/api/actions/lock/release { repo, runKey, actor?, reason? }`) is the operator-only,
  audited override for a stuck holder: it releases the row and grants the next waiter (`404` when the
  run holds nothing). It is not on the MCP surface — agents escalate instead.

Idempotent on the plan key. The 202 response echoes `planKey` and `processInstanceKey`, and the
plan's PRs appear in `/status` as ordinary convergence loops. Both doors accept
`autoResolveEscalations` (absent ⇒ `NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT`), and it propagates to every child the run spawns.

**Base-branch admission.** `baseBranch` is checked before anything fans out:

1. **Required.** Blank or absent → `400 MissingBaseBranchError`. An implausible name →
   `400 InvalidBaseBranchError`. There is no silent default.
2. **Only `epic/*` is created if missing** (off the default branch's HEAD; an existing branch
   is never reset). Any other missing base → `400 BaseBranchMustExistError`.
3. **The repo default branch needs `confirmDefaultBase: true`**, else
   `400 DefaultBaseNotConfirmedError`, because every task then lands straight on it.
4. **Shared base.** Another active epic on the same repo and custom base →
   `409 SharedBaseError`, unless you pass `allowSharedBase: true`. The default branch is exempt.

**Build hygiene.** Workers are ephemeral, so implementation prompts (`feature.md`,
`fix-ci.md`) tell agents to read the target repo's `AGENTS.md`/`CONTRIBUTING.md` build
recipe, run its dependency warm-up once (e.g. camunda: `./mvnw install -Dquickly -T1C`),
then build only the changed module offline (`./mvnw -Dquickly -o -pl <module> <goals>`),
never a cold `-am` reactor build per iteration. The recipe lives in the target repo, not here.

---

## 3. Answer escalations (unblock a human-in-the-loop wait)

A loop escalates when an agent returns `needs_input`/`blocked`, or when a safety net fires
(round cap, a review that never arrives, a merge conflict, unfixable CI). The process parks
on a native BPMN user task until someone answers.

```bash
# tool: listEscalations: every open escalation with userTaskKey, kind, subject, question
curl -sS __BASE__/escalations | jq
```

`/status` also carries a structured `openEscalation` pointer — `{ userTaskKey, kind, summary }`
(or `null`) — so you can answer straight from it. `listEscalations` remains the fuller
task-context surface (subject, question, findings). The raw task inbox is
`__BASE__/../../tasks/api/tasks`, and its UI for humans is at `__BASE__/../../tasks`.

**Answer** through the one door, `completeUserTask`, with the variables the task's kind
expects. Answering as an agent assignee? Use `agentCompleteEscalation` instead: it records
agent identity for attribution.

| kind (`elementId`) | `variables` |
|---|---|
| PR review loop (`wait-answer`) and merge loop (`wait-merge-answer`) | `{ "answer": "…" }` |
| Implementation task (`feature-escalation`) | `{ "resolution": "answer", "answer": "…" }` or `{ "resolution": "abandon" }` |
| Plan review (`plan-review-decision`) | `{ "directive": "revise", "notes": "…" }` (fresh review budget) or `{ "directive": "proceed" }` |
| Trial merge (`trial-merge-decision`) | `{ "action": "rebase", "notes": "…" }`; `action` is `proceed`, `rebase` or `abandon` (`notes` optional) |
| Feature readiness preflight (`readiness-escalation-pf`) | `{ "resolution": "acknowledge" }` keeps waiting: the gate re-checks silently and dispatches once the blocker lands, re-escalating only if it is still not ready after the acknowledged window. On the current `feature` definition that window is `P1D` or the probe's own effective timeout, whichever is longer (an acknowledgement never shortens a longer `probeTimeout` / `poll.timeoutMs`). Runs stay pinned to the definition they started on: pre-#1350 runs keep the old cadence, and runs on the #1365 definition re-escalate every `P1D` regardless of a longer timeout; while acknowledged, the last-attempt capability verification also runs on that cadence; `{ "resolution": "abandon" }` ends the run. On runs started on the current `feature` definition, while the task is open the preflight re-checks the same probe in a serial 10-minute loop (`pf_esc_tick`, at most one re-check outstanding); when it goes green the task is cancelled by the gate (no human answer) and the run proceeds once ALL prerequisites are ready. An answer terminates the loop, cancelling any in-flight re-check. Runs pinned to an older definition never re-check and need an answer (issue #1431); the escalation steward skips its own readiness re-probe for runs with this loop and keeps it only for older pinned runs |

```bash
# tool: completeUserTask
curl -sS -X POST __BASE__/actions/complete-user-task -H 'content-type: application/json' \
  -d '{ "userTaskKey": "<key>", "variables": { "answer": "Cap retries at 5 and proceed." } }'
```

The answer becomes the agent's next-round context and the loop resumes. Read the
`question`/`findings` first and give the smallest answer that unblocks it. The history is
durable: completed user tasks, plus the `escalations` table shown per PR on the Convergence page.

### Answering a churn escalation (issue #1871)

A churn escalation (`Convergence is not converging: …`) means review findings kept landing in one
file head after head. Your answer becomes a binding ruling, and every later round runs in **class
mode**: the round agent names the class of defect behind the findings, then either removes it by
design or states the limit it accepts and why. Its round summary records `Defect class:` and
`Choice:`. Patching only the reported form is not accepted.

If the **same file churns again** on the same PR, the question changes. It no longer offers a plain
retry. Choose one: simplify the design, accept a stated limit (write the limit), or split the rest
into a follow-up issue.

A stated limit counts. When the issue, the PR body or a ruling says what is out of scope, a finding
outside it gets a thread reply starting `nano-scope-limit: <limit>` and the thread is resolved. It
does not start another round, and the churn detector ignores it.

> **A delivery-graph `wait` escalation is different.** Completing it releases the gate
> **as not-ready**, so the downstream work runs against the unmet dependency. Read §9.2
> before clearing one.

### The escalation steward (opt-in auto-resolution)

Work submitted with `autoResolveEscalations: true` has its open escalations reviewed by the
**steward** every 30 minutes (`NANO_ESCALATION_STEWARD_INTERVAL`; `NANO_ESCALATION_STEWARD=off`
disables it). The steward submits the recommended choice through `completeUserTask` with
**agent** attribution. It is conservative:

- It waits a minimum age, so a human already answering wins.
- It never touches human-only kinds: merge approval, permission prompts, readiness gates,
  blocked/conformance acks, abandon.
- It **abstains** when the right choice is unclear, or when a subject has already been
  auto-resolved twice and escalated again.

**Project default.** Set `NANO_AUTO_RESOLVE_ESCALATIONS_DEFAULT=true` to make the steward the
default: every dispatch (feature, plan/epic, converge, delivery graph) that does not pass
`autoResolveEscalations` gets `true`; passing `false` still opts out. The start response's
`effective.autoResolveEscalationsSource` says which applied (`explicit` or `default`).

**Repository defaults.** `NANO_AUTO_RESOLVE_ESCALATIONS_REPOS` scopes the default to repositories:
a comma-separated list of `owner/repo` (on) or `owner/repo=false` (off), case-insensitive. Precedence,
highest first: an explicit run choice (`true` or `false`) → the repository entry → the project default.
A repository default is still `source: default`, so it applies on creation, hand-off, adoption and
retry exactly like the project default: it never overrides a recorded explicit opt-out and never
widens a run on its own authority. Nothing is enabled unless you list it.

**Why was a task skipped?** Every steward tick records, per open escalation task, one outcome:
`opt_out` (work not opted in), `unsupported` (human-only/protected kind or form, or unknown context),
`policy_filter` (refused by policy, e.g. a closer-look abstain category), `prior_decision` (already
resolved/abstained), `claimed` (a live steward run holds it), `too_young` (under the minimum age),
`stale` (unreadable timestamp), `budget` (claimed, but the subject's loop-guard budget is spent, so it
will abstain), `readiness_auto_ack` (handled by the readiness auto-acknowledge),
`eligible_not_processed` (eligible but not claimed this tick) or `processed`, plus per-tick totals.
An overlap no-op tick is recorded with `skippedOverlap: true`. Read them with `listStewardEligibility`
(`GET __BASE__/auto-resolutions/eligibility?subject=owner%2Frepo%23123` or `?userTaskKey=…`); URL-encode the subject — an unencoded `#` starts
a URL fragment, so the issue number never reaches the server filter. Identifiers only, never the question text.

**Opting in a live run.** Re-submitting with an explicit `autoResolveEscalations: true` switches it on
for work already in flight: `nwf converge` adopts it onto a live PR loop, and `start feature` adopts it
onto a live feature run (setting the run's durable flag). Adoption resolves like a fresh submit: an omitted field takes the project default too, while an explicit `false` never widens and a staged epic's explicit opt-out survives a default resubmission.

Every resolution and abstention is recorded for review in **Auto-resolutions** (nav badge =
pending count). Read with `listAutoResolutions` (`GET __BASE__/auto-resolutions`), review with
`reviewAutoResolution` (`{ id, action: "dismiss" | "intervene", note? }`).

### Auto-accept residual review findings after N rounds (opt-in)

A convergence run often goes through several rounds of 🔵 "Needs a closer look" Copilot verdicts,
each parked on a human assessment. With `autoAcceptAfterRounds: N` on the convergence or feature
start door (`nwf start --autoAcceptAfterRounds=N`), or the repo default `"autoAcceptAfterRounds": N`
in the repo's `merge-protocol` descriptor (the per-run value wins; `0` turns it off for one run),
once the PR has had N rounds such a verdict no longer escalates. The converge-gate instead:

1. files a follow-up issue in the PR's repo quoting the residual findings verbatim and the head sha;
2. posts `nano-assessment: accept <sha7>` on the PR, linking the follow-up;
3. continues to merge (the merge stage honours the recorded acceptance for that head);
4. dispatches the follow-up as a feature run only **after** the PR has merged.

A classifier step still escalates (never auto-accepts) when the findings mention a **security**
concern (leak, credential, injection, auth bypass, …), a **replica-divergence or determinism** risk,
when the head has a **failing (or unreadable) required check**, or when the findings match a term
the run's issue explicitly scopes in with a line-start `nano-scope-in: <term>` (issue body or a
trusted comment). Every decision — accept or escalate, with its category and reason — is recorded
per PR head in `auto_accept_decisions`, and an escalation's question names the category. An
accept covers only the exact review it was decided on: a newer, different closer-look review on the
same head, or on a later merge-only head with the same diff, is not cleared by it, at the gate or at
merge, and the auto-accept is not repeated for that head. Off by default.

### The closer-look assessor (issue #1398)

Suppose a head-current 🔵 "Needs a closer look" verdict leaves no open review thread, and
auto-accept does not cover it. The converge-gate then hands the verdict to the
`senior:closer-look-assess` agent (prompt `resources/prompts/closer-look-assess.md`) before it asks
a human. The gate does this once per head. The agent reads the verdict, the head diff, the PR body
and the linked issue. It returns one of three decisions, which `pr.apply-closer-look-assessment`
applies:

- **send back**: a real defect (correctness, durability/replay, concurrency, a flaky or missing
  test, or an input-validation gap). The loop runs one more review round with only the agent's
  narrow instruction.
- **accept**: a trade-off, a pre-existing issue, a docs note or a test-coverage note. The app files
  a `deferred-from-review` follow-up issue. It then posts `nano-assessment: accept <sha7>` with
  the follow-up link, and the gate converges on that head.
- **escalate**: a security concern, or a concern only a human can decide. The usual one-per-head
  assessment escalation fires, and the agent's analysis is part of the question.

Security always escalates, whatever decision the agent returns. After 2 closer-look send-backs on a
PR, the next send-back escalates to a human. A re-reviewed head that was already assessed goes to a
human. An accept covers only the exact review it assessed: a newer, different closer-look review on the
same head is not cleared by it, and goes to a human. A different one on a later merge-only head is assessed afresh. Each decision is recorded per PR head in `closer_look_assessments`, with its reason and
follow-up URL. `nwf show <pr>` lists them as `closerLookAssessments`. The assessor is **on by
default**. To turn it off for a repo, set `"closerLookAssessor": false` in its `merge-protocol`
descriptor. Every such verdict then goes straight to a human again.

### Keep the PR a draft until review converges (opt-in)

By default the app marks an implement agent's first-push draft ready at the first review wait, so every
later review round pays for a full CI run. Set `"draftUntilConverged": true` in the repo's
`merge-protocol` descriptor to keep the draft until review converges:

- Review rounds run on the draft. Copilot reviews are requested on the draft as usual.
- When the review is current with no open finding and no thread is open, the app marks the PR ready once. A review-only run
  does this when it converges; otherwise the merge stage does it. A conflict, a red required check or an
  open thread is handled first, still as a draft. A draft a person converted is never marked ready.
- The PR merges only on checks that were triggered **after** it was last marked ready. A check that only
  ran, or was skipped, on the draft counts as not yet run, even if the descriptor accepts `skipped`.

The repo's CI must run on `ready_for_review` (a required check that runs only on `push` never counts), and its heavy jobs should skip drafts. You must list the checks that
have to run in `requiredChecks`. Without that list the app ignores the key, keeps the default behaviour and
shows a warning in `nwf status`. The app also needs the `gh` transport to read when a check was triggered; without
it `nwf status` shows a warning, and an opted-in PR waits and then escalates.

If CI does not start within 5 minutes of the PR being marked ready, the app starts it once, as `freshHeadRun` says.
A check triggered in the same second as the ready transition can't be ordered, so the app starts one more
run, even with `"freshHeadRun": "none"`. It starts at most one run per head; if that one can't be ordered
either, the PR waits and then escalates. With `reopen` or `ready-or-reopen` the extra run comes from a close
and reopen, which can't tie again, so CI should also run on `reopened`. The key is off by default, and repos without it behave as before.

### Limit the PRs in flight (opt-in)

Set `"prLimit": 3` in the repo's `merge-protocol` descriptor to hold **new** work while the repo has three
active PRs. This keeps a burst of PRs from filling the CI queue. To watch the CI queue as well, use
`"prLimit": { "inFlight": 3, "queuedCiRuns": 20 }`: new work is also held while 20 or more workflow runs are
queued. If the queue can't be read, only the PR limit applies.

- Feature runs, plan slices and graph steps that open a PR wait at the `pr-slot-gate` process, before they
  take the repo lock. Fixes, reviews and merges of open PRs never wait.
- A graph step opens a PR if its job is `…:feature`, or if it emits a `pr` fact or sets `converge`/`merge`.
  Except for `feature` jobs, a step that receives an agent's `pr` fact works on that PR and never waits.
  For a step on a PR that is already open, use a job such as `senior:pr-review` or `senior:fix-ci`, which
  never waits.
- Held items start in the order they asked, as PRs merge or close. A plan wave starts as many slices as fit
  and runs the rest of the wave later.
- `nwf status` lists held items under `heldStarts` with the reason, and the Overview page shows them.
- An operator starts one past the limit with **Start now** on that page or `nwf held start <repo> <runKey>`.

The key is off by default, and repos without it behave as before. A wrong value is ignored and
`nwf status` shows a warning.

### The friction sweep (opt-in)

The friction sweep reviews what agents did since the last sweep and files deduplicated,
evidence-backed findings as GitHub issues labelled `friction`. It is **off by default**.

- **Turn it on** by setting `NANO_FRICTION_REPO=<owner>/<repo>` in the app's environment
  (console project config) — a repo the deployment's GitHub identity can write to. Findings go
  there; each sweep also leaves a **Friction summary** task linking the issues it opened or updated.
- **Cadence:** `NANO_FRICTION_INTERVAL` (ISO-8601 duration, default `PT12H`). The poller starts at
  most one sweep instance per interval. It does not check for a still-running sweep: overlap is
  owned by the singleton `friction_sweep_lock` lease (`NANO_FRICTION_LEASE_MS`, default 6h), so an
  overlapping instance records itself as `skipped`, and an expired or orphaned lease is taken over.
- **Turn it off** by unsetting `NANO_FRICTION_REPO`; no new sweep starts.
- **Real signal times.** Each signal stores `occurred_at`: the transcript record's own time, the
  self-report's capture time (when the agent's result was recorded), a timed-out job's deadline, or
  the escalation's time. Incidents and failed jobs carry no time (null). Issue bodies and "Seen again"
  comments print the range of real times (`occurred 2026-12-17 03:42–03:48Z`); the sweep window is
  shown after it as secondary information.
- **Covered signals.** Every filed or commented issue records the signal fingerprints it covers
  (`friction_issue_signals`). A later finding whose slug differs but whose signals overlap lands on
  the same issue as a recurrence.
- **Outage windows.** When an outage (engine down, a bad deploy) produced a burst of timeouts,
  incidents or escalations, declare it:

  ```bash
  curl -s -X POST -H 'content-type: application/json' "$NWF/app/api/actions/friction/outage" \
    -d '{"start":"2026-12-17T03:02:00Z","end":"2026-12-17T04:22:00Z","reason":"engine outage"}'
  ```

  Signals whose `occurred_at` falls inside a window stay recorded, but they don't count toward the
  filing thresholds, recurrence comments, reopening or fix regressions. Signals with no known time
  are never excluded.
- **Checking a fix.** When a fix for a friction issue is deployed, record it:

  ```bash
  curl -s -X POST -H 'content-type: application/json' "$NWF/app/api/actions/friction/fixed" \
    -d '{"issue":53,"version":"v0.263.0","deployedAt":"2026-12-17T09:00:00Z"}'
  ```

  (`repo` defaults to `NANO_FRICTION_REPO`; re-marking resets the check.) On every sweep after that:
  - a covered signal with `occurred_at` after the deploy time, outside any outage window, is a
    regression: the issue gets a comment with those occurrences and is reopened;
  - otherwise, once `NANO_FRICTION_VERIFY_RUNS` (default 20) distinct agent runs that started after the deploy have been swept
    with zero hits, the issue gets a `verified: 0 occurrences across N runs since <version> deployed`
    comment and is closed as completed.

  Signals that occurred at or before the deploy time never comment on or reopen a fixed issue.

### Open intermittent-test issues (the hourly sweep)

The operator's hourly stalled-PR sweep should also list the open `intermittent-test` issues of every
watched repo (count per repo, each issue's age and link), so an intermittently failing test is never
forgotten (issue #1182, hub nanobpm/nano-bpm#2531).

- **Configure** `NANO_WORKFORCE_WATCHED_REPOS=<owner>/<name>,<owner>/<name>` (comma-separated; unset
  or empty = no repos). The poller refreshes each repo's open `intermittent-test` issues through the
  app's GitHub transport (`gh`, or `GITHUB_TOKEN`), all pages, into a 10-minute cache.
- **Read** it in the sweep:

  ```bash
  curl -s -H "x-hook-secret: $NANO_PR_WEBHOOK_SECRET" "$NWF/app/api/intermittent-tests" \
    | jq -r '.items[] | "\(.repo): \(.count // "LOOKUP FAILED")\(if .stale then " (STALE)" else "" end)\(if .error then " — refresh error: \(.error)" else "" end)",
                        (.issues[] | "  #\(.number) \(.ageDays)d \(.title) \(.url)")'
  ```

  (or `d8ctl nwf intermittent-tests`, once a release with this endpoint is deployed and d8ctl has
  refreshed its spec). Each item carries `repo`, `count`, `issues[]` (`number`,
  `title`, `url`, `labels`, `createdAt`, `ageDays`, `lastSeenRun` — the last Actions run link the
  watcher recorded in the issue, else null), `fetchedAt`, `stale` and `error`.
- **Failures are reported, never a silent zero.** A repo whose lookup failed with no earlier data
  has `count: null` and an `error`. When earlier data exists (e.g. a GitHub rate limit), the endpoint
  returns it with `stale: true` and the `error` — it never answers 500. Report both in the sweep.

### Issue labelling (opt-in daily labelling, issue #896)

When `NANO_ISSUE_LABELLING=on`, the `issue-labelling` process runs once a day for each repo in
`NANO_ISSUE_LABELLING_REPOS`. It takes up to `NANO_ISSUE_LABELLING_MAX_ISSUES` (default 20) open
issues with no labels, asks the `senior:issue-labelling` agent to propose labels, and applies
the confident proposals itself. The agent never writes to GitHub. The host only applies
labels the repo already has, never `queued`/`dequeued`, and at most 3 per issue.

Proposals below 0.7 confidence wait in the Tasks inbox as one **Issue label review** task
per day. Answer it with `decision: "apply"` (add the proposed labels) or `"skip"`
(leave those issues for manual triage; they are not proposed again), plus an optional
`note`. This task is human-only: the escalation steward never answers it.

---

## 4. The lifecycle & statuses (so you can reason about state)

```
 submit ──► convergence-loop
   round (senior:pr-review) ──► addressed ──► wait review-ready ─┐
                             ├─ converged  ──► finalize ──► merge-loop (when autoMerge and NANO_PR_AUTO_MERGE are enabled)
                             └─ needs_input/blocked ──► escalate ──► wait-answer userTask (task inbox)
 merge-loop: wait deps ─► arm merge ─► (queue-aware) merge / land
             blocked (CI red) ─► senior:fix-ci ─► retry     conflict ─► senior:rebase ─► retry
```

PR `status` values: `converging` (round live), `waiting_review`, `escalated`, `converged`,
`waiting_deps` / `waiting_merge` / `queued` / `merging`, `merged`, `abandoned`. An
**incident** (§5) can overlay any live status when the engine parks the token on a fault.

The merge-stage statuses only ever appear when the run's merge policy is effective — read the
`merge` block in `/status` (§0) to distinguish "merge requested but disabled by env"
(`blockedBy: "env"`) and "waiting for human approval" (`blockedBy: "human-approval"`) from
"converge-only" (`requested: false`).

### Conflict strategy: merge or rebase (per repo)

When a PR conflicts with or lags its base, the agent that updates the branch — the merge loop's
`senior:rebase`, and `senior:fix-ci` / the review round when they bring the branch up to date —
follows ONE per-repo **conflict strategy** (`app/conflictStrategy.ts`). The app resolves it when
the convergence / merge loop starts, seeds it as `conflictStrategy`, and appends a
"Conflict strategy (authoritative)" section to the agent's prompt; the agent never chooses it.

- **`merge`** (default): with no conflict, GitHub's update-branch (`PUT /pulls/{n}/update-branch`,
  pinned to `expected_head_sha`); with a conflict, `git merge origin/<base>` on the work branch,
  resolve once, run the affected tests, push normally. **Never force-pushes**, so review threads and
  head-bound markers on earlier commits stay valid.
- **`rebase`**: rebase in place on the work branch (never a scratch branch or detached HEAD) and
  push with `--force-with-lease` — for repos that forbid merge commits in PR history.

Resolution order: the operator setting `NANO_CONFLICT_STRATEGY` (`owner/repo=merge;owner/other=rebase`)
→ the built-in seed (`camunda/camunda` = `rebase`: it forbids merge commits but has no detectable
rule) → **detection**: `rebase` when the base branch's rules (rulesets) or classic protection include
`required_linear_history` → otherwise `merge`. A failed detection read falls back to `merge`.

### Overlap units: areas and edit-anywhere files

In-flight PRs of one repo that change the same thing are serialised (`waiting_deps`, the
`overlaps` list in `/status`). By default "the same thing" is a changed **file**. A repo can
coarsen or relax that in its `merge-protocol` descriptor (`AGENTS.md` block or
`.github/merge-protocol.json`) with two top-level keys:

```json
"areas": {
  "commands/plugins": ["src/commands/plugins/**", "src/commands/helpers/plugin-*.ts"],
  "framework/registry": ["src/framework/command-registry.ts", "src/framework/registry/**"]
},
"editAnywhere": ["tests/scenarios/**/*.md", "docs/generated/**", "tests/scenarios/coverage-allowlist*.json"]
```

- A changed file maps to the **first area** whose globs match it, and overlaps as that area
  (`area:<name>` in the overlap's file list): two PRs touching different files of one area
  serialise. A file in no area overlaps as itself.
- A file matching `editAnywhere` never creates an overlap edge. If a rebase conflicts on one, the
  rebase agent keeps both sides (append-style file).
- Globs support `*`, `**` and `?`. An invalid glob (empty, absolute, `..`, `[]`/`{}`/`\`) is ignored,
  and the warning shows in `/status` as `overlapPolicyWarnings` on the repo's PRs.
- Without the keys, behaviour is unchanged (files). `overlap.ignore` globs are applied first.

---

## 5. Debug: find engine instances and relate them to PRs

`processInstanceKey` (DB column `process_key`) joins the app's record to the engine instance. Take it
from `/status`, then query the engine. Over MCP, the framework `urban_debug_*` tools front
these same searches (§10).

```bash
PK=<processInstanceKey>
H='content-type: application/json'
# State, BPMN process, start time:
curl -sS -X POST __ENGINE__/process-instances/search -H "$H" -d "{\"filter\":{\"processInstanceKey\":\"$PK\"}}" | jq
# Where it is parked (a job with a `worker` set is leased by an agent; none = queued):
curl -sS -X POST __ENGINE__/jobs/search -H "$H" -d "{\"filter\":{\"processInstanceKey\":\"$PK\",\"state\":\"CREATED\"}}" | jq
# Technical fault?
curl -sS -X POST __ENGINE__/incidents/search -H "$H" -d "{\"filter\":{\"processInstanceKey\":\"$PK\",\"state\":\"ACTIVE\"}}" | jq
# Which BPMN element it sits on:
curl -sS -X POST __ENGINE__/element-instances/search -H "$H" -d "{\"filter\":{\"processInstanceKey\":\"$PK\"}}" | jq
# The variables the engine holds:
curl -sS -X POST __ENGINE__/variables/search -H "$H" -d "{\"filter\":{\"processInstanceKey\":\"$PK\"}}" | jq
```

An active incident is mirrored onto the PR row, so a PR showing an incident in the UI is
parked on an engine fault. A feature or epic run's incident is mirrored too, including one on a
process it called (`pr-slot-gate`, `implement-cell`, …), where the incident's own
`processInstanceKey` is the child's. `/incidents`, `/status` and `/run?key=` show it under the run,
and `retryIncident` takes the run's key or the child's. The engine base comes from `NANOBPMN_BASE_URL` or
`CAMUNDA_REST_ADDRESS`.

Have a `processInstanceKey` but not the PR? Use `/status | jq '.items[] | select(.processInstanceKey == "<PK>")'`.
A terminal PR has left `/status`.

---

### Look up ONE run by key — `GET /run?key=<key>` (`d8ctl nwf show <key>`)

```bash
curl -sS "__BASE__/run?key=$(jq -rn --arg k 'owner/repo#123' '$k|@uri')" | jq   # tool: getRun
```

`/status` only lists in-flight rows; to check a single run — at **any** stage — look it up by
key instead of filtering the whole list. The key is `owner/repo#N` (a feature run, an epic, or a
PR; URL-encode the `/` and `#`) or a delivery-graph `runKey`. It answers for a feature **before
its PR opens** (right after `start feature …`), while it converges/merges, and after it went
terminal. The body carries `kind` (`feature`/`epic`/`pr`/`delivery`), `status` (terminal-folded,
with the same `incident`/`orphaned` overlays as `/status`), `stage` (feature pipeline stage, epic
phase, PR status, delivery phase), effective `settings` (`converge`, `autoMerge`,
`humanApproval`, `blockedOn`, `readinessTimeout`, `maxRounds`, `autoResolveEscalations`,
`hasCustomInstructions`; null where the kind doesn't carry it), `waitingOn` plus a one-line
`waitLabel` (e.g. `waiting on owner/repo#40 · times out in 2d 23h` — the time left; it restarts on an acknowledge re-park) while a feature is parked on
its readiness gate, `processInstanceKey` plus
`processInstanceKeys` (own + children), `activeWorker`/`leaseUntil`, `prUrl`, `openEscalation`,
`incident`, `acknowledgedAt`, `updatedAt`, and `children` (feature → its convergence-loop PR;
epic → its slice PRs). A `404` means nwf has never tracked the key.

**Wait on `terminal`, not on `status`/`stage` order.** Each view carries a boolean `terminal`
(the kind's own terminal set; a mid-handoff feature `opened` is NOT terminal). A PR stage can
legitimately move **backwards** — `waiting_merge` → `waiting_review`/`converging` — during a
merge-to-convergence handoff, so a poller that treats stage order as progress (or a status
string as "done") stops early. A feature delegating to its PR reports the PR's rolled-up status
(e.g. `merged` as soon as the PR merges, even before the poller syncs the feature row).

### Wait for a run to reach a state — `GET /run/wait?key=<key>&until=<cond>` (`d8ctl nwf wait <key> --until=…`)

```bash
curl -sS "__BASE__/run/wait?key=$(jq -rn --arg k 'owner/repo#123' '$k|@uri')&until=merged&timeout=PT25M" | jq   # HTTP/CLI-only — not an MCP tool (x-mcp.exclude)
```

Don't poll `/status` or guess a timer: this long-poll holds the request and returns
`{ timedOut, reason, until, view }` (`view` is the `GET /run` body) as soon as `until` holds —
`pr-opened`, `converged`, `merged`, `escalated`, `terminal`, or `any-change` (default; any field of
the view changed since the request began). Each request is bounded server-side to **≤ 25 min**
(`timeout` is clamped); on expiry it returns `timedOut: true` with the current view — re-issue it
(d8ctl loops for you up to its own deadline). **An open escalation always ends the wait**
(`reason: "escalated"`) whatever you waited for, so you cannot miss one; a **terminal** run also always
ends it (`reason: "terminal"`), so e.g. `until=merged` on a PR closed unmerged returns at once. Precedence is
`escalated` → `merged`/`converged` → `terminal` → `pr-opened`/`any-change`: a run that turns terminal
reports `terminal` (never `any-change`) unless it ended merged/converged. Check `reason`, not just `timedOut`.

## 6. Debug the models and the prompts

- **Processes.** Engine truth is the deployed XML (`urban_debug_get_process_definition_xml`).
  The source in git is `resources/processes/*.bpmn`: `convergence-loop.bpmn` (review),
  `merge-loop.bpmn` (merge/CI-fix/rebase), `plan-fanout.bpmn`, `retro.bpmn`. The repo copy can
  lag a running deployment. To see *why* an instance routed somewhere, read the FEEL
  conditions on the outgoing sequence flows of the element it is parked on (§5).
- **Prompts.** `resources/prompts/*.md` (`review-round.md`, `plan.md`, `feature.md`,
  `fix-ci.md`, `rebase.md`, `trial-merge.md`, …) deploy by convention. Each agent task links its
  base prompt as a linked resource that the engine resolves at job activation:

  ```xml
  <zeebe:linkedResource resourceId="prompts/review-round.md" bindingType="latest" resourceType="GenericScript" linkName="prompt"/>
  ```

  It is combined with the task's runtime `appendPrompt` FEEL. Because of `latest`, redeploying a
  prompt changes it mid-epic with no process redeploy. A systematically misbehaving agent
  usually means a prompt problem. There is no deploy-time `{{token}}` templating: pass per-run
  values as job variables / `appendPrompt`.
- **Job contract.** `senior:pr-review` receives `{ prUrl, repo, prNumber, round, answer? }` and
  returns `{ status, summary, question? }`, with `status ∈ { converged, addressed, waiting,
  needs_input, blocked }`. Any push (including a rebase) is `addressed`. An empty or unknown
  result is treated as `addressed` and re-enters the review wait.
- **Issue reads in prompts.** Tell an agent to read an issue with
  `gh issue view <n> -R <repo> --json title,body,state,labels,comments` (the canonical form is
  `issueReadCommand` in `app/operatorFeedback.ts`). Agent jobs have no TTY, and without one
  `gh issue view --comments` prints only the comments, not the title or body. Plain
  `gh issue view` prints the body but only a comment count.

Validate a model or prompt change with `npm run layout:check`, `check:prompts`, `check`,
`typecheck`, `lint` and `test`.

---

## 7. Unstick a stuck process

1. **Is it actually stuck?** `converging` with an `activeWorker` means an agent is working.
   No worker for a long time means the job is queued: check that a fleet `c8ctl nano work`
   daemon is running and subscribed to the `senior:*` types.
2. **Incident?** (§5) It parks the token until the fault is resolved, or until you cancel and
   resubmit.
3. **Open escalation?** (§3) Answer it.
4. **Review never arrives?** It escalates after `NANO_PR_REVIEW_WAIT_TIMEOUT` (default `PT30M`),
   and the poller re-nudges the reviewer. If no reviewer bot is provisioned on the repo, that
   is a repo-config problem.
5. **Last resort: cancel and resubmit** through the app-owned door, `cancelInstance`. It cancels
   the engine instance **and** marks the record `abandoned`. Then resubmit (§1). Never use the
   engine-level `urban_debug_cancel_instance` or a raw engine cancel: it leaves the PR row
   inconsistent.

   ```bash
   curl -sS -X POST __BASE__/actions/cancel -H 'content-type: application/json' \
     -d '{ "processInstanceKey": "<PK>" }'
   ```

---

## 8. Raise an issue or a PR against nano-workforce

For a genuine orchestration bug or gap (not a transient repo/agent problem), file it against
`nanobpm/nano-workforce`. Include the evidence: `prKey`, `processInstanceKey`, the parked element or
incident message (§5), and the BPMN or prompt file you suspect (§6).

If you change code: open or claim an issue first, work in a worktree off `origin/main`, and
sign off every commit (`git commit -s`, DCO). Never hand-edit `bpmndi` (run
`npm run layout <file.bpmn>`). Run the CI gates locally (§6 list). Drive the PR to convergence
against Copilot review. Read `AGENTS.md` and `SPEC.md` before changing a process.

---

## 9. Author and run a delivery graph (ADR 0005)

A delivery graph composes heterogeneous, cross-repo, partly-human work as **data**, for example:
*merge PR #101 → un-draft and merge PR #202 → a human does a manual OTP publish → PR #303
consumes that version.* You author **JSON only, never BPMN or code**.

Your surface is **propose → compile → stage**. **Dispatch is an operator action** in the
cockpit. There is no agent start door, so nothing an agent can call or replay launches a run.

> **The structured vocabulary is authoritative:** `getDeliveryGraphVocabulary`
> (`GET __BASE__/delivery-graph/vocabulary`) returns the node kinds and fields, every `wait`
> probe kind and what it observes, connector targets, `onTimeout` options, poll defaults and
> fact-threading rules. It is derived from the code, so read it before authoring. This section
> covers the workflow and the traps.

### 9.1 The `DeliveryGraph` shape

`{ name?, nodes[], edges[] }`, a DAG. Each node has a unique `id`, a `kind`, that kind's
config, and optional `emits[]` (typed facts `{ name, type, description? }`, with
`type ∈ string|number|boolean|artifact|version|url|pr`). For edges, each edge is `{ from, to }`:
`to` proceeds once `from` is observable. `from` is a bare `<nodeId>` (completion) or a
qualified `<nodeId>.<fact>` naming one of that node's `emits`.

| kind | config | does |
|---|---|---|
| `agent` | `agent: { jobType, repository?, baseBranch?, prompt?, converge?, merge?, land?, timeout? }` | runs an agent job in a fresh checkout of `repository`. Side-effecting. A completion policy is **required** (see below): `converge`/`merge` (merge requires converge) declare land intent, `land: "none"` opts out; a raw `senior:converge`/`senior:merge` job is rejected. `timeout` is an ISO-8601 per-node SLA overriding the run's `nodeTimeout` (default `PT1H`). |
| `wait` | `wait: <ReadinessProbe>` | a durable, bounded, read-only readiness probe `{ kind, target, match?, poll?, onTimeout? }`. Kinds: `http`, `command`, `npm`, `github-check`, `capability`, `pr`, `epic`, `issue`. |
| `human` | `human?: { formKey?, prompt? }` | a user task on the Tasks inbox (§3), answerable by a human or an agent. |
| `connector` | `connector: { target, dedupeKey?, payload?, timeout? }` | an at-least-once, deduped outbound action. Real targets: `converge`, `converge-merge`, `merge-main` (§9.4). |

> **Provision every `agent` node with a repository — compile will NOT catch it.** Each agent
> clones its node's `repository` (`owner/repo`) at `baseBranch` (node value, else the run-level
> dispatch base, else the repo default) and cuts `feat/<node.id>`. A node with no `repository`
> compiles cleanly, then Dispatch fails with `N agent node(s) resolve to no repository (…)`
> unless the operator supplies a run-level fallback. So set `repository` on **every** agent node.
> If you leave one unset, tell the operator. `repoless` is a run-wide mode for graphs where
> **no** node needs a checkout.

> **Every `agent` node needs an explicit completion policy — compile/stage/preview reject it
> otherwise (issue #553).** Each agent node opens a PR, so say what happens to it: `"converge":
> true, "merge": true` (converge, then merge), `"converge": true` (review only, stop at green), or
> `"land": "none"` (the PR is intentionally left for a human; mutually exclusive with
> `converge`/`merge`). A downstream `connector` with a converge target (`converge`,
> `converge-merge`, `merge-main`) fed by the node's `pr` also counts. A node with none of these
> fails with `agent node `<id>` opens a PR but declares no completion policy: …`. Graphs staged
> before this rule keep dispatching and running unchanged.

> **Feature readiness gates wait days by default (issue #1375).** `start feature` with
> `blockedOn` (or `readiness`) parks the run until every upstream lands. Defaults: **`P3D`** for a
> probe that waits on an issue/PR landing (every `blockedOn` handle, and the `issue`/`pr`/`epic`/
> `capability` kinds); the short readiness default (`NANO_READINESS_POLL_TIMEOUT`, else **`PT30M`**)
> for `http`/`command`/`npm`/`github-check` probes. Override it for every probe with
> `probeTimeout` (ISO-8601, e.g. `"P2D"`; CLI `--probeTimeout=P2D`) — the same meaning as on
> delivery-graph dispatch; a probe's own `poll.timeoutMs` wins over it. An invalid duration is a
> `400` naming the field. The effective bound is echoed as `effective.readiness`
> `{timeout, pollEvery}` and shown by `nwf show` (`settings.readinessTimeout`, `waitLabel`).

> **Set `poll.timeoutMs` on every merge or epic gate.** If `poll` is omitted, a `wait` inherits
> **30 minutes** (re-probing every 15 s). That suits "is the package published?", but a
> `wait[pr, merged]` or `wait[epic]` then escalates mid-review. Use e.g.
> `"poll": { "everyMs": 300000, "timeoutMs": 259200000 }` (5 min / 3 days).

**Guarded routing.** An edge may carry `when: "<nodeId>.<fact>"` + `equals: <scalar>`, or be the
split's single `default: true` branch. Exactly one branch fires. For an `agent` node, the fact
is read from a same-named top-level field in the agent's result JSON. The system adds that
instruction to the agent's prompt automatically when the node declares `emits`. If the agent
omits the fact, the `default` branch is taken.

**Conditional sub-flows can have their own structure.** An arm of a split may fan out in
parallel and AND-join again, and may contain nested splits. Every node is reached under a
*branch context* (the stack of split arms above it). A fan-in whose producers all share one
context is a parallel AND-join; a fan-in whose producers are the distinct arms of ONE split is an
exclusive merge, and the merge node stays under any OUTER branch (a nested merge is still
conditional on the outer arm). The process End applies the same rule to the leaves. Still
rejected: AND-joining a conditional arm with an always-firing node, merging arms of two
different splits, feeding one arm into an exclusive merge twice, and mixed leaves.

**Result statuses are added automatically. Don't write them into your prompt.** Every agent
node's prompt gets the allowed terminal statuses (`done` / `opened` / `skipped`, plus the
unambiguous affirmative-completion aliases `completed` / `succeeded` / `success` — issue #932:
a fully-delivered node reporting one of those is a terminal success, never a contract
violation). A completion
moves on only with one of those statuses and every required emit present. Anything else parks
the run on a human `__contract` escalation — **except** an absent/null `status`, which a legacy
worker that populates its required emits may still advance with (the status contract binds only
when a status is actually reported).

### 9.2 The agent loop: draft → compile → stage → ask an operator to dispatch

```bash
# tool: compileDeliveryGraph: validate + preview + STAGE (never deploys or runs)
curl -sS -X POST __BASE__/actions/compile-delivery-graph \
  -H 'content-type: application/json' -d @graph.json | jq
```

- **`200 { status:"ready", message, digest, preview, reviewUrl }`**: staged.
  `preview` is `{ diagram (mermaid), sideEffects[], humanNodes[] }`. `digest` names the proposal,
  and `reviewUrl` is a cockpit link (navigation only, not a dispatch handle). Give the operator
  the `digest`/`reviewUrl` and ask them to dispatch.
- **`400 { ok:false, errors:[{ path, message }] }`**: path-qualified errors (unknown kind,
  dangling edge, cycle, unbound fact). Fix and recompile; nothing is staged.

Recompiling is safe: the same graph is idempotent, and a changed graph with the same `name`
replaces the staged proposal. The operator previews it on the **Delivery Graphs** page and
clicks **Dispatch**. That click is the approval, bound to the previewed digest. Dispatch also
accepts `autoResolveEscalations` (§3). The running graph shows in **Active Delivery Graphs**,
and `human` nodes are answered like escalations (§3), emitting their declared facts.

**Operator one-call path (issue #1061).** An operator who has already approved a graph can skip
the digest copy: `compileAndDispatchDeliveryGraph` (`POST /actions/delivery-graph/compile-and-dispatch`,
`d8ctl nwf graph compile-and-dispatch`) takes `{ graph, dispatch? }` — `dispatch` carries the same
fields as Dispatch minus `digest` (`repository` + `baseBranch`, or `repoless: true`, timeouts,
`idempotencyKey`, `autoResolveEscalations`). It compiles and stages exactly like `compileDeliveryGraph`,
then dispatches the staged digest exactly like Dispatch, returning
`{ dispatched, compile (preview incl. sideEffects/humanNodes), dispatch }`. If the compile is not
`ready` (`400`), nothing is staged or dispatched. It is **operator-only**, like Dispatch: not an MCP
tool and an operator-audience CLI command — agents still stop at stage.

**Re-dispatching a finished graph (issue #1111).** Dispatch never trusts a `running` run record:
before it short-circuits a re-dispatch as `alreadyRunning`, it reads the record's engine instance. If
that instance has already COMPLETED (or was TERMINATED), dispatch closes the record the same way the
poller would (`done` / `abandoned`, process instance key kept) and starts a new instance
(`alreadyRunning: false`). So a record left `running` after its instance ended needs no operator
action and is **not** cancelled: dispatch it again. A successful dispatch consumes its staged proposal
(dispatching a consumed digest is rejected with `400`), so first **recompile the same graph** to
re-stage it, then dispatch the returned digest. If the engine does not report the
instance, dispatch keeps the safe `alreadyRunning` answer. A record with no instance key is a launch
claim. After 15 minutes it is reclaimable by the next dispatch, which first cancels any still-live
original of the run, or the poller retires it to `failed`.

**Watch a running graph node by node** (tool `getDeliveryGraphRun`, `d8ctl nwf graph progress <runKey>`):

```bash
curl -sS __BASE__/delivery-graph/runs/<runKey> | jq '.nodes[] | {id, state, boundFacts, lastProbe, escalation}'
```

Each node reports its `state` — `pending` (not reached), `active` (holds a token), `satisfied`
(completed), `escalated` (parked on a timeout/contract escalation, see `escalation.userTaskKey`),
`skipped` (withdrawn, or never reached by an ended run), `failed` (an active incident). Waits also
carry `lastProbe` (`ready`/`detail`/`observed`) and `pollEvery`. `boundFacts` holds the facts a node
bound (an agent's `pr`, a wait's `mergedSha`); `childRunKeys` lists the PR runs an agent/connector
node bound. `mermaid` renders the graph with one state class per node. Everything is read live from
the engine. `startedAt` / `finishedAt` are the node's start and end times. A parked wait's `nextPollAt`
is its last probe time plus the current cadence, which backs off from the configured `pollEvery`; a
merge the app observes can wake the wait earlier. Each is `null` when it doesn't apply or the engine
doesn't report it.

> **Completing a `wait` escalation proceeds *as not-ready*. It does NOT re-arm the gate.** With
> `onTimeout: "escalate"` (default), an elapsed bound parks a task. Completing it releases the
> token past the gate, so the downstream side-effecting node runs against the unmet dependency.
> If the dependency isn't ready, don't complete it: raise `poll.timeoutMs` and re-dispatch, or
> abandon. (`onTimeout: "continue"` proceeds the same way with no human stop.) **Exception:** a
> `wait` that declares **one** emit validates the resume value and re-parks on a missing or invalid
> one; a `wait` declaring **two or more** emits never proceeds on Continue — Continue re-arms the
> gate (re-probes under a fresh timeout) until a ready probe binds every fact (issue #878).

### 9.3 Worked example — the cross-repo human-in-the-loop release

The `human` node emits a `version` fact that the edge `manual-publish.publishedVersion` binds
into the next agent:

```json
{
  "name": "cross-repo release: merge #101 → un-draft+merge #202 → manual OTP publish → consume in repo-3",
  "nodes": [
    { "id": "merge-a", "kind": "wait",
      "wait": { "kind": "pr", "target": "acme/repo-1#101", "match": { "prState": "merged" },
                "poll": { "everyMs": 300000, "timeoutMs": 259200000 }, "onTimeout": "escalate" } },
    { "id": "undraft-merge-b", "kind": "agent",
      "agent": { "jobType": "senior:pr-review", "repository": "acme/repo-2", "converge": true, "merge": true, "prompt": "Take draft PR acme/repo-2#202 out of draft; converge it to green and land it." } },
    { "id": "manual-publish", "kind": "human",
      "human": { "prompt": "Run the manual OTP-authenticated `npm publish` for @acme/widget. Record the exact published version." },
      "emits": [ { "name": "publishedVersion", "type": "version" } ] },
    { "id": "open-pr-c", "kind": "agent",
      "agent": { "jobType": "senior:feature", "repository": "acme/repo-3", "converge": true, "merge": true, "prompt": "Bump @acme/widget to the published version in acme/repo-3 and open a PR." },
      "emits": [ { "name": "pr", "type": "pr" } ] },
    { "id": "merge-c", "kind": "wait",
      "wait": { "kind": "pr", "target": "open-pr-c.pr", "match": { "prState": "merged" },
                "poll": { "everyMs": 300000, "timeoutMs": 259200000 }, "onTimeout": "escalate" } }
  ],
  "edges": [
    { "from": "merge-a", "to": "undraft-merge-b" },
    { "from": "undraft-merge-b", "to": "manual-publish" },
    { "from": "manual-publish.publishedVersion", "to": "open-pr-c" },
    { "from": "open-pr-c.pr", "to": "merge-c" }
  ]
}
```

### 9.4 Connector targets — drive a PR to convergence + merge (`converge` / `converge-merge` / `merge-main`)

A connector with one of these targets enrolls a PR in the same convergence loop as §1
(idempotent; never double-enrolls). Payload: `{ pr, autoMerge?, dependsOn? }`.

- **`converge`**: review only, stop at `converged`.
- **`converge-merge`**: converge, then merge onto the PR's own base (inside an epic, that is the
  integration branch).
- **`merge-main`**: same mechanics, for landing the graph's integration PR on `main`.

The PR number is unknown when you write the graph, so have the agent **emit a `pr` fact** and
reference it as `"<node>.pr"`. The reference needs a threading edge from that fact, otherwise
compile rejects it (`unbound-pr`). A connector with no `payload.pr` binds the single incoming
`pr` fact, and a literal `owner/repo#N` also works.

```json
{
  "name": "open → converge+merge → wait merged",
  "nodes": [
    { "id": "open", "kind": "agent",
      "agent": { "jobType": "senior:feature", "repository": "acme/repo", "prompt": "Implement the change and open a PR." },
      "emits": [ { "name": "pr", "type": "pr" } ] },
    { "id": "land", "kind": "connector", "connector": { "target": "converge-merge", "payload": { "pr": "open.pr" } } },
    { "id": "merged", "kind": "wait",
      "wait": { "kind": "pr", "target": "open.pr", "match": { "prState": "merged" },
                "poll": { "everyMs": 300000, "timeoutMs": 259200000 }, "onTimeout": "escalate" } }
  ],
  "edges": [ { "from": "open.pr", "to": "land" }, { "from": "open.pr", "to": "merged" } ]
}
```

> **Don't hand-write that chain. Generate it.** To run issues one after another (each
> implemented, converged, then merged), call **`sequenceIssues`**
> (`POST __BASE__/actions/start/sequence-issues`, body
> `{ "issues": ["owner/repo#A", "owner/repo#B"], "behind"?: "owner/repo#NN" }`). It builds the
> chain above for each issue, with an optional leading `wait[epic]` gate, and stages it through
> compile (it never dispatches).
>
> **Gate on several PRs / issues — `after`.** Add `"after": ["o/r#317", "o/r#318"]` to start the
> first issue only once **all** of them have landed (a parallel AND gate). A bare `owner/repo#N` (or
> a `/pull/N` URL) is a PR → `wait[pr, merged]`; `issue:owner/repo#N` (or an `/issues/N` URL) →
> `wait[issue, completed]`; `epic:owner/repo#N` → `wait[epic]`; or pass `{ "kind", "ref" }`. Each
> gate gets a 7-day poll budget (not the 30-minute default). Add `"parallel": true` to fan every
> issue out after the gates instead of chaining them. The generated agent prompts already carry the
> full-scope acknowledgement for the issue they close, so the graph passes the partial-scope-close
> compile rule as-is. CLI: `sequence o/r#312 o/r#313 --after='["o/r#317","o/r#318"]'` (an
> issue with a `gate` needs the JSON form, `--issues='[…]'`).

### 9.5 Gate a graph on an epic reaching "fully merged" (`wait[epic]`)

`kind: "epic"` waits until every slice PR of an epic (or the PR of a feature run) has landed.
`target` is the **`planKey`** (`owner/repo#NN`, the root issue), not an engine key, so it
survives a resubmit. `match.epicState` is `merged` (default) or `done`. A failed or abandoned
epic never reports merged, so the bounded wait routes via `onTimeout`. On a match it binds
`prCount`.

```json
{ "id": "gate-epic", "kind": "wait",
  "wait": { "kind": "epic", "target": "nanobpm/nano-ide#488", "match": { "epicState": "merged" },
            "poll": { "everyMs": 300000, "timeoutMs": 259200000 }, "onTimeout": "escalate" },
  "emits": [ { "name": "prCount", "type": "number" } ] }
```

### 9.6 Gate a graph on a GitHub issue landing (`wait[issue]`)

`kind: "issue"` waits on a GitHub **issue** — GitHub truth only, never nwf lineage, so the gate
opens however the issue landed (nwf, Mergify, a human). `target` is the issue key
`owner/repo#N` (or a `<node>.fact` late-binding reference). `match.issueState` (default
`completed`) is a closed vocabulary:

- `closed` — CLOSED for any reason.
- `completed` — CLOSED with `stateReason: COMPLETED` (a NOT_PLANNED close does not count).
- `closed-by-pr-merged` — CLOSED as completed AND at least one PR in
  `closedByPullRequestsReferences` is MERGED. On a match it **binds the closing PR as a `pr`
  fact** — declare `emits: [{ "name": "pr", "type": "pr" }]` and thread it to a downstream
  `wait[pr]`/agent, exactly like an agent's emitted PR. A `pr`-typed emit on any other wait
  (another kind, or another `issueState`) is rejected at compile — nothing would bind it.

This is how a graph says "join on issues A, B and C landing" — one `wait[issue]` per issue as
branches of a parallel AND-join — without a raw `command` probe running `gh issue view`. A
failed/garbled `gh` read is "not ready" (the bounded wait routes via `onTimeout`), never a throw.

```json
{
  "name": "join on issues A+B landing, then integrate",
  "nodes": [
    { "id": "wait-a", "kind": "wait",
      "wait": { "kind": "issue", "target": "acme/repo#101", "match": { "issueState": "closed-by-pr-merged" },
                "poll": { "everyMs": 300000, "timeoutMs": 259200000 }, "onTimeout": "escalate" },
      "emits": [ { "name": "pr", "type": "pr" } ] },
    { "id": "wait-b", "kind": "wait",
      "wait": { "kind": "issue", "target": "acme/repo#102",
                "poll": { "everyMs": 300000, "timeoutMs": 259200000 } } },
    { "id": "integrate", "kind": "agent",
      "agent": { "jobType": "senior:feature", "repository": "acme/repo", "converge": true, "merge": true,
                 "prompt": "Integrate the landed work from wait-a.pr." } }
  ],
  "edges": [
    { "from": "wait-a.pr", "to": "integrate" },
    { "from": "wait-b", "to": "integrate" }
  ]
}
```

### 9.7 Plan and stage an issue DAG (`graph plan` → `graph stage-intent`)

Pick the door from the shape of the request. Don't mix them, and never replace a requested graph
with individual runs:

| The request | Door | CLI |
|---|---|---|
| One issue → one PR | `startFeature` | `c8ctl nwf start feature` |
| Issues one after another, or all in parallel, optionally behind PR/issue/epic gates | `sequenceIssues` (`parallel`, `after`, `behind`) | `c8ctl nwf sequence` |
| A set of independent issues in ONE repository: run in parallel what does not touch the same files | `startBatch` (§9.8) | `c8ctl nwf start batch` |
| Issues in ONE repository with explicit "X needs Y" dependencies (fan-out, fan-in, diamonds, several roots) | `planDeliveryIntent` then `stageDeliveryIntent` | `c8ctl nwf graph plan`, then `c8ctl nwf graph stage-intent` |
| Anything else: humans, probes, connectors, several repositories | a raw `DeliveryGraph` (§9.1–9.2) | `c8ctl nwf graph compile` |

The intent is `{ name, repository, baseBranch, issues[] }`. Each entry is a bare issue number (an
independent root) or `{ issue, id?, after? }`. `after` lists issue numbers or `id` aliases; the
issue starts only once **all** of their implementation PRs have merged. Array order means nothing,
and nwf never infers a dependency you did not write. The tested example is
`docs/examples/compute-usage-dag.intent.json` (12 issues, 3 roots).

1. **Check for existing work first.** Read `c8ctl nwf status` and `c8ctl nwf graph staged` (and
   `c8ctl nwf show <key>` for any issue you suspect is running). Nothing adopts in-flight work yet:
   a staged graph starts every issue from scratch. If an issue is already running or merged, leave
   it out or ask the operator. If a same-name proposal with the same plan is already staged, hand
   that digest over instead of staging again.
2. **Preview.** `c8ctl nwf graph plan --body @intent.json` is pure: nothing is stored. Check the
   `roots`, `leaves`, per-issue `after`, `depthGroups` and `longestChain` against the request, and
   show the operator `sideEffects` (one `senior:feature` agent run and one `converge-merge` per
   issue). For the example it returns digest `12f2c07db2aa`, depth groups
   `[1552,1553,1554] [1555,1556] [1557,1558] [1559,1560,1561] [1562] [1563]` and longest chain
   `1552 → 1555 → 1557 → 1561 → 1562 → 1563`.
3. **Correct.** An invalid intent is a `400` whose `errors.items[]` carry a stable `code`, the input
   `path` (`issues[12].after[0]`), the `issue` and a `hint`. Fix that path and plan again; never
   stage an intent that did not plan cleanly. Codes include `unknown_field`, `invalid_issue_number`,
   `invalid_alias`, `duplicate_issue`, `duplicate_alias`, `duplicate_predecessor`, `unknown_ref`,
   `ambiguous_ref`, `self_dependency`, `cycle`, `too_many_issues` and `too_many_predecessors`.
4. **Stage.** `c8ctl nwf graph stage-intent --body @intent.json` runs the same validation and
   compiler, stores a `staged` proposal and returns `digest`, `reviewUrl` and the `plan`. Staging
   the same intent again returns the same digest.
5. **Hand off.** Give the operator the `digest` and the `reviewUrl` (or `c8ctl nwf graph show
   <digest>`). Stop there: dispatch is the operator's action in the cockpit.

The offline eval in `evals/graph-authoring/` (see `docs/graph-authoring-eval.md`) scores an agent
transcript against these rules.

### 9.8 Batch dispatch: plan a set of issues into waves (`start batch`)

Use `startBatch` when the operator hands you a set of issues and the only question is which can run at
the same time. An agent predicts the files each issue will touch; nwf then builds the waves.

```sh
d8ctl nwf start batch owner/repo#101 owner/repo#102 owner/repo#107
d8ctl nwf start batch --repo=owner/repo --label=ready --maxParallel=4
d8ctl nwf start batch --repo=owner/repo --milestone="v2" --planOnly=true
d8ctl nwf batch status <runId>
```

- **Give each issue as its own argument.** In the API body, `issues` is an array of references. This
  needs d8ctl 0.20.0 or c8ctl 4.8.0-alpha.162, or later: an older CLI rejects the whole nwf spec on
  `extension add` / `extension update`, so upgrade the CLI first.
- **`--planOnly=true` shows the waves without staging.** The CLI's own `--dry-run` is different: it
  prints the HTTP request and sends nothing, so no plan is made.
- `label` and `milestone` select open issues; given together, both must match. Issues you name are added
  to the selection. A batch covers one repository.
- Planning is asynchronous. Poll `batch status <runId>` until `status` leaves `planning`. It is then
  `staged` (with `digest` and `reviewUrl`), `planned` (plan only), `failed` (see `error`) or `abandoned`.
- `waves` lists the issues per wave, and every entry of `edges` has a `why`.

**Which issues wait.** Two issues conflict when their predicted footprints share a file or a declared
area. It is the footprint model of the overlap detection, so the repository's `overlap.ignore`,
`overlap.areas` and `overlap.editAnywhere` apply: edit-anywhere files never serialise. An issue without a
usable prediction is assumed to conflict with all others. Conflicting issues run in this order: priority
label (`priority:high`, `P1`), size label (`size:small` first), fewer predicted files, then the older
issue. `maxParallel` (default 10) caps the issues in flight for this batch; it does not count other runs.

**Hand off.** Give the operator the `digest` and `reviewUrl`, then stop: dispatch is one confirmation in
the cockpit. Check for in-flight work first, as in §9.7 step 1.

**Hit rate.** Once an issue's PR merges, nwf compares its real files with the prediction. `nwf status`
reports `footprints`: `compared` (issues measured), `hitRate` (share of the changed files and areas that
were predicted) and `precision` (share of the predicted ones that changed). A low `hitRate` means missed
conflicts and a low `precision` means needless waiting; tune `resources/prompts/footprint.md`. Runtime
overlap detection still catches what the prediction missed.

---

> **Graph agents must never block on ALL CI checks (#1087).** A bare `gh pr checks --watch`
> returns only when every check finishes, and a merge-queue check (`Mergify Merge Queue`) stays
> pending until the PR merges — so after a failed required check it hangs until the agent's SLA
> expires. Every compiled `agent` node's prompt carries this rule (`renderCiWaitContract` in
> `app/deliveryRunner.ts`): hand CI off to the convergence/merge loop, or wait with
> `gh pr checks <n> --required --watch --fail-fast`.

## 10. Tool ↔ curl crosswalk (MCP-first, curl is the no-MCP fallback)

| Action | Tool | No-MCP fallback |
|---|---|---|
| Live version (§0) | `getVersion` | `GET __BASE__/version` |
| PRs in flight (§0) | `listActivePrs` | `GET __BASE__/status` |
| One run by key, any stage (§5) | `getRun` | `GET __BASE__/run?key=<key>` (key URL-encoded query value) |
| Wait for a run to reach a state (§5) | — (HTTP/CLI-only; `waitRun` is excluded from MCP) | `GET __BASE__/run/wait?key=<key>&until=<cond>&timeout=PT25M` (long-poll, ≤ 25 min per request) |
| Submit a PR / epic / feature (§1–2) | `startConvergenceLoop` / `startPlanFanout` / `startFeature` | `POST __BASE__/actions/start/{convergence-loop,plan-fanout,feature}` |
| List escalations (§3) | `listEscalations` | `GET __BASE__/escalations` |
| Answer an escalation (§3) | `completeUserTask` (as agent: `agentCompleteEscalation`) | `POST __BASE__/actions/complete-user-task` (as agent: `POST __BASE__/hooks/agent-complete` with `agentId` required) |
| Auto-resolutions (§3) | `listAutoResolutions` / `reviewAutoResolution` | `GET __BASE__/auto-resolutions` / `POST __BASE__/auto-resolutions/review` |
| Cancel a run (§7) | `cancelInstance` | `POST __BASE__/actions/cancel` |
| Publish a BPMN message | `postMessage` | `POST __BASE__/actions/message` |
| Delivery graphs (§9) | `getDeliveryGraphVocabulary` / `compileDeliveryGraph` / `sequenceIssues` / `planDeliveryIntent` / `stageDeliveryIntent` / `getDeliveryGraphRun` | `GET __BASE__/delivery-graph/vocabulary`, `POST __BASE__/actions/{compile-delivery-graph,start/sequence-issues,graph-intent/plan,graph-intent/stage}`, `GET __BASE__/delivery-graph/runs/<runKey>` |
| This guide | `getAgentInstructions` (full) / `getAgentGuide(section?)` | `GET __BASE__/agent` / `GET __BASE__/agent/guide` |

The engine-debug tools come from the urban framework and front `__ENGINE__` (§5).
`urban_debug_search_process_instances`, `urban_debug_search_element_instance_wait_states` and
`urban_debug_search_incidents` are always available. `urban_debug_search_jobs`,
`urban_debug_search_variables` and `urban_debug_get_process_definition_xml` exist where the
framework provides them; otherwise use the §5 curl searches or read `resources/processes/` from
the checkout. **Never use `urban_debug_cancel_instance`**: use `cancelInstance` (§7).

## 11. Fork-PR conflict resolution (issue #1670)

A fork PR's workspace has `origin` = the contributor's fork, so a conflict-resolution round fetches the
base through the `nano-base` remote, passes `--repo <base repo>` to every `gh` call, and under `merge`
pushes to the fork head as a plain fast-forward (never a force-push). This is covered automatically by
`app/conflictStrategy.fork.test.ts`, which simulates a cross-repo head with real git repositories and
asserts the `renderConflictStrategyBrief` and `resources/prompts/rebase.md` contracts. A live run
against a real fork PR is an **optional operator check**, not a gate.
