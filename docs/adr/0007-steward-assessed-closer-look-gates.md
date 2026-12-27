# ADR 0007 — Steward-assessed "Needs a closer look" gates

- Status: accepted
- Date: 2026-12-17
- Issue: https://github.com/nanobpm/nano-workforce/issues/1358
- Amends: issue https://github.com/nanobpm/nano-workforce/issues/1037 (closer-look gates are
  human-only) and refines nano-bpm ADR 0046 (agent-as-worker) for this one gate.

> Platform-wide ADRs live in `nanobpm/nano-bpm/docs/adr` (referenced by number + repo).

## Context

Issue #1037 made a head-current Copilot "Needs a closer look" verdict a human-only assessment: no
agent, steward or adjudication replay could answer it. On a production engine about 70% of human tasks in a day
were this gate, the same PR re-escalated on every new head, and most answers were mechanical: accept
with a follow-up issue, or send back with a concrete fix.

## Decision

On work that opted in to the escalation steward (`autoResolveEscalations`), the steward may assess
closer-look gates. `app/closerLookSteward.ts` holds the single policy:

1. The agent reads the verdict, the diff, unpublished findings and CI. It either accepts (filing a
   follow-up issue per residual finding) or sends back with concrete instructions and a test.
2. It abstains, and the host forces abstention, when the finding touches security, credentials,
   secrets or auth; data loss; a breaking API or wire change; or a design or scope question.
3. Per-PR round cap `NANO_CLOSER_LOOK_MAX_ROUNDS` (default 3, `maxRounds`). The steward assesses
   rounds `1 … maxRounds` normally. Round `maxRounds + 1` (the cap is reached) accepts with deferred
   follow-ups by default, unless an abstain rule applies. Any later re-escalation trips the loop
   guard (abstain). The generic two-resolution loop guard does not apply to closer-look gates.
4. Every assessment is a row in `escalation_auto_resolutions` (the Auto-resolutions view).
5. Attribution, amending ADR 0046's "agent answers are never human decisions" for this gate:
   - The accept comment `nano-assessment: accept <sha7> — reason` is posted by the host with the
     `<!-- nano-agent -->` attribution and the `<!-- nano-steward-assessment task=<key> -->` marker,
     only after every host guard passed and immediately before the completion.
   - The marker is agent-controlled text, so it is never proof on its own. An agent-attributed
     acceptance counts only when the task it names is a steward-claimed closer-look gate of that PR
     and head with an unreverted steward `accept` completion in `task_completions`. It is reported
     as `escalation-steward` and is never resumed by the poller as a human decision.
   - The completer (`completeEscalationAsAgent`) refuses an automated closer-look answer unless the
     steward record step asserts it (`stewardAssessment` with an `escalation-steward:` agent id). The
     merge backstop honours the steward's verified answer as it does a human's.

Work that did not opt in is unchanged: the gate stays human-only.

## Consequences

Opted-in fleets stop parking on mechanical closer-look verdicts. Every steward decision stays
reviewable after the fact. Sensitive categories still reach a human.
