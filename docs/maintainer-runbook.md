# Maintainer runbook

Operator procedures moved out of AGENTS.md (issue #1949).

## Moving or recovering an install

Backing up the app database, restoring it on another machine and running one app per engine are covered in
[recovery.md](recovery.md).

## Healing an install wedged by a renamed migration

If a live node fails to boot with `migration "NNN_…sql" failed and was rolled
back … duplicate column` because a migration was renamed *before* the immutability
gate existed (e.g. `043_user_tasks_subject_title.sql` → `046_…`, issue #357),
reconcile its ledger — this makes **no schema change**, only aliases the old
ledger row to the new filename, and is safe to re-run:

```bash
npm run heal:migrations -- /path/to/the/app.sqlite   # then restart the node
```

The known renames live in `RENAMED_MIGRATIONS` (`app/migrationHeal.ts`), the
single source of truth the heal script and its tests share. This list only heals
the pre-gate past — the immutability gate above prevents any new entry from ever
being needed.

## Releases bypass the ruleset via a dedicated App

The ruleset that protects `main` would also reject the **release** automation:
`semantic-release` (`@semantic-release/git`) pushes the `chore(release): X
[skip ci]` version/CHANGELOG commit and tags **directly** to `main`, which the
`pull_request` / `merge_queue` / `required_status_checks` rules forbid.

To allow that push, the `main` ruleset lists a **dedicated release GitHub App** as
an `Integration` **bypass actor** (`bypass_mode: always`). The bypass is granted to
the App, not to a particular push: anything holding an App token may bypass every
rule on `main`. Its intended use is only the release push, so the App's credentials
are used solely by the `Release` workflow. The `Release` workflow mints a short-lived token for
that App (`actions/create-github-app-token`) and hands it to `semantic-release`;
the job's own `GITHUB_TOKEN` is scoped to `contents: read` + `id-token: write`
(OIDC npm publish) and is **not** a bypass actor.

> ⚠️ **Coupling:** the default `GITHUB_TOKEN` cannot be a repo-level ruleset
> bypass actor, so the release depends on the App bypass actor staying in the
> ruleset. **Whenever you edit the `main` ruleset, keep the release App in
> `bypass_actors`** — dropping it wedges every release (GH013 on the push).

