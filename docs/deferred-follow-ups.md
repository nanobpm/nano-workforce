# Deferred-from-review follow-ups and the release gate (issue #1359)

Accepting a PR with residual review findings through an **automated** path — the closer-look round
cap (`autoAcceptAfterRounds`) or the closer-look assessor — files a **follow-up issue**. Those
follow-ups are tracked so a release never ships with them unknowingly.

**Manual acceptance and escalation-steward acceptance do not file a follow-up.** When you accept
residual findings that way, file the follow-up issue yourself with the `deferred-from-review` label
and the backlink below — otherwise the release gate has nothing to collect.

## Label and backlink

Every deferred follow-up nwf files carries the label **`deferred-from-review`** (created on demand in
the target repo) and its body starts with:

```
Deferred from <PR URL> at <sha7>

## Finding summary
…
## Why it was deferred
…
```

One helper shapes and files them: `deferredFollowUpBody` / `fileDeferredFollowUp` in
`app/deferredFollowUp.ts`. Any new nwf path that defers findings must use it. A follow-up filed by
hand should follow the same first line and carry the label, so the gate can attribute it.

## Release gate

Before releasing a repo, start its gate — the **Deferred** page's *Check a release* form,
`POST /app/api/actions/start/release-gate {"repo":"owner/repo"}`, or `nwf release gate owner/repo`.
It runs `resources/processes/release-gate.bpmn`:

1. `release.deferred-collect` lists the repo's open `deferred-from-review` issues, refreshes the
   Deferred view, and keeps those whose source PR **merged and whose merge commit is not contained in the latest
   release's tag** (decided by commit ancestry, not publication date; every merged one when the
   repo has never released). The record step fails closed: a missing decision or blank triage
   raises an incident rather than approving. Unmerged sources have not shipped and don't
   count; an issue without the backlink can't be attributed and only shows on the Deferred view.
2. Nothing left → the gate is `clear`.
3. Mode **`approval`** (default) → a **Release approval** task in Tasks lists them. Triage each as
   fixed, waived (with a reason) or carried forward, then approve or block. The decision and triage
   are recorded on the `release_gates` row (`approved` / `blocked`).
4. Mode **`notes`** → no task; the gate is `noted` and its row carries a `## Known limitations`
   section to paste into the release notes.

Configure the mode per repo with `NANO_RELEASE_GATE_MODES` (`owner/repo=notes,owner/other=approval`);
a start request may override it with `"mode"`.

## Deferred view

The **Deferred** page lists open deferred follow-ups per repo with their age and source PR, plus every
release-gate run. Rows are added when nwf files a follow-up and reconciled against GitHub (including
hand-labelled issues, and closing ones no longer open) each time a release gate runs for the repo,
and by the poller every 30 minutes (and on the first poll after a restart) for every repo with open
rows, so a closed or reopened issue shows on the page within about half an hour. That refresh is one
paged list call per repo, paced with the poller's other GitHub stages; a repo whose listing fails keeps
its rows unchanged until the next refresh. When an operator closes a follow-up issue from the
follow-up dispatch loop, its row closes at once; other issues nwf closes or sees closed wait for the
next refresh.
