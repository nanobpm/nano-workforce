---
name: nano-workforce-http
description: Operate a running Nano Workforce instance over plain HTTP with curl, with no MCP needed. Covers submitting PRs, features and epics, checking status, answering escalations, changing or cancelling running jobs, and debugging stuck instances. Use it when the user asks to drive, submit work to, or debug their Nano Workforce and the agent has no MCP client (nano-coder) or the MCP gateway is unreliable.
---

# Nano Workforce over HTTP

Nano Workforce (nwf) runs PRs to review convergence and merges them. It can also take an
issue and plan, implement and converge it across a fleet of coding agents. Every running
instance describes itself. **Its live operator guide is the playbook. This skill only gets
you there safely and covers the traps the guide leaves out.** If this skill and the live
guide disagree, the guide wins.

Everything here is `curl` against the app's HTTP API. No MCP.

## 1. Choose the instance, and always name it

Every action has side effects, so never default silently to a URL. Look for candidates in
this order:

1. Whatever the user names ("drive lan").
2. `$NANO_WORKFORCE_INSTANCES` or `~/.config/nano-workforce/instances.json`. Each is a JSON
   map of `name → app API base`, for example
   `{"lan": "https://engine.example.com/console/app-view/Workforce/app/api"}`.
3. `$NANO_WORKFORCE_URL`. Append `/app/api` if it is a bare origin.
4. `http://localhost:3000/app/api`.

Probe each candidate with `GET $BASE/version`. If exactly one answers, say which one you
are about to drive. If several answer, ask the user which to use.

**The localhost fallback needs explicit confirmation.** Candidate 4 is a guess: whatever
happens to listen on port 3000 may be a dev or test instance, not the one the user means.
If the instance was found **only** through `http://localhost:3000/app/api`, you may read
from it (version, guide, status, escalations), but before any side-effecting call (submit,
answer an escalation, change settings, cancel) show the user its `/version` output and get
an explicit "yes, drive this one". Don't treat silence or an earlier general go-ahead as
confirmation.

## 2. Authenticate

Use one `curl` wrapper for every request. Call it `C`. It is a shell function, not a string,
so a netrc path or secret containing spaces stays one argument:

```bash
C() {
  local a=(-sS --max-time 30)
  # Instance behind HTTP Basic Auth (e.g. a VPN or overlay network plus a same-host reverse proxy): use a netrc file.
  [ -n "$NANO_WORKFORCE_NETRC" ] && a+=(--netrc-file "$NANO_WORKFORCE_NETRC")
  # Instance guarded by a shared secret: send it on reads AND mutations.
  [ -n "$NANO_PR_WEBHOOK_SECRET" ] && a+=(-H "x-hook-secret: $NANO_PR_WEBHOOK_SECRET")
  curl "${a[@]}" "$@"
}
```

Never print, echo or save credentials or the netrc file. A `401` means the auth is missing
or wrong. Ask the user; don't guess.

## 3. Fetch the live guide, then orient

Fetch the guide at the start of every session and read all of it:

```bash
C "$BASE/agent" | jq -r .instructions > /tmp/nwf-guide.md
C "$BASE/agent/skill"        # canonical served skill: routes + payloads
C "$BASE/version" | jq '{version, uptimeSeconds}'
C "$BASE/status"  | jq        # active PRs + delivery runs (NOT feature/plan roots)
C "$BASE/escalations" | jq    # every open escalation with full context
```

Check `/status` before you submit anything or try to unstick anything. It lists active PRs
and delivery runs only; it omits feature and plan root instances. Before treating a feature or
plan as inactive, search the engine for its instance by `featureKey` / `planKey` (the
variable search below, filtered on `{"name":"featureKey","value":"\"<key>\""}`).

## 4. Routes come from the live guide

Take every route and payload (submit, answer an escalation, cancel) from the guide you just
fetched, or from the canonical served skill at `$BASE/agent/skill`. This skill does not
restate them, so it cannot drift from them. Cancel only through the app's
`POST $BASE/actions/cancel` (last resort), never a raw engine cancel, so the app's records
stay consistent.

