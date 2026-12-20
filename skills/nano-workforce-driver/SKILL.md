---
name: nano-workforce-driver
description: Drive a running Nano Workforce (nwf) instance with the generated `c8ctl nwf` CLI — orient, submit PRs, features, epics and delivery graphs, answer escalations, change or cancel runs, and decide when to intervene. Use after the nano-workforce bootstrap has added the `nwf` c8ctl extension.
---

# Nano Workforce driver skill

Served by the instance at `__BASE__`. The commands below come from this instance's OpenAPI
spec through the `c8ctl nwf` extension. If they disagree with `c8ctl nwf <command> --help`,
the help wins: it is generated from the running version.

## 1. Setup and conventions

- Output is JSON. Trim it with `--fields a,b`, or one line per item with `--compact`.
  Pipe to `jq` for anything more.
- Preview a side-effecting call with `--dry-run`. Read `--help` before using a command
  for the first time.
- Operator commands (cancel, incident retry, delivery-graph dispatch, acks) only exist
  because the extension was added with `--operator`. Run them only when the user asks.
- Exit codes: `0` is success. Non-zero means the call failed or the server rejected it.
  Read the error body before retrying.
- Never print credentials, and never put them in a command line you show or a file you
  write. The c8ctl profile carries the auth.
- Before every side-effecting call, say which instance (and profile) you are driving.
  Pass `--profile <profile>` when it is not the active one.

## 2. Orient first

```bash
c8ctl nwf version             # app version, git sha, uptime: is the fix live?
c8ctl nwf status              # everything in flight (PRs and delivery-graph runs)
c8ctl nwf escalations list    # open questions waiting for a human
c8ctl nwf incidents list      # engine incidents
c8ctl nwf guide               # the live operator guide
```

The live guide wins on conflict with this skill. Read one section at a time with
`c8ctl nwf guide full --section <id>` (no `--section` gives the table of contents).

Also sweep the engine's open user tasks: an escalation can live in a process nwf does not
list as a PR (for example a feature or epic run). List the engine's open user tasks with c8ctl on the
engine profile (see `c8ctl help`), or open the instance's Tasks page.

## 3. Submit work

| Work | Command | Key |
|---|---|---|
| Implement one issue (feature) | `c8ctl nwf start feature` | `owner/repo#N` (issue) |
| Converge an existing PR | `c8ctl nwf start pr` | `owner/repo#N` (PR) |
| Epic: plan, fan out, converge | `c8ctl nwf start epic` | `owner/repo#N` (issue) |
| Several issues, one after another or all in parallel, optionally behind gates | `c8ctl nwf sequence` (stages a graph; the operator dispatches it) | issue keys |
| Issues in one repo with explicit dependencies (a DAG) | `c8ctl nwf graph plan`, then `c8ctl nwf graph stage-intent` | intent name |
| Several epics at once | `c8ctl nwf start epic-set` (starts every root now) | issue keys |
| Anything else (humans, probes, several repos): a raw delivery graph | `c8ctl nwf graph compile`, then `c8ctl nwf graph show` | graph digest |

These two are not interchangeable. `c8ctl nwf sequence` stages a sequential delivery graph:
nothing runs until the operator dispatches it, and each issue waits for the previous one to
merge. `c8ctl nwf start epic-set` starts every root epic immediately; an epic without `deps`
runs in parallel with the others. Use `epic-set` only for epics that may run together, and
give `deps` for any that must wait.

Useful flags (check `--help` for the exact names on each command):

- `customInstructions`: extra guidance appended to the agent prompt.
- `autoResolveEscalations`: only when the user asks for it. It lets the escalation steward
  answer questions without a human.
- `blockedOn`: hold a run until another lands.
- `maxRounds`: cap the review rounds.

Submissions are idempotent on the `owner/repo#N` key while the run is active: submitting
the same key again does not start a second run. A delivery graph is staged, never started:
dispatching it (`c8ctl nwf graph dispatch`) is the operator's call, after they have inspected the
staged graph with `c8ctl nwf graph show`. (`c8ctl nwf graph preview` renders a serialized
graph you pass in, not a staged digest.) List staged graphs with `c8ctl nwf graph staged`.

