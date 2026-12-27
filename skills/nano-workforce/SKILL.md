---
name: nano-workforce
description: Bootstrap an agent to drive a running Nano Workforce instance from the c8ctl CLI — install c8ctl, add a profile for the instance, add the generated `c8ctl nwf` extension from the instance's OpenAPI spec, then install and load the instance's driver skill. Use when the user asks to connect to, operate, drive or debug their Nano Workforce.
---

# Nano Workforce bootstrap skill

Nano Workforce (nwf) drives pull requests to review convergence and merges them, takes
issues through plan → implement → converge across a fleet of coding agents, and runs
delivery graphs, including dependency-aware issue graphs you plan and stage for an operator to
dispatch (`c8ctl nwf graph plan`, `c8ctl nwf graph stage-intent`). You drive it through a CLI that `c8ctl` generates from **this instance's
OpenAPI spec**, so the commands always match the running version.

This skill was served by the instance at:

- **nwf control API:** `__BASE__`
- **OpenAPI spec:** `__SPEC_URL__`

Every step below is idempotent. Never print credentials, and never write them into a file
you create. Say which instance you are setting up before each side-effecting command.

## 1. Install c8ctl and add a profile

```bash
c8ctl --version || npm i -g @camunda8/cli   # needs Node 18+
c8ctl list profiles
```

You need a c8ctl profile that can reach the nwf API above, using the auth that front door
needs (Basic or OIDC). Ask the user for the credentials if no profile fits. Let them type
secrets into `c8ctl add profile` themselves; don't echo them back. See
`c8ctl add profile --help`.

**Shared-secret instances.** If the instance sets `NANO_PR_WEBHOOK_SECRET`, every nwf call
(reads too, including `version` and `guide skill`) must also send it as an `x-hook-secret`
header; Basic or OIDC auth alone gets a `401`. Only use the c8ctl path if your c8ctl can send
that header for the extension (check `c8ctl extension add --help`). Otherwise connect over
MCP instead, at `__MCP_URL__`, with the header in the server entry:

```json
{ "type": "http", "url": "__MCP_URL__", "headers": { "x-hook-secret": "$NANO_PR_WEBHOOK_SECRET" } }
```

Ask the user for the secret; never print it.

**Don't assume nwf shares the engine profile's host.** Check where nwf is served:

- **Under the engine's console** (the API base contains `/console/app-view/<App>/app/api`):
  the engine's profile already carries the right host and auth. Use the root-relative
  paths in step 2a.
- **Standalone** (for example its own `:3000` port) or behind its own auth: use a profile
  whose host and auth reach nwf itself, and the absolute URLs in step 2b.

For a relative extension, c8ctl resolves the profile as `--profile`, then the active
profile, then the profile active when you added it. Pass `--profile` whenever you are not
using the active one.

<!-- TODO(https://github.com/camunda/c8ctl/issues/1422): once c8ctl supports per-profile
extension endpoints and auth, write the profile's `extensions.nwf` entry here instead. -->

## 2. Add the nwf extension, with operator operations

2a. nwf served under the engine profile's host (root-relative paths):

```bash
c8ctl extension add nwf --spec __SPEC_PATH__ \
  --base-url __API_PATH__ --operator --profile <profile>
```

2b. nwf standalone or behind its own auth (absolute URLs):

```bash
c8ctl extension add nwf --spec __SPEC_URL__ \
  --base-url __BASE__ --operator --profile <profile>
```

Smoke-test it, then keep it fresh:

```bash
c8ctl nwf version --profile <profile>   # prints the running version as JSON
c8ctl extension list                     # reports nwf as stale after an nwf update?
c8ctl extension update nwf               # …then refresh the cached spec
```

## 3. Install and load the driver skill

Fetch this instance's driver skill and save it as a skill in your agent's skills directory,
then load it and follow it:

```bash
c8ctl nwf guide skill --variant driver --profile <profile> | jq -r .skill > SKILL.md
```

(Without the extension: `GET __BASE__/agent/skill?variant=driver`, the `skill` field.)

Save it as `nano-workforce-driver/SKILL.md` under your runtime's skills directory, for
example `~/.agents/skills/`, `~/.copilot/skills/` or `~/.claude/skills/`. Copy the file;
don't symlink it. Re-fetch it after an nwf upgrade.

## Alternative: MCP

An MCP-first client can instead register the instance's MCP server at
`__MCP_URL__` (Streamable HTTP). Its tools are the same operations. See the
instance's "Connect over MCP" page.