## 5. Traps the guide doesn't cover

- **The engine base.** The guide's `engineBase` is often `http://localhost:8080`, which only
  works on the instance's own host. Off-host, the engine REST API is usually served at the
  instance's origin (the `/v2/...` paths below are appended to it) behind the same front door
  and auth. Set it explicitly, **without** a trailing `/v2`:

  ```bash
  ENGINE="${BASE%%/console/*}"; ENGINE="${ENGINE%/app/api}"   # origin only, no /v2
  C -X POST "$ENGINE/v2/variables/search" -H content-type:application/json \
    -d '{"filter":{"processInstanceKey":"<key>"}}'
  ```
- **Change a running job's settings in place. Do not cancel and resubmit.** Some settings
  are engine variables on the job's process instance, and which one matters depends on the
  stage. For a feature **before its PR handoff**, `autoMerge` on the feature instance is read
  when the PR loop is seeded:

  ```bash
  C -X PUT "$ENGINE/v2/element-instances/<featureProcessKey>/variables" \
    -H content-type:application/json \
    -d '{"variables":{"autoMerge":true},"local":false}'   # 204
  ```

  An **active PR convergence loop** no longer reads `autoMerge`; set `convergeOnly` on the
  convergence-loop instance instead. `autoResolveEscalations` is **not** an engine-only
  setting: the escalation steward reads the durable `auto_resolve_escalations` flag on the
  app's row, so a variable PUT changes nothing; use the app route from the live guide.
  Check the result with the variable search above; a `204` alone does not prove the setting
  took effect.
- **Escalation auto-resolve opt-in, by run type.** The steward only serves escalations of
  work whose subject row carries `auto_resolve_escalations = 1`. Opt in at submit time with
  `autoResolveEscalations: true`. Only two paths are widen-only (off → on, never narrowed):
  re-submitting an **active** PR loop, and an epic's batch-admission staging. Every other
  submit behaves differently: a fresh PR run, and a re-admitted (completed or cancelled)
  feature or epic, **replaces** the flag with the new submit's value, so omitting the option
  disables the steward. Re-submitting an **active** feature or single epic returns
  `alreadyRunning` and leaves the flag unchanged, so a retry cannot opt an active epic in.

  | Run type | How it opts in | What inherits it |
  | --- | --- | --- |
  | PR (convergence loop) | `autoResolveEscalations` on the PR submit; a fresh run replaces the flag, re-submitting an active loop with `true` widens it | the merge → convergence handoff keeps the PR row's flag |
  | Feature | `autoResolveEscalations` on the feature submit; an active re-submit changes nothing, re-admission replaces the flag with the new value | the feature's converged PR (enrolled with the run's flag) |
  | Epic (plan fan-out) | `autoResolveEscalations` on the epic submit; an active single-epic re-submit changes nothing, re-admission replaces the flag, only batch-admission staging widens it | every slice PR and escalations inside its child cells |
  | Delivery graph | the dispatch option in the cockpit (the operator's decision) | its escalation and generic human tasks, plus PRs its convergence connectors submit (they pass the delivery run's flag to the PR submit); `delivery-human-publish` / `delivery-human-ack` are never auto-answered |

- **Submitting is idempotent only while the run is active** on the PR, feature or plan key:
  re-POSTing then refreshes the existing job, and `alreadyRunning: true` is not an error. A
  completed or cancelled feature/plan is deliberately re-admitted, so re-POSTing it dispatches
  new work. To change a running job's settings, use the variables, not a re-POST.

## Principles

- **Name the instance** before any side-effecting call.
- **Preview before bulk actions.** Show the user the plan first. Dispatching a delivery
  graph is the operator's decision in the cockpit, not something you do.
- **Escalations are for humans.** Bring design and product questions to the user with
  options. Don't answer them silently unless the user opted that work into
  `autoResolveEscalations`.
- **Discover, don't declare.** Re-read the live guide each session rather than relying on a
  copy you remember.
