---
name: triaging-issues
description: Triage a GitHub issue or work item before any implementation pipeline runs. Search open and closed issues and PRs for duplicates, label it only with the repository's existing labels (never invent a label), decide whether to ask for detail or proceed, and ask for reproduction detail well. Use when grooming, labelling, deduplicating, or deciding whether a new issue is ready to work on.
---

# Triaging issues

Triage grounds a work item before agents spend effort on it. The output is one of:
**duplicate** (linked and closed), **needs info** (one clear question asked), or
**ready** (labelled with the repo's own labels, scope stated). Pair this with the
classifier gate, which checks the item before the pipeline starts.

## 1. Read it in full

Read the body and every comment: `gh issue view <n> -R <owner/repo> --json title,body,state,labels,comments`.
Operator comments change scope. Note the expected behaviour, the actual behaviour,
the version or commit, and the acceptance criteria. Note which of these are missing.

## 2. Look for duplicates in open AND closed items

A closed duplicate matters as much as an open one: it may hold the fix, the decision
not to fix, or a regression to reopen.

```sh
gh search issues --repo <owner/repo> --state open   "<key terms>"
gh search issues --repo <owner/repo> --state closed "<key terms>"
gh search prs    --repo <owner/repo> "<key terms>"
```

Search with two or three phrasings: the error text, the component name, and the
user's words. If you find a match:

- **Same problem, open:** comment on the new issue with the full URL of the original
  and close it as a duplicate (`gh issue close <n> -R <owner/repo> --reason "not planned"` after
  linking), or ask the reporter to confirm if you are not sure.
- **Same problem, closed as fixed:** it may be a regression. Link the original, say
  which version fixed it, and ask for the version where it reappeared.
- **Related, not the same:** link it in a comment and continue triage.

## 3. Label with the repository's own vocabulary

**Use only labels that already exist in the repository. Never create or invent a
label**, even one that seems obviously useful. A new label is a taxonomy decision for
the maintainers, and invented labels fragment search and automation.

```sh
gh label list -R <owner/repo> --limit 200
```

Pick from that list. If nothing fits, apply nothing and say so in your triage note;
do not run `gh label create`. Some repos have only GitHub's default labels (`bug`,
`enhancement`, `documentation`, `duplicate`, `question`, `good first issue`,
`help wanted`, `invalid`, `wontfix`). Nano Workforce is one of them today, so its
triage uses that set.

## 4. Ask or proceed

**Proceed** when a competent engineer could start without talking to anyone: the
problem is clear, the expected result is clear, and the acceptance criteria are
stated or obvious from the code.

**Ask** when any of these is true:

- you cannot reproduce it and the report lacks steps, version or logs;
- two reasonable readings would lead to different implementations;
- it needs a product or design decision (a new behaviour, a breaking change, a policy);
- the scope is much larger than the title suggests and should be split.

Do not ask about things you can find yourself in the code, docs, or history. Do not
ask more than you need: one blocking question is better than five.

## 5. Ask for reproduction detail well

Ask for exactly what is missing, in a form the reporter can fill in quickly:

> Thanks for the report. I could not reproduce this on `main` (commit `abc1234`).
> Could you add:
> 1. The version or commit you ran.
> 2. The exact command or request, and its full output.
> 3. What you expected to happen instead.

Say what you already tried so they do not repeat it. Apply the existing `question`
label (or the repo's equivalent) if one exists.

## 6. Leave a triage note

End with a short comment stating the outcome: duplicate of which URL, the question you
asked, or "ready" with the labels applied and a one-line scope. Write it in plain
English (see the `writing-quality` skill).
