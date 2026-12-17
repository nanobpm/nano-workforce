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
| Several issues, one after another | `c8ctl nwf sequence` (stages a graph; you dispatch it) | issue keys |
| Several epics at once | `c8ctl nwf start epic-set` (starts every root now) | issue keys |
| Staged delivery graph | `c8ctl nwf graph compile`, then `c8ctl nwf graph show` | graph digest |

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
