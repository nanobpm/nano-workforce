# Agent skills

Portable agent skills that ship with Nano Workforce. A skill is a `SKILL.md` with
YAML frontmatter (`name`, `description`) that an agent runtime (Copilot CLI, Claude)
loads on demand when its `description` matches the task.

## `nano-workforce` (bootstrap)

A short **bootstrap** that a running instance serves at `GET /app/api/agent/skill`, with its
own spec and API paths rendered in. It has the agent:

1. install `c8ctl` and add a profile that reaches the instance (Basic or OIDC);
2. add the generated extension with operator operations:
   `c8ctl extension add nwf --spec <spec> --base-url <api base> --operator --profile <profile>`,
   and smoke-test it with `c8ctl nwf version`;
3. fetch the driver skill below from the same instance, save it and load it.

The `c8ctl nwf …` commands are generated from the instance's OpenAPI spec, so they always
match the running version. Agent Instructions on the Overview tab gives the copyable prompt.

## `nano-workforce-driver`

The generic driving playbook for `c8ctl nwf …`, served at
`GET /app/api/agent/skill?variant=driver` (`c8ctl nwf guide skill --variant driver`). It
covers conventions, orientation, submitting work, answering escalations, changing and
cancelling runs, when to intervene, and common traps. It holds no machine-specific details.
`test/skills.test.ts` checks that every `c8ctl nwf <command>` it names is generated from
`openapi.yaml`.

### Install

Fetch it from your instance (the bootstrap does this for you) and copy it into your agent's
skills directory, for example `~/.agents/skills/nano-workforce-driver/SKILL.md`
(nano-coder), `~/.copilot/skills/…` or `~/.claude/skills/…`. Copy rather than symlink:
nano-coder skips skill folders whose real path is outside the skills directory.

MCP-first clients can register the instance's `/app/mcp` server instead; see
[`docs/mcp-runbook.md`](../docs/mcp-runbook.md).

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