### Plan and stage an issue DAG

Use this when the user names dependencies between issues in one repository ("1555 needs 1552,
1553 and 1554"). Stage ONE graph. Never start the issues one by one with `c8ctl nwf start feature`
instead: that loses the merge gates and duplicates work when the graph is dispatched later.

The intent is `{ name, repository, baseBranch, issues[] }`. An entry is a bare issue number (an
independent root) or `{ issue, id?, after? }`, where `after` lists issue numbers or `id` aliases
whose PRs must ALL merge first. Array order means nothing; write every dependency explicitly. The
live guide (section `delivery-graphs`, §9.7) has a tested 12-issue example.

1. **Check for existing work.** `c8ctl nwf status` and `c8ctl nwf graph staged`. Nothing adopts
   in-flight work yet: every issue in a staged graph starts from scratch. If an issue is already
   running or merged, ask the user before including it. If the same graph is already staged, hand
   over that digest instead of staging again.
2. **Preview.** `c8ctl nwf graph plan --body @intent.json` stores nothing. Check `roots`, `leaves`,
   each issue's `after`, `depthGroups` and `longestChain` against the request, and tell the user the
   `sideEffects` (an agent run and a `converge-merge` per issue).
3. **Correct.** A rejected intent returns `errors.items[]` with a `code`, the input `path`, the
   `issue` and a `hint`. Fix that path and run `graph plan` again. Never stage an intent that did not
   plan cleanly.
4. **Stage.** `c8ctl nwf graph stage-intent --body @intent.json` returns `digest`, `reviewUrl` and
   the same `plan`. Staging the same intent again returns the same digest.
5. **Hand off.** Give the user the `digest` and `reviewUrl` (or `c8ctl nwf graph show <digest>`).
   Stop: dispatch is the operator's action in the cockpit.

## 4. Answer escalations

Read the question and findings first (`c8ctl nwf escalations list`), then answer with
`c8ctl nwf escalations answer` and the variables that kind expects:

| Kind (`elementId`) | `variables` |
|---|---|
| PR review loop (`wait-answer`), merge loop (`wait-merge-answer`) | `{ "answer": "…" }` |
| Implementation task (`feature-escalation`) | `{ "resolution": "answer", "answer": "…" }` or `{ "resolution": "abandon" }` |
| Plan review (`plan-review-decision`) | `{ "directive": "revise", "notes": "…" }` or `{ "directive": "proceed" }` |
| Trial merge (`trial-merge-decision`) | `{ "action": "proceed" \| "rebase" \| "abandon", "notes": "…" }` |

Give the smallest answer that unblocks the run. Surface design and product decisions to the
user; don't answer them yourself.

**Retrying a blocked feature.** Answering a blocked feature can end that run instead of
restarting the work. To retry it:

1. Find the work-in-progress ref: the agent's `feat/<task>` branch or draft PR.
2. Comment on the issue with what changes this time and why.
3. Answer the escalation, then acknowledge the finished run with `c8ctl nwf ack done`.
4. Submit the feature again with `c8ctl nwf start feature`, and put the guidance in
   `customInstructions` so the new agent starts from the WIP ref.

## 5. Change, cancel and inspect

- **Change settings in place.** To change a running run (for example `autoMerge` on a
  feature before its PR handoff), set the run's engine variables on the engine profile
  rather than cancel and resubmit. Read them first, and check the result afterwards: a
  successful write alone does not prove the setting took effect. Not every setting is an
  engine variable. An active PR convergence loop no longer reads `autoMerge`; set
  `convergeOnly` on the loop instance instead. `autoResolveEscalations` is durable app
  state: the escalation steward reads `auto_resolve_escalations` from the run's app row, so
  changing an engine variable does nothing. Use the app route the live guide documents.
- **Read one run:** `c8ctl nwf show` (by key) gives its status and process instance keys.
  `c8ctl nwf wait` blocks until a run reaches a state.
- **History and lineage:** `c8ctl nwf prs history` and `c8ctl nwf lineage`.
- **Cancel only through nwf:** `c8ctl nwf cancel` for a run (use the run's own process key
  from `show`, not an escalation task's), or `c8ctl nwf cancel-pr` for a PR loop. Cancelling
  in the engine directly leaves nwf's records out of step.
- **Incidents:** read `c8ctl nwf incidents list`, fix the cause, then
  `c8ctl nwf incidents retry`.

## 6. When to intervene

- Let the loops merge. Don't merge a PR by hand while nwf is driving it.
- Re-request a review only when the loop is waiting on a reviewer that will not act by
  itself (for example after you pushed a fix by hand).
- A DIRTY (conflicting) PR: let the merge loop's rebase run first. If it escalates, answer
  with how to resolve the conflict, or rebase on the branch yourself and say so.
- Never merge blind on a "Needs a closer look" finding. Read it, and ask the user if it is a
  judgement call.
- In every report, give full URLs for PRs, issues, commits and runs, not short refs.

## 7. Traps

- **Stale spec.** After an nwf upgrade, a new command or flag is missing until you run
  `c8ctl extension update nwf`. `c8ctl extension list` tells you when it is stale.
- **A failed submit may have been applied.** A timeout or 5xx on a start command does not
  mean nothing happened. Check `c8ctl nwf status` (or `c8ctl nwf show`) before submitting
  again.
- **Lockouts.** An instance behind a Basic-auth gateway may ban your address after repeated
  failed logins. If you get a `401`, stop and fix the profile; don't loop unauthenticated
  requests.

## 8. Hot-reload a worker host

Move a worker host's supervisor onto new code without losing jobs in progress. The plugin
README has the mechanics:
[hot code reload](https://github.com/jwulf/c8ctl-plugin-nano#hot-code-reload-supervisor-reload--workforce-reload)
and [rolling daemon upgrade](https://github.com/jwulf/c8ctl-plugin-nano#rolling-daemon-hot-upgrade-supervisor-upgrade).
Run these on `<host>`:

1. **Update the harness on disk.** Update the agent binary (for example nano-coder) with the
   host's own package manager, then run `c8ctl nano update` for the plugin. A newly published
   plugin version can take a while to reach the npm registry; `c8ctl nano update --check` shows
   the installed and latest versions.
2. **Upgrade the daemon:** `c8ctl nano supervisor upgrade`. A successor daemon adopts the
   running workers; no worker is signalled.
   - If `c8ctl nano supervisor status` already shows the new version, skip this step.
   - If it **refuses** because the installed service predates upgrade handover, run
     `c8ctl nano supervisor install` while the workers are idle, then upgrade.
   - If it reports **"successor daemon died"**, check the old daemon is still alive
     (`c8ctl nano supervisor status`). A common cause is a shell whose `TMPDIR` differs from
     the daemon's, so the control socket (`c8ctl-nano-sup-*.sock` under `$TMPDIR`) isn't
     found. Rerun from a shell with the daemon's environment.
3. **Roll the workers:** `c8ctl nano supervisor reload`. It is surge-then-drain: a new-code
   replacement starts first, then the old worker finishes its in-flight job and exits. The
   command blocks until the longest job finishes, which can take hours. Detaching (Ctrl-C or
   a client timeout) is safe: the roll continues in the daemon. Don't hold a turn open on it;
   start it and check later.
4. **Verify:** `c8ctl nano supervisor status`. The daemon `version:` should be the new one.
   A `reload: rolling N/M adopted` line means the roll is still in progress, and
   `retiring: … finishing job <key>` lines are old workers draining, not stuck. Never restart
   the daemon while a reload is rolling.
5. **Never use these to adopt new code on a busy host:** `supervisor restart` (it
   force-kills), `supervisor stop` (it drains but clears the worker list), or killing
   processes directly.
6. **Several hosts:** run the steps on each host in parallel; each roll is independent.
   Report per host: the agent binary version, the plugin and daemon version, and the reload
   progress.
