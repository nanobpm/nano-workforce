# Nano Workforce

**Agent Graph Orchestration for Agentic SDLC.** Nano Workforce turns a fleet of
AI coding agents into a durable, self-driving software-delivery workforce: hand it
an issue and it plans the work, fans a graph of agents out to implement it, drives
every resulting pull request to **review convergence** against an automated
reviewer, and **merges** it — escalating to a human only when an agent is stuck or
a round cap is hit.

It is a [Nano](https://nanobpm.io) **Urban app**: a set of durable
BPMN processes (`resources/processes/*.bpmn`) executed by the Nano engine, with the
orchestration graph — planning, implementation, review, and merge — modelled
explicitly so the whole lifecycle survives restarts, latency, and failure.

- **Plan → implement** — a planning agent decomposes an issue into levelized tasks;
  a parallel fan-out drives one implementation agent per task, one PR each.
- **Review convergence** — each PR runs a durable multi-round loop against an
  automated reviewer until it converges (or escalates).
- **Merge** — a converged PR flows into a merge loop that clears dependencies,
  auto-fixes failing CI, and merges (queue-aware), escalating conflicts.

The agents are external workers you "hire" (any coding-agent CLI harness, e.g. the
GitHub Copilot CLI). Nano Workforce owns the orchestration; the agents do the work.

---

## Install & run in Nano Studio (recommended)

Nano Workforce ships as a Nano Studio **extension**. Studio installs it from the
marketplace, scaffolds a project from it, runs it as a first-class app in the left
rail, and keeps it up to date.

1. **Install the Urban toolkit** (once): Studio → **Extensions** → search
   `@nanobpm/nano-ide-app-urban` → **Install**. This provides the `urban` runtime/CLI
   that every Urban app builds on. (Studio installs it automatically the first time
   you create an Urban project.)

2. **Install Nano Workforce**: Studio → **Extensions** → search
   `@nanobpm/nano-workforce` (or browse the **Agentic SDLC** category) → **Install**.

3. **Create a project**: Studio → **New Project** → pick **Nano Workforce** →
   name it → **Create**. Studio copies the app into your workspace and records the
   version it was scaffolded from.

4. **Configure**: in the project's settings, set at least `GITHUB_TOKEN` and, if the
   engine isn't at the default, `NANOBPMN_BASE_URL` (or `CAMUNDA_REST_ADDRESS`). See
   [Configuration](#configuration).

5. **Run**: press **Run**. The app starts, deploys its BPMN, hosts its record
   workers, and appears in the **left rail** as **Nano Workforce** with its embedded
   UI (submit a PR, hand over an issue, answer escalations). Stop/Restart from the
   same pane.

6. **Hire agents**: the orchestration is running, but it needs agents to do the
   engineering. See [Hire your agents](#hire-your-agents).

### Updating an installed project

When a new version of the extension is published, Studio flags the project with an
**"Update available"** badge. Click it to review the change, then **Apply**:

- Studio does a **three-way merge** against the version you originally scaffolded
  from — new files are added, files only the app changed are updated, and files you
  and the app both changed are auto-merged where they don't overlap.
- **Conflicts** (a file you and the new version both edited in the same place) are
  listed and **left for you to resolve** — nothing is clobbered silently.
- Your **data is never touched**: `app.db` (and its WAL/SHM), `node_modules`,
  `.git`, and generated dirs are always preserved. The runtime re-applies
  `db/migrations` on the next boot, so your PRs/rounds/escalations survive the update.

Preview first with a dry-run (Studio shows the plan — created / overwritten /
merged / conflicting — before writing anything).

---

## Run from the CLI (second-class)

You can also run Nano Workforce directly, outside Studio, against a running Nano
engine. This is the second-class path — no left-rail integration or update UI — but
it's the same app and the same behaviour.

### Install with one command

If you already have one or more coding-agent CLIs installed (`kimi`, `qwen`,
`copilot`, `claude`, `pi`), one command takes you from there to a **running Nano
Workforce**: engine, a supervised workforce of hired agents, **and the Nano
Workforce app itself, installed, configured, and running**:

```sh
curl -fsSL https://raw.githubusercontent.com/nanobpm/nano-workforce/main/install.sh | sh
```

**Phase 1 — engine + workforce.** It installs `@camunda8/cli` and the
`c8ctl-plugin-nano` plugin, installs shell completion, detects which of your
harnesses are installed, lets you multi-select which to hire (with a model and an
instance count each), hires each with `--rank senior --protocol acp --permission
yolo`, composes a declarative **workforce manifest** (`c8 nano workforce add`),
and brings it up (`c8 nano start` then `c8 nano workforce start`).

**GitHub access preflight.** Because a workforce with no GitHub credential can
neither review, push, nor merge, the preflight checks for a **usable** credential
on this host before hiring: a `GITHUB_TOKEN`/`GH_TOKEN` in the environment
*(validated with `gh api user` / a raw `api.github.com/user` probe, not trusted
merely for being set — in the rare case where neither `gh` nor `curl` is present
to probe with, it cannot validate and warns that it is proceeding on trust)*, or
the `gh` CLI *installed, authenticated, and proven with
`gh api user`*. It
distinguishes gh missing, installed-but-unauthenticated, and
authenticated-but-unusable (expired token, missing `repo` scope, SAML SSO), warns
(but does not fail) on a missing `workflow` scope, and checks `git` too. It prints
a platform-aware install hint and the `gh auth login` / `GITHUB_TOKEN` remediation
— it never runs `gh auth login` for you. Interactive runs let you fix it and
re-check, or confirm-to-continue (default no); non-interactive runs **fail** unless
you pass `--allow-no-github`. The check covers **this host only** — remote worker
hosts each need their own credential.

**Phase 2 — the app.** It then talks to the nano console the engine brought up to
install the `@nanobpm/nano-workforce` extension, scaffold a **Workforce** project
from the `nano-workforce` template, write its `ProjectConfig.env` (including
`NANO_WORKFORCE_BASE_URL` set to the console origin + `/console/app-view/Workforce`
so the fleet's hooks resolve through the proxy — see [Fleet
networking](#fleet-networking-remote-workers)), and run it. It confirms readiness
by polling the app's own `GET /app/api/version` through the proxy, then prints the
cockpit URL, the Tasks inbox, the Delivery Graphs page, and the `/app/api/agent` +
`/app/mcp` pointers. Pass `--skip-app` to stop after phase 1.

> ⚠️ The hired agents run **unattended** with `--permission yolo` — full tool
> access (shell, file writes, network) as your user on this host. The script shows
> a confirmation summary before it hires anything (and before it installs the app);
> pass `--yes` to skip both.

Prompts read from `/dev/tty`, so the `curl … | sh` pipe works interactively. It is
also fully scriptable and safe to re-run (it converges rather than duplicating — an
existing project is configured and run, never re-scaffolded):

```sh
# Non-interactive (CI / re-provisioning); repeatable --harness <name>[:<model>][:<instances>]
curl -fsSL https://raw.githubusercontent.com/nanobpm/nano-workforce/main/install.sh | sh -s -- --harness copilot:gpt-5.4:5 --harness claude:opus:1 --yes

# Name the app's project, or stop after phase 1 (engine + workforce only)
curl -fsSL .../install.sh | sh -s -- --harness copilot:gpt-5.4:5 --yes --project-name Workforce
curl -fsSL .../install.sh | sh -s -- --harness copilot:gpt-5.4:5 --yes --skip-app

# Preview every command (including the console API calls) without changing anything
curl -fsSL https://raw.githubusercontent.com/nanobpm/nano-workforce/main/install.sh | sh -s -- --harness copilot:gpt-5.4:1 --dry-run
```

`qwen` must always be given an explicit model (it stalls without one). With no
controlling terminal and no `--harness`, the script exits with usage rather than
hanging. Phase 2 needs the engine's console reachable (the default `c8 nano start`
`studio` mode); an unreachable console is reported as an early failure that changes
nothing. Because it is served from `main`, a merged change to `install.sh` is live
immediately.

### Prerequisites

- A running **Nano gateway/engine** (default `http://localhost:8080`) — what the app
  deploys to and what agents pull jobs from.
- **[Node](https://nodejs.org/) >= 22.6** (the app hosts on Node built-ins;
  `@nanobpm/urban` declares `engines.node >=22.6`).
- The **c8ctl CLI with the `nano` plugin** (to hire/run agents).
- On the app host: the **GitHub CLI `gh` >= 2.48** (nwf uses `gh api --paginate --slurp`;
  Ubuntu 24.04's packaged gh 2.45 is too old — install from https://cli.github.com). At boot
  nwf logs an error naming the found and minimum version, and the `auto` transport falls back
  to `GITHUB_TOKEN` instead of selecting a too-old gh.
- On each agent host: the **GitHub CLI** logged in (`gh auth login`) or a
  `GITHUB_TOKEN`/`GH_TOKEN` in the environment, plus the agent harness itself (e.g.
  the [Copilot CLI](https://github.com/github/copilot-cli)).

### Install, configure, run

```sh
npm install

export CAMUNDA_REST_ADDRESS=http://localhost:8080/v2   # or NANOBPMN_BASE_URL=http://localhost:8080
export GITHUB_TOKEN=ghp_...                             # for the review poller / merge
export PR_REVIEW_PORT=3000                              # app HTTP port (default 3000)

npm start        # → http://localhost:3000
# or, via the urban CLI:
urban run        # `urban gen` then run
```

That deploys the processes, starts the app-hosted record workers, serves the web UI,
and runs the review-ready poller.

### Upgrade a CLI install

```sh
npm run upgrade                              # dry-run against @latest
npm run upgrade -- --apply                   # apply the overlay, preserving app.db
npm run upgrade -- --version 0.178.2 --apply  # pin a specific version
npm run upgrade -- --from ./pkg.tgz --apply  # from a local tarball (offline)
```

The upgrade overlays the new pack's files, preserves your `app.db`/`node_modules`/
`.git`/generated dirs, and reports what changed. Reinstall deps if `package.json`
changed, then restart — migrations re-apply on boot, keeping your data.

---

## Hire your agents

An agent is a CLI harness (the Copilot CLI here) turned into a Nano job worker. Hire a
profile whose **rank + capabilities** subscribe it to the `senior:*` job types the
app emits, then put it to work:

```sh
c8ctl nano hire \
  --name fleet \
  --rank senior \
  --capabilities pr-review plan plan-review feature trial-merge integration-fix fix-ci rebase retro \
  --command 'copilot -p - --allow-all-tools' \
  --model <your-model>

c8ctl nano work fleet         # polls every senior:* agent task below until Ctrl-C
```

`--rank senior` × those nine capabilities subscribes the worker to exactly the agent
task types the four workflows emit (one `senior:<capability>` job type per
capability):

| Capability | Job type | Workflow | Task |
| --- | --- | --- | --- |
| `pr-review` | `senior:pr-review` | `convergence-loop` | Review round (drive a PR to convergence) |
| `plan` | `senior:plan` | `plan-fanout` | Plan an issue into levelized tasks |
| `plan-review` | `senior:plan-review` | `plan-fanout` | Review the plan before fan-out |
| `feature` | `senior:feature` | `plan-fanout` | Implement one planned task → open a PR |
| `trial-merge` | `senior:trial-merge` | `plan-fanout` | Integration gate: trial-merge a wave, catch semantic conflicts CI can't see |
| `integration-fix` | `senior:integration-fix` | `integration-fix` | Fix a mechanical trial-merge failure (build order, lockfile drift, missing script) once, before a human is asked |
| `fix-ci` | `senior:fix-ci` | `merge-loop` | Green a `blocked` PR's failing checks |
| `rebase` | `senior:rebase` | `merge-loop` | Bring a conflicting PR up to date with its base (merge or rebase, per the repo's conflict strategy) |
| `retro` | `senior:retro` | `retro` | Synthesize a finished epic's learnings and promote the recurring ones |
| `conformance` | `senior:conformance` | `retro` | Examine a finished epic's implementation against its spec; report met/deviations on the issue, and escalate an unmet/undisclosed deviation to the Tasks inbox as a non-blocking ack |

- `--command 'copilot -p - --allow-all-tools'` starts the Copilot CLI reading its
  prompt from **stdin** (`-p -`). The harness pipes the whole job JSON (prompt +
  `job.variables`) to stdin; the relevant `resources/prompts/*.md` resource (linked into
  the task and fetched by the harness at activation) tells the agent how
  to read it and where to write its result.
- **`--allow-all-tools` is essential** for an unattended worker — without it Copilot
  pauses for permission before each tool call and the job stalls.

  > ⚠️ **Only enable `--allow-all-tools` for code and hosts you trust.** It grants the
  > agent broad unattended permissions (shell, file writes, network). Each job runs in
  > a throwaway per-job workspace, but the worker still runs as your user on the host.
  > Use `--deny-tool` to narrow it, or a container sandbox for stronger isolation.

Run a **second** worker (another terminal or machine) and they alternate across
whichever PRs/tasks are ready — that is the idle time you reclaim. Run more than one
job per worker with `--max-parallel 2`. The app-hosted `pr.*` workers (record-plan,
select-wave, finalize, merge, …) run **inside** the app, not on an agent worker.

Already have a narrower worker? Extend it in place instead of re-hiring — this unions
the roles onto the profile, then restart its worker:

```sh
c8ctl nano assign <name> pr-review plan plan-review feature trial-merge integration-fix fix-ci rebase retro
```

---

## What it does

### Submit a PR → review convergence

Submit a PR (from the UI as `owner/repo#123` or a PR URL, the API, or the webhook) and
one durable `convergence-loop` starts. Each round dispatches a `senior:pr-review`
agent; between rounds the process **parks on a durable message-catch event**, so agent
slots and job timeouts are never held hostage to review latency. The poller watches
GitHub and publishes `review-ready` when a new review lands (no webhook needed — works
behind NAT).

```
 submit (UI / webhook) ──► convergence-loop (BPMN)
                              │  converged ──► finalize ──► (merge stage)
   Review round (agent) ──────┼  addressed ──► record ──► wait review-ready ─┐
   taskType senior:pr-review  └  needs_input/blocked ─► escalate ─► wait ────┤
        ▲                                              escalation-answered   │
        └──────────────────────── loop ───────────────────────────────────  ┘
```

### Merge stage

With `NANO_PR_AUTO_MERGE` on (default), a converged PR flows into `merge-loop`: it
parks until any `Depends-on:` PRs have landed, arms the merge, auto-detects a merge
queue (waits for landing) vs a straight squash/merge/rebase, and — on a `blocked`
verdict (a required check failed) — dispatches a `senior:fix-ci` agent to green the
branch before escalating (`NANO_PR_MAX_CI_FIX_ROUNDS`, default 3). Conflicts, an
exhausted budget, or an agent that can't fix the build escalate to a human; answer in
the UI and the process re-arms and retries.

Overlapping PRs are **not** detected or ordered by default (issues #1496, #1931). With
ordering off, enrollment reads only the repo's overlap policy — no file lists, no PR body
edits — and the merge queue and the rebase agent handle conflicts. A background poll pass
retires automatic overlap edges left from when ordering was on and removes old
`nwf-overlap` sections from open PR descriptions once. Only an explicit `Depends-on:` / `dependsOn` makes a PR wait. A repo can opt
back in with `"overlap": { "serialize": true, "minSharedFiles": 2 }` in its merge-protocol
descriptor: then, for pairs sharing at least that many files, the PR that is closer to
merging goes first and the other waits for it (`waiting_deps`). An explicit `Depends-on:` always blocks; an
automatic overlap edge is waived if its leader stops (closed, cancelled, or converged
without merge). Overlaps show in `nwf status`
(`overlaps`) and in a section of each PR's body.

A single submission can choose its merge behavior explicitly with the positive
`autoMerge` field on the `start/convergence-loop` request: `false` stops at
`converged` regardless of the global default, while `true` enables the merge-loop
after convergence only when `NANO_PR_AUTO_MERGE` is enabled.

A feature run started with `humanApproval` adds a human gate before the merge-loop
(so it applies only when the run would merge: `autoMerge` with `NANO_PR_AUTO_MERGE`
enabled): the converged PR waits in the Tasks inbox as "PR merge approval". Approve it
to merge, or request changes with guidance. The agent then updates the same PR,
convergence re-runs, and approval is asked again.

> **Tasks inbox prefill (operators).** Since `@nanobpm/urban` 0.98 (nanobpm/nano-ide#603) the
> Tasks inbox and the pages form drawer load the task's **process variables**, render `{{var}}`
> text and form `image` components, and **prefill form inputs** from those variables, as Camunda
> Tasklist does. What you'll see:
> - Readonly context inputs are filled in: the `question` and `prKey` on escalations, and the
>   "Now do this" `prompt` on a standalone `delivery-human` step (the ack/publish forms previously
>   showed it empty).
> - Decision and answer inputs (`answer`, `mergeDecision`, `directive`, `notes`, `resolution`,
>   `action`, `note`, `reviewDecision`, `feedback`) still open **blank**, including on a repeat escalation or a re-asked approval
>   in the same run. Each model clears these after it uses them (issue #915), so a quick submit
>   can't re-send the previous round's guidance or a previous `approve`.
> - Known gap: on a compiled delivery-graph human node, the `prompt` is local to the node's
>   subprocess, not a process variable. The inbox only prefills process variables, so that prompt
>   still renders empty there.

### Fleet mode: hand it an issue (plan → implement → converge)

```
 issue (UI / POST /app/api/actions/start/plan-fanout) ─► plan-fanout (BPMN)
    plan (senior:plan) ─► record-plan ─► implement × N (parallel, senior:feature) ─► record-results
                                                                                       │
                                          each opened PR ──► convergence-loop (above)
```

A planning agent decomposes the issue into tasks; a parallel multi-instance activity
fans them out over implementation agents (one PR per task); `record-results` enrols
every opened PR into the convergence loop. Submit from the **"Hand an issue to the
fleet"** form, or POST the same operation the form does:

```bash
curl -sS -X POST http://localhost:3000/app/api/actions/start/plan-fanout \
  -H 'content-type: application/json' \
  -d '{ "issue": "owner/repo#123", "baseBranch": "epic/agent-protocol" }'
```

`baseBranch` is **required** (ADR 0003) — it's the integration branch the whole fleet
branches off and opens every PR against. A missing `epic/*` base is auto-created off the
default branch's HEAD; a missing non-`epic/*` base is a `400` (must already exist). Two
optional flags gate the dangerous cases: `confirmDefaultBase: true` is required to name the
repository default branch as the base, and `allowSharedBase: true` is required when another
active epic already targets the same custom base. See
[ADR 0003](docs/adr/0003-epic-base-branch-admission.md) for the full admission model.

---

## Delivery graphs

Beyond a single PR (review convergence) and an epic (plan → fan-out), Nano Workforce can
run an **arbitrary, heterogeneous, cross-repo, partly-human delivery graph** — e.g.
*merge PR #A → un-draft+merge PR #B → a human runs a manual OTP publish → PR #C consumes
the just-published version*. You author the graph as **JSON over a closed node vocabulary**
(`agent` | `wait` | `human` | `connector`) — never BPMN or code — whose edges are
**discovered facts** (`from: "<node>.<fact>"`). A deterministic compiler turns it into an
engine-native process; a human previews the staged proposal and dispatches it from the
cockpit before any side effect runs.

Two doors — and the second is **operator-only** (issue #460): a
`POST /app/api/actions/compile-delivery-graph` on the agent surface that validates + previews
the graph and **stages** it as a proposal (the agent surface ends there — no run key or token
comes back), and a `POST /app/api/actions/delivery-graph/dispatch` the **cockpit** uses to
dispatch a staged proposal by its content `digest` (idempotent, at-most-once). There is no
agent `start` door to replay — the human clicking Dispatch in the cockpit is the approval.

The agent guide served at `GET /app/api/agent` documents the full vocabulary, both
operation contracts, and a complete worked example — see §9 there, or point your coding
agent at that URL to author, compile, and submit a graph unaided. See
[ADR 0005](docs/adr/0005-agent-authored-delivery-graphs.md) for the design and rationale.

---

## Configuration

| env | default | purpose |
|---|---|---|
| `PR_REVIEW_PORT` | `3000` | app HTTP port |
| `NANO_APP_DB_URL` | `file:./app.db` | sqlite datasource |
| `NANO_APP_LEASE_TTL_MS` | `30000` | how long the active app's lease on the engine lasts without a renewal. A second app on the same engine is refused; `0` turns the check off. See [docs/recovery.md](docs/recovery.md#one-app-per-engine) |
| `NANOBPMN_BASE_URL` | `http://localhost:8080` | engine base URL (or set `CAMUNDA_REST_ADDRESS` to the `/v2` REST address directly). See [Engine address & the startup preflight](#engine-address--the-startup-preflight) |
| `GITHUB_TOKEN` | — | token for the review poller / merge (or use the host `gh` CLI) |
| `NANO_PR_GITHUB_TRANSPORT` | `auto` | how the poller reads GitHub: `gh` (host CLI, needs gh >= 2.48), `token` (`GITHUB_TOKEN` over HTTP), or `auto` (gh only when present and >= 2.48) |
| `NANO_PR_GITHUB_HTTP_CLIENT` | `on` | on the gh transport, serve submit-path reads (PR meta, head, files, base rules) from one in-process keep-alive HTTPS client with a 1 s connect timeout; the token comes from `GITHUB_TOKEN` or `gh auth token` and is held in memory only. `off` keeps one `gh` subprocess per read |
| `NANO_PR_POLL_MS` | `60000` | review-ready poll interval |
| `NANO_PR_MAX_ROUNDS` | `20` | default cap: escalate after N rounds (per-submit override via the form / the `maxRounds` field on `start/convergence-loop`; clamped 1–100) |
| `NANO_PR_WEBHOOK_SECRET` | — | optional shared secret (`x-hook-secret`) for guarded operations (e.g. `GET /app/api/agent`, `/app/api/version`, `/app/api/status`); unset = open |
| `NANO_PR_AUTO_MERGE` | `1` | after convergence, run the merge stage; `0` = stop at `converged` (review-only). Per-submit override via the positive `autoMerge` field on `start/convergence-loop` |
| `NANO_PR_MERGE_METHOD` | `squash` | merge method: `squash`, `merge`, or `rebase` |
| `NANO_CONFLICT_STRATEGY` | — | per-repo conflict strategy, `owner/repo=merge;owner/other=rebase`: how the rebase / fix-ci / review-round agents bring a PR up to date with its base (`merge` = merge the base in, no force-push; `rebase` = rebase in place, `--force-with-lease`). Unset repos: built-in seed (camunda/camunda=`rebase`), else `rebase` when the base branch requires linear history, else `merge`. See docs/agent-guide.md |
| `NANO_PR_MERGE_ADMIN` | `0` | pass `--admin` to override failing non-required checks (use with care) |
| `NANO_PR_MAX_CI_FIX_ROUNDS` | `3` | max `senior:fix-ci` attempts to green a `blocked` PR before escalating; `0` disables (escalate immediately), clamped 0–20 |
| `NANO_PR_MAX_ACK_RETRIES` | `2` | max bounded review-round re-dispatches to recover an ack-only converge block — unacknowledged suppressed advisories and/or unresolved canonical `nano-ack:` threads (`app/convergeGate.ts` `ackOnly`) — before escalating to a human (#796); `0` escalates on the first ack-only block, clamped 0–20 |
| `NANO_PR_REVIEW_WAIT_TIMEOUT` | `PT30M` | ISO-8601 duration the loop waits for a fresh review before escalating a stalled review (timer arm of the `wait-review` gateway) |
| `NANO_PR_AGENT_QUEUE_LIMIT` | `PT1H` | how long an agent job may wait for a worker before a capacity escalation; the job is never cancelled (SPEC §12.1). Delivery-graph nodes apply it through their own queue-wait timer (offset by half a check tick), which stays their only escalation owner. |
| `NANO_PR_AGENT_PROGRESS_LIMIT` | `PT30M` | how long a claimed agent job may go without new transcript output or a new WIP checkpoint (or repeat the same tool calls) before it escalates as "no progress" |
| `NANO_PR_AGENT_SLA_TIMEOUT` | `PT2H` | ceiling of an agent job, from the moment a worker claims it, however much progress it makes |
| `NANO_PR_AGENT_SLA_TIMEOUT_FEATURE` | `PT6H` | the same ceiling for `senior:feature` (implement) jobs, at most `PT8H` |
| `NANO_PR_AGENT_CEILINGS` | — | ceilings for other job types, e.g. `senior:plan=PT3H,senior:pr-review=PT90M` (each at most `PT8H`) |
| `NANO_PR_REVIEW_NUDGE_MINUTES` | `5` | cooldown between the poller's automatic reviewer re-request nudges for one waiting PR (clamped 1–1440) |
| `NANO_WORKFORCE_BASE_URL` | `http://localhost:3000` | externally-reachable base URL for the capability hooks (`/app/api/hooks/*`). Must resolve from **wherever the agent runs** — set it to the app's LAN address (or console-proxy URL) for a remote fleet. See [Fleet networking](#fleet-networking-remote-workers) |
| `NANO_AGENTIC_SECRET` | — | enables **secure mode** for the agentic visibility channel (`/agentic`): every peer must present the **same** `NANO_AGENTIC_SECRET` value (set the identical env var on the server and every worker box — Tab A → Slot A). Unset = on-by-default **LOCAL mode** — the well-known token is honoured from **any origin** (open on the trusted LAN, matching the engine's posture); exposure is governed by the server bind address, not a shared secret. Also accepts `NANO_PR_WEBHOOK_SECRET` |

### Engine address & the startup preflight

The app talks to one engine over the Camunda 8 REST API. The REST address is
resolved with a fixed precedence — set **one** of:

1. **`CAMUNDA_REST_ADDRESS`** — used verbatim (it already points at the `/v2`
   REST address, e.g. `http://engine.example:8080/v2`). **Wins** if set.
2. **`NANOBPMN_BASE_URL`** — the engine *base*; the app appends `/v2`
   (e.g. `http://localhost:7000` → `http://localhost:7000/v2`).
3. **The hosting engine** — when the console launches the app it injects the
   engine's own address: the first entry of **`NANOBPMN_NODES`**, else
   `http://localhost:${PORT}`. So an app run by an engine on a non-default port
   (e.g. `c8ctl nano start --port 18080`) reaches that engine with no config.
4. Nothing set → the base defaults to **`http://localhost:8080`**.

`app/enginePreflight.ts` `resolveEngineAddress` is the single resolver; the
engine client, `engineAuth`, the console redirect and the agent guide all use it.

**`install.sh` never pins the default.** It writes `NANOBPMN_BASE_URL` into the
project's `nanobpm.project.json` env **only** when you pass one explicitly
(`NANOBPMN_BASE_URL` or `NANO_INSTALL_CONSOLE_ORIGIN`); a reinstall/upgrade
without one drops a previously written value. **Moving an existing install:**
older installers pinned `NANOBPMN_BASE_URL=http://localhost:8080`, which
overrides the hosting engine's address. Remove the `NANOBPMN_BASE_URL` key from
the project's `nanobpm.project.json` `env` (or re-run `install.sh` without an
explicit origin) and restart the app — it then follows the engine that runs it.

At boot the app **echoes the resolved address and which input it came from**,
then probes `/v2/topology` and announces **which engine answered** — so a
misconfigured address is obvious immediately instead of surfacing later as a
cryptic mid-run engine error:

```
Engine address: http://localhost:8080/v2 (from default (http://localhost:8080))
Engine: Nano engine (nanobpmn v0.114.1) — Falcon streaming at /falcon at http://localhost:8080/v2.
```

The preflight is **informational, never a gate** — Nano Workforce runs against a
stock **Camunda 8** cluster too, so a non-Nano engine is announced
(`Engine: Camunda 8 (gateway v8.x) — REST only …`), not rejected. If nothing
answers, it logs a `warn` (`could not reach … features will fail to start until
the engine is reachable`) and boot continues. The probe authenticates exactly like
every other engine call (see [Engine authentication](#engine-authentication)); a
`401/403` is reported **loudly** as `ENGINE AUTHENTICATION FAILED` naming the
configured strategy — not as an unreachable engine — because every engine call
will fail until the credentials are fixed.

### Engine authentication

Engine auth is resolved **once**, from the Camunda SDK's own configuration, and
applied to the main engine client **and** every raw engine REST call the app makes
(startup preflight, reconcile probes, activation/incident pollers, the demand
reader, delivery-graph progress, operator operations) — one source, no per-call
credentials (`app/engineAuth.ts`). The boot log names the resolved strategy.

| Engine requires | Set |
| --- | --- |
| nothing (default) | — (`CAMUNDA_AUTH_STRATEGY=NONE`) |
| Basic auth | `CAMUNDA_AUTH_STRATEGY=BASIC`, `CAMUNDA_BASIC_AUTH_USERNAME`, `CAMUNDA_BASIC_AUTH_PASSWORD` |
| OAuth (client credentials) | `CAMUNDA_AUTH_STRATEGY=OAUTH`, `CAMUNDA_CLIENT_ID`, `CAMUNDA_CLIENT_SECRET`, `CAMUNDA_OAUTH_URL` (optionally `CAMUNDA_TOKEN_AUDIENCE`) |
| a static bearer token | `CAMUNDA_TOKEN` (used only when `CAMUNDA_AUTH_STRATEGY` is unset/`NONE`) |

An explicit `CAMUNDA_AUTH_STRATEGY` wins over `CAMUNDA_TOKEN`; an unknown strategy
fails boot. The OAuth token (and its cache/refresh) is shared by all engine calls.

**Workers authenticate separately**, through their c8ctl profile — the app's env
does not reach them. For a Basic-auth engine:

```sh
c8ctl add profile <name> --baseUrl <engine-url> --username <user> --password <password>
```

> **Watch the port when launched from a console.** A console-launched app can
> default `NANOBPMN_BASE_URL` to `http://localhost:8080`. If **another Camunda 8**
> is already on `:8080`, the app will talk to *that* engine (it works — C8 is
> supported), which may not be the engine you intended. Check the startup
> `Engine:` line; to target a Nano engine on a different port, set
> `NANOBPMN_BASE_URL` (or `CAMUNDA_REST_ADDRESS`) explicitly.
>
> When the app *can't* work against the reached engine you'll see a job/instance
> decode error at first feature start — `MalformedFrameError` / `MalformedJobError`
> (Falcon) or the Camunda REST client's own `4xx` (older versions surfaced
> `engine response missing processInstanceKey/key`). The startup `Engine:` line
> tells you which engine you actually reached, before any such error.

### Run on Camunda 8 with c8run

Nano Workforce also runs on a stock **Camunda 8.10** engine. This was verified with
[c8run](https://docs.camunda.io/docs/self-managed/quickstart/developer-quickstart/c8run/)
8.10.9 end to end: implement → converge → merge, with escalations answered through
the app and no engine incidents.

**Requirements**

- **Camunda 8.10 or later**, started with c8run. Its REST API is at
  `http://localhost:8080/v2`, unauthenticated by default. If you start c8run with
  Basic auth enabled, see the auth notes in steps 1 and 2.
- **c8ctl-plugin-nano 1.79.2 or later** on every worker (`c8ctl nano update`).
  Camunda 8.10 names the job lease field `jobLeaseToken`. Older plugins send the
  legacy `leaseToken`, so Camunda rejects every agent job's completion with
  `INVALID_STATE … a matching lease token must be provided`. The agent's work is
  done, but the job never settles.

**1. Start the app against c8run.** c8run already uses port 8080, so give the app
its own port:

```sh
export CAMUNDA_REST_ADDRESS=http://localhost:8080/v2
export PR_REVIEW_PORT=3010
export NANO_WORKFORCE_BASE_URL=http://localhost:3010   # what agents call back on
npm start
```

If c8run has Basic auth enabled, also set the engine credentials (they cover the
engine client and every app-side engine call — see
[Engine authentication](#engine-authentication)):

```sh
export CAMUNDA_AUTH_STRATEGY=BASIC
export CAMUNDA_BASIC_AUTH_USERNAME=demo
export CAMUNDA_BASIC_AUTH_PASSWORD=demo
```

The startup preflight should print
`Engine: Camunda 8 (gateway v8.10.x) — REST only …`. The app then deploys every
resource under `resources/` (processes, forms, and the `prompts/*.md` linked
resources) to Camunda.

**2. Put a worker on c8run.** Add a c8ctl profile for the local engine, then run
the worker with it:

```sh
c8ctl add profile local --baseUrl http://localhost:8080   # c8ctl appends /v2
# Basic-auth c8run: add --username demo --password demo to the profile
NANO_AGENTIC_URL=http://127.0.0.1:3010 \
  c8ctl nano work <agent-profile> --auto --profile local
```

Camunda has no Nano console, so the worker can't discover the app's agentic
visibility channel on its own. Set `NANO_AGENTIC_URL` to the app's address to get
live terminals and presence.

> **Already running workers against another engine on the same machine?** Use
> `--profile local` per command rather than `c8ctl use profile`. Switching the
> active profile would redirect those workers' next commands. If you need a fully
> separate plugin install and profile store, point `C8CTL_DATA_DIR` at another
> directory.

**3. Submit work** as usual, for example
`POST http://localhost:3010/app/api/actions/start/feature` with
`{"issue":"owner/repo#N","baseBranch":"main","confirmDefaultBase":true,"converge":true,"autoMerge":true}`.
Escalations show up in the app and are answered there, like on a Nano engine.

**Differences from a Nano engine**

- **REST only.** There's no Falcon streaming, so job activation uses REST long-polling.
- **No live view by default.** Agentic visibility needs `NANO_AGENTIC_URL` (step 2).
- **Not yet verified on Camunda:** timer arms firing (review-wait timeout, agent SLA)
  and plan fan-out epics.

### Fleet networking (remote workers)

`nano-workforce` can drive a **distributed worker fleet** — `senior:*` agents running on other LAN
machines. Two app surfaces must be reachable from those off-box workers:

- The **capability hooks** — `/app/api/hooks/abandon` and `/app/api/hooks/blackboard`. Every
  side-effecting agent is handed an unguessable per-run capability URL in its prompt and `curl`s it
  before each irreversible action (an unknown token is a `404`). A remote worker can only reach these
  if (a) the app's HTTP server is bound so off-box hosts can connect, and (b) the base URL baked into
  that prompt resolves from the worker's host — hence **`NANO_WORKFORCE_BASE_URL` must be the app's
  LAN address, not `localhost`**. This base is **captured at instance-seed time** and baked into each
  agent's prompt, so changing it later does **not** heal already-running instances — re-seed them to
  pick up the new base.
- The **agentic visibility channel** — `/agentic` (WebSocket). In on-by-default **LOCAL mode** it is
  gated only by a *well-known, non-secret* token that the hub honours from **any origin** — so an
  off-box or reverse-proxied peer appears live with no shared secret, matching the open trusted-LAN
  posture of the engine itself. Exposure therefore depends on network reachability — the app's
  **bind address** (below) *and* any reverse proxy or port forwarding in front of it — not on the
  channel: bound to loopback it stays on-box *unless a same-host proxy forwards `/agentic`*, bound
  wide it is reachable across the LAN. On a provably wide bind in LOCAL mode the app refuses to start
  unless `NANO_AGENTIC_ALLOW_WIDE_BIND=1` (issue #1206); it cannot see proxy-forwarded exposure. To
  *authenticate* the channel
  instead of leaving it open, run it in **secure mode** by setting `NANO_AGENTIC_SECRET` — the
  **same** env var name and value on the server and on every worker box (the worker presents it as
  its identity token, the hub verifies it against its own). (Fleet coordination itself does not
  depend on this channel — it is visibility only.)

#### Network posture: loopback + app-view proxy (issue #1206)

nwf has **no authentication of its own** (no user auth on `/app/api/*`, many operations unguarded,
`x-hook-secret` only when `NANO_PR_WEBHOOK_SECRET` is set), so anything that can reach its port can
read every agent transcript and call its actions. The manifest therefore leaves `network.bind` at
Urban's **loopback** default, and the recommended posture is:

1. **Loopback + app-view proxy (recommended).** Keep the app on loopback and expose it only through
   the gateway's authenticated app-view proxy. Set
   `NANO_WORKFORCE_BASE_URL=<console-origin>/console/app-view/Workforce`: the gateway exempts
   `…/api/hooks/{id}` from its auth (nano-bpm `is_app_view_webhook_ingress`), so remote workers'
   abandon/blackboard hooks keep working through the proxy.
2. **SECURE mode for remote presence.** Remote workers set
   `agenticUrl=<console-origin>/console/app-view/Workforce` and the fleet runs the agentic channel in
   **SECURE mode** (`NANO_AGENTIC_SECRET`, same value on hub and workers). This works through the
   proxy once the gateway lets the `/agentic` upgrade through
   ([nano-bpm#2917](https://github.com/nanobpm/nano-bpm/issues/2917), fixed by
   [nano-bpm#2923](https://github.com/nanobpm/nano-bpm/pull/2923)) and workers run
   c8ctl-plugin-nano **1.101.0+**, which sends gateway credentials
   ([c8ctl-plugin-nano#463](https://github.com/jwulf/c8ctl-plugin-nano/issues/463)). Upgrade both;
   only older deployments need the stopgap below.
3. **Stopgap for older deployments only.** On a gateway without nano-bpm#2923 or workers older than
   c8ctl-plugin-nano 1.101.0, front `/console/app-view/Workforce/agentic` with a Caddy route that injects
   the gateway credential and rewrites to the fixed upstream path (e.g. `rewrite * /agentic` +
   `header_up Authorization "Basic …"` → `reverse_proxy 127.0.0.1:3000`), so the upgrade reaches the
   loopback-bound app without opening its port.

**Direct LAN bind (opt-in, discouraged).** `URBAN_BIND=all` overrides the manifest and binds
`0.0.0.0`/`::`. In LOCAL agentic mode (no `NANO_AGENTIC_SECRET`) the app then **refuses to start**,
because the well-known token would expose worker presence/terminals to the LAN. Set
`NANO_AGENTIC_SECRET` (SECURE mode), `NANO_AGENTIC=off`, or — to accept the exposure explicitly —
`NANO_AGENTIC_ALLOW_WIDE_BIND=1` (it still logs a WARN). Long-term the app authenticates itself
([#1189](https://github.com/nanobpm/nano-workforce/issues/1189)).

#### Verified Nano server version

`@nanobpm/engine-wasm` is pinned to an **exact** version in `package.json`
(`devDependencies` and `overrides`, kept equal by `scripts/engine-wasm-pin.test.ts`), and
Renovate opens a PR for every engine release, patch included, so nwf's typecheck, unit and
e2e suites run against each one (issue #1049). What this verifies today is the **WASM
engine only**: engine-wasm and the Nano server are currently released independently, so the
pinned engine-wasm version does **not** by itself identify a verified Nano server version.
Once upstream unifies engine releases (nano-bpm#1871, still open), engine-wasm X.Y.Z will be
the same engine as Nano server X.Y.Z and the pin will name the server release this nwf version
is verified against; until then, confirm server compatibility separately before upgrading.

#### Choose a path: direct LAN bind vs console proxy

nwf composes with two deployment topologies — pick one and point the fleet at it:

| Path | When | Fleet uses |
|---|---|---|
| **Direct LAN bind** (opt-in) | nwf run standalone for a fleet | Bind the server wide with `URBAN_BIND=all` plus SECURE agentic mode (above) and set `NANO_WORKFORCE_BASE_URL=http://<app-lan-host>:3000`. Workers `curl` the hooks directly on the app's LAN address. |
| **Console reverse-proxy** | nwf embedded behind the nano console at `/console/app-view/Workforce` | Leave the app bound to loopback and set `NANO_WORKFORCE_BASE_URL` to the console's public origin + the app-view prefix, so `/app/api/hooks/*` resolves through the proxy. Workers reach the hooks via the console. |

Either way the capability URL in each agent's prompt (`${NANO_WORKFORCE_BASE_URL}/app/api/hooks/…`)
must resolve from the worker's host. **Verify** from a fleet host before relying on it:

```sh
# From a remote LAN worker, against the base URL seeded into agent prompts.
# A live run returns { "prKey": "...", "status": "...", "abandoned": false }; -f exits non-zero on 404.
curl -fsS "${NANO_WORKFORCE_BASE_URL}/app/api/hooks/abandon?token=<per-run-token>"
```

If the `curl` cannot reach the host, off-box agents will (correctly, per the abort contract) treat the
run as abandoned and stop — the exact failure behind
[`jwulf/c8ctl-plugin-nano#76`](https://github.com/jwulf/c8ctl-plugin-nano/issues/76). Fix it by
binding wide + setting a routable `NANO_WORKFORCE_BASE_URL`, or by fronting nwf with the console proxy.


### Back up and recover

```sh
npm run backup -- /backups/nano-workforce.db    # safe while the app runs
npm run restore -- /backups/nano-workforce.db   # on the new machine, then npm start
```

After a restore the app catches up with the engine on its first start and holds every active run. Nothing starts or
merges until you have decided about each one (`nwf holds list`, `nwf holds resolve`) and ended the recovery
(`nwf holds end`). [docs/recovery.md](docs/recovery.md) has the full steps and what is lost. Run only one app
per engine; a second one refuses to start.

### Purge

The app keeps its own SQLite state (PRs/rounds/escalations) separate from the engine.
When you purge and restart the engine, wipe the app db too so they stay consistent:

```sh
npm run purge   # deletes app.db (+ WAL/SHM) and re-applies db/migrations
```

---

## The agents (external workers)

The `senior:*` tasks are serviced by **external** workers — they are **not** in the
manifest `workers[]`. Point a `c8ctl nano work` daemon (or any Zeebe-style worker) at
the task types; each job carries its variables (e.g. `senior:pr-review` gets `{prUrl,
repo, prNumber, round, answer?}` and returns `{status, summary, question?}`). An
agent's base prompt is **not** in the job payload — it is delivered as a
**linked resource** (likewise `plan.md`, `feature.md`, `fix-ci.md`, …):

```xml
<zeebe:linkedResource resourceId="prompts/review-round.md" bindingType="latest" resourceType="GenericScript" linkName="prompt"/>
```

that the engine resolves to the latest deployed `resources/prompts/*.md` at job
activation (the prompts deploy as generic resources under the `resources/` deploy-by-
convention layout — `nano.app.json` declares no `models`; ADR 0062); per-instance context
(e.g. a human's escalation answer) is appended
by the harness. Because the binding is `latest`, redeploying one `resources/prompts/*.md`
updates the prompt for the next activation in a **running** epic — see SPEC §9.

---

## Point an agent at it (self-serve guide)

The running app serves a live **agent operator guide** at
`GET /app/api/agent` — how to submit PRs (review-only vs. merge), hand over an epic,
answer escalations, and **debug** the system (find engine instances, relate them to
PRs, inspect the models/prompts, unstick stuck processes, and raise issues/PRs). Its
examples are keyed to the instance you fetched it from, so a coding agent can drive
**and** debug the workforce with no extra context:

```bash
curl -sS http://localhost:3000/app/api/agent | jq -r .instructions
```

Like `/version` and `/status`, this endpoint honours the optional
`NANO_PR_WEBHOOK_SECRET` guard (`x-hook-secret` header): when that secret is set it
returns `401` without the matching header; unset = open. The source lives in
`docs/agent-guide.md`.

### Configure an agent over MCP

Where your agent supports **MCP**, prefer it over the curl path above. The Urban
runtime serves a Streamable-HTTP MCP endpoint at **`/app/mcp`** for every instance and
projects this app's `openapi.yaml` into tools with **zero MCP code in nwf** — the app
operations (including the operator guide, projected from `GET /app/api/agent` as the
`getAgentInstructions` read tool), a framework-owned engine-debug tool family (process
instances, wait states, variables, incidents), the `urban_*` projection reads, and the
runtime's derived **system brief** as an MCP resource plus an orientation prompt
(ADR 0067, nano-ide#488). Register one server entry per instance and name
it when you drive — tool calls are namespaced per entry, so the wrong-instance mistake
becomes impossible:

```bash
copilot mcp add --transport http workforce-local http://localhost:3000/app/mcp
# guarded instance: add the app secret as a header (never in chat)
copilot mcp add --transport http workforce-lan http://engine.example.com:3000/app/mcp \
  --header "x-hook-secret: $NANO_PR_WEBHOOK_SECRET"
```

When `NANO_PR_WEBHOOK_SECRET` is unset, reads and mutations both work from loopback with
no credential; when it is set, that secret is required as an `x-hook-secret` header on
**both** — read endpoints like `GET /app/api/agent` and `GET /app/api/version` also
return `401` without it. **Operator-only doors stay operator-only** —
delivery-graph **dispatch** (and the stage/dismiss lifecycle) is `x-mcp`-excluded, so the
human clicking Dispatch in the cockpit remains the approval (ADR 0005). MCP is a **third
door**: `GET /app/api/agent` and `GET /app/api/agent/skill` are unchanged for agents
without it. The primary agent bootstrap is the c8ctl one served at `GET /app/api/agent/skill`
(see [`skills/README.md`](skills/README.md)).

The full recipe — multiple instances, Basic-Auth-fronted instances, LAN exposure,
verification and wedged-instance debugging prompts — is the **agent-configuration
runbook**: [`docs/mcp-runbook.md`](docs/mcp-runbook.md).

---

## Architecture & contributing

- **[SPEC.md](SPEC.md)** — the behavioural source of truth for the processes.
- **[AGENTS.md](AGENTS.md)** — the operational guide for anyone (human or AI) making
  changes: engineering principles, the BPMN authoring rules (author the semantic
  model, **generate** the diagram — CI enforces DI freshness), migration policy, and
  the CI gates.

### Dependency updates (Renovate)

First-party `@nanobpm/*` packages (notably `@nanobpm/urban`) are kept current by a
self-hosted [Renovate](https://docs.renovatebot.com/) runner:
[`.github/workflows/renovate.yml`](.github/workflows/renovate.yml) runs on a schedule (and
`workflow_dispatch`), opens update PRs, and — per [`renovate.json`](renovate.json) — merges
non-major `@nanobpm/*` bumps once CI is green while leaving majors for a human.

It requires a repository secret **`RENOVATE_TOKEN`**: a Personal Access Token with `repo` +
`workflow` scope (or a fine-grained PAT with *Contents: read & write*, *Pull requests: read &
write*, *Issues: read & write* — the Dependency Dashboard is a GitHub Issue — and *Workflows:
read & write*, so Renovate can update files under `.github/workflows`). A PAT is
mandatory rather than the built-in `GITHUB_TOKEN` because PRs opened by `GITHUB_TOKEN` do not
trigger `on: pull_request` CI — so the "merge when green" gate would never fire. Set it via
`gh secret set RENOVATE_TOKEN --repo nanobpm/nano-workforce` (or repo → Settings → Secrets →
Actions), then trigger a first run from the Actions tab.

## License

Apache-2.0 — see [LICENSE](LICENSE).
