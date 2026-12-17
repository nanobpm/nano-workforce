# Agent skills

Portable agent skills that ship with Nano Workforce. A skill is a `SKILL.md` with
YAML frontmatter (`name`, `description`) that an agent runtime (Copilot CLI, Claude)
loads on demand when its `description` matches the task.

## `nano-workforce`

A **thin bootstrap** that teaches any agent to operate a running Nano Workforce
instance. Where the client supports **MCP**, it registers the instance's `/app/mcp`
server (its tools appear automatically, including the operator guide as the
`getAgentInstructions` tool — ADR 0067); where
it does not, it resolves the instance base URL and fetches the instance's *live*
operator guide (`GET /app/api/agent`), then follows it. Either way it deliberately holds
no endpoint detail of its own — the live, version-matched surface is the source of truth.
See [`docs/mcp-runbook.md`](../docs/mcp-runbook.md) for the MCP server-entry recipes.

### Install

Copy or symlink the skill into your agent's skills directory. For Copilot CLI:

```bash
# symlink so it tracks this repo
ln -s "$(pwd)/skills/nano-workforce" ~/.copilot/skills/nano-workforce
# …or copy it
cp -r skills/nano-workforce ~/.copilot/skills/nano-workforce
```

Then, from an agent session against your instance:

```
Load the nano-workforce skill and drive my workforce.
```

Set `NANO_WORKFORCE_URL` (and `NANO_PR_WEBHOOK_SECRET`, if your instance guards the
agent endpoints) so the bootstrap can reach your instance without prompting.

### Multiple instances

If you run more than one instance (a local copy, one on the LAN, a tunnel when
you're off-LAN), register them by name so the skill can offer a choice and probe
which is live. Set `NANO_WORKFORCE_INSTANCES`, or write
`~/.config/nano-workforce/instances.json`:

```json
{
  "local":  "http://localhost:3000/app/api",
  "lan": "http://engine.example.com:3000/app/api",
  "remote": "https://<subdomain>.ngrok.app/app/api"
}
```

Then just say *"drive lan"* — or let the skill probe reachability and ask which
to use (off the LAN, `engine.example.com` won't resolve, so it steers you to `remote`).

## `nano-workforce-http`

An **HTTP-only** operator skill for agents with no MCP client (for example nano-coder), or
for when the MCP gateway is unreliable. It does the same bootstrap with `curl`:

1. Resolve and name the instance, using the same `NANO_WORKFORCE_INSTANCES` /
   `instances.json` / `NANO_WORKFORCE_URL` lookup as above.
2. Authenticate. A Basic-Auth front door (for example over a VPN or overlay network) uses
   `NANO_WORKFORCE_NETRC`, a netrc file; a shared secret uses `NANO_PR_WEBHOOK_SECRET`.
3. Fetch the live guide (`GET /app/api/agent`).

It also has a short quick reference and the traps the guide doesn't cover:
- off-host, the engine base is `<origin>/v2`;
- routes (including cancel, `POST $BASE/actions/cancel`) are taken from the live guide, not restated;
- to change a running job's settings, set its engine variables instead of cancelling and
  resubmitting (#904): `autoMerge` on a feature before PR handoff, `convergeOnly` on an active
  PR loop; `autoResolveEscalations` is a durable app flag, not an engine variable.

### Install (nano-coder)

nano-coder loads user skills from `~/.agents/skills`. Copy the skill there. A symlink
won't work, because nano-coder skips skill folders whose real path is outside the skills
directory. Re-copy after you pull:

```bash
mkdir -p ~/.agents/skills && cp -R skills/nano-workforce-http ~/.agents/skills/
```

For Copilot CLI or Claude, use `~/.copilot/skills` or `~/.claude/skills` instead.

## `writing-quality`

Plain-English rules for the text humans read: PR descriptions, commit bodies, escalation
questions, review replies and issue comments. It lists AI tells to avoid, plain
alternatives, and a short recipe per surface. Agents load it on demand when its
`description` matches the task; to make a run use it, name it in the run's prompt or
`appendPrompt` (for example "Load the writing-quality skill before writing the PR
description").

## `triaging-issues`

Grounds a work item before the pipeline runs: dedupe against open **and** closed issues
and PRs, label only with the repository's existing labels (never invent one), decide
whether to ask or proceed, and ask for reproduction detail well. It pairs with the
classifier gate. Load it the same way, by naming it in the prompt or `appendPrompt`.

Install either skill like the others, for example
`cp -R skills/writing-quality skills/triaging-issues ~/.agents/skills/`.
