# Review guide for nano-workforce

This is the one review guide for this repo. Copilot reads it natively, and every
nano-workforce reviewer (adversarial review, closer-look assessment, review-round
triage) loads it too. Keep it under 40 lines.

## What failure means here — always Important
- A PR or run that wedges: a durable wait with no bound, a status no poll pass scans.
- A false merge or false convergence: merging with an open blocker, closing an issue whose scope is undelivered.
- Lost or duplicated work: a migration that cannot re-run, a non-idempotent worker, a race between runs.
- A fail-open guard: a parser, gate or classifier that lets an unknown shape through.
- Internal infrastructure (host names, IPs, private URLs) in a public artefact.

## How to report a finding
- Every behaviour claim needs `file:line` evidence and a concrete failing input or scenario.
- If the bug is one instance of a pattern, say so and name the pattern, so the whole class gets fixed.
- Start a style or naming comment with `Nit:`.

## Skip — CI already enforces these
- `biome check` (lint, formatting, the ban-`as` gate), `tsc --noEmit`, `urban check`.
- `layout:check` (BPMN diagrams), `check:prompts`, `check:agent-definitions`, `check:migrations`, `check:contracts`, `sync:nav:check`.
- The `node --test` suite, DCO sign-off and the PR title lint.
- Generated files (`nano-generated/`, `<bpmndi:…>` diagram blocks) and lockfiles (`package-lock.json`).

## Nits
- Style and naming are nits: at most 5 per review, and only on the first review of a PR.
- Nits beyond that cap are declined with a pointer to this guide.

## Re-review
- Review only the delta since your last review.
- Don't re-raise a point already resolved, or declined with a rationale. A re-raised declined point is declined again with a pointer to this guide.
