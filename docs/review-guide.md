# The per-repo review guide (`.github/copilot-instructions.md`)

Issue: https://github.com/nanobpm/nano-workforce/issues/1948

Every repo nano-workforce drives should carry ONE short review guide at
`.github/copilot-instructions.md`. Copilot reads that file natively, and every
nano-workforce reviewer loads it too:

- `resources/prompts/adversarial-review.md` (the local pass before Copilot),
- `resources/prompts/closer-look-assess.md` (the "Needs a closer look" assessor),
- `resources/prompts/review-round.md` (the review-round triage).

Each of those prompts carries the same `<!-- review-guide:begin -->` block, derived
from `REVIEW_GUIDE_PROMPT_BLOCK` in `app/reviewGuide.ts`; `app/reviewGuide.test.ts`
fails if a prompt drifts from it. The prompts keep only the nano-workforce protocol;
the policy lives in the repo's guide, owned by the repo.

## Caps the review-round triage enforces

- A nit beyond the cap (5 per review, first review only), or a point re-raised after
  it was resolved or declined with a rationale, is declined in-thread with a line that
  starts `nano-review-guide: <rationale>` plus the closing disposition marker, and the
  thread is resolved.
- Such a decline is not routed to a human as a dispute (`isContestingReply`,
  `app/convergedThreads.ts`), auto-resolves like a fix, and is not a churn finding
  (`app/roundChurn.ts`). So it never blocks convergence.

## Metrics

`GET /app/api/prs/history?prKey=<owner/repo#n>` returns `roundsToConverge`; add
`reviewMetrics=true` for findings per reviewed head split nit vs. fix and the nit
share. A finding is a nit when its first line starts `Nit:`, which the guide asks
reviewers to use. The metrics reuse the review-comment read the churn guard already
makes; there is no separate store.

## Template

Copy this into `.github/copilot-instructions.md` and fill in the repo-specific parts.
Keep it under 40 lines. nano-workforce's own guide is a worked example.

```markdown
# Review guide for <repo>

This is the one review guide for this repo. Copilot and every nano-workforce reviewer read it.

## What failure means here — always Important
- <the repo's failure modes: data loss, a wedged process, a fail-open guard, a broken public contract, …>

## How to report a finding
- Every behaviour claim needs `file:line` evidence and a concrete failing input or scenario.
- If the bug is one instance of a pattern, say so and name the pattern, so the whole class gets fixed.
- Start a style or naming comment with `Nit:`.

## Skip — CI already enforces these
- <list every CI gate and linter>
- Generated files (<paths>) and lockfiles.

## Nits
- Style and naming are nits: at most 5 per review, and only on the first review of a PR.
- Nits beyond that cap are declined with a pointer to this guide.

## Re-review
- Review only the delta since your last review.
- Don't re-raise a point already resolved, or declined with a rationale.
```
