# Deterministic pre-plan sub-issue discovery

Issue: https://github.com/nanobpm/nano-workforce/issues/1954

`plan-fanout.bpmn` runs `discover-sub-issues` (`pr.discover-sub-issues`,
`workers/discover-sub-issues/worker.ts`, logic in `app/subIssueDiscovery.ts`) between
`ensure-base-branch` and the `plan` agent. It unions the epic's native GitHub
`sub_issues` (all pages) with same-repo task-list items (`- [ ] #N`), skips closed
children and pull requests, and turns each open child's `Depends-on:` / `Blocked by`
lines (the shared `parseIssueDependencies` grammar) into `dependsOn` edges between
adopted siblings. The output envelope `DiscoverSubIssuesOut` carries:

- `adoptedTasks` — `RecordPlanTask[]`, one `issue-N` task per open sub-issue;
- `subIssueCount` — every child found, open or closed (0 = not decomposed);
- `subIssueBrief` — prose appended to the planner's `appendPrompt` naming the case.

## `plan.md` prose this makes redundant

For the prompt-slimming follow-up, these parts of `resources/prompts/plan.md`
"Step 0" are now done in code and can be cut to a pointer at `adoptedTasks`:

1. "Detect existing children two ways" — the native `gh api --paginate …/sub_issues`
   recipe, the pagination note and the "ignore an error / empty list" aside.
2. "Task-list references in the body" — the checklist parsing and the same-repo-only
   rule.
3. "For every distinct child issue number `N`" — reading each child with
   `gh issue view`, the per-repo substitution note, and "skip it if it is already
   closed".
4. The per-task construction rules: `id = issue-N`, `title`, the full-scope `prompt`
   with the `Closes #N` instruction.
5. The `dependsOn` paragraph: scanning `Depends-on` / `Depends on` / `Blocked by`
   lines, keeping only adopted siblings and dropping self-references.
6. The three exhaustive cases (open sub-issues / all closed / none): the brief now
   states which one applies.

What stays prompt-side: the rule to keep the task set 1:1 with the sub-issues on a
rejected review, and the permission to refine prompts or add `dependsOn` edges to
address review findings.
