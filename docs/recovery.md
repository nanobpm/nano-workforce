# Recovering the app on another machine

The app and the engine keep separate state. The engine holds the process instances: which runs exist, where
each one is waiting, and the open user tasks. The app's SQLite database holds the rest: PR and epic rows,
questions and answers, history. This page covers losing the **app** machine while the engine keeps running.

Failover is manual. There is no standby, and nothing starts a second app for you.

## Back up

```sh
npm run backup -- /backups/nano-workforce.db
```

- It is safe while the app runs, and includes writes that are still in the WAL. Copying `app.db` with `cp`
  is **not** safe.
- The copy is written to a temporary file, checked, and only then renamed. If a backup fails, the previous
  one stays in place and the command exits non-zero.
- Taking a backup needs Node 22.16 or later (23.8 or later on Node 23). Running the app and restoring do not.
- It backs up the database in `NANO_APP_DB_URL` (default `file:./app.db`). Run it in the app's directory with
  the app's environment.

Run it on a schedule and copy the file to **another machine**. For example, with cron:

```cron
*/15 * * * * cd /srv/nano-workforce && npm run --silent backup -- /backups/nano-workforce.db
```

The time between backups is how much app-only data you can lose. A backup holds everything the database
does, including capability tokens, so protect it like the database itself.

Keep the app's environment (tokens, `NANO_WORKFORCE_BASE_URL`, limits) somewhere safe as well. It is not in
the backup.

## Recover

1. **Stop the old app** if it is still running anywhere.
2. On the new machine, install the **same release or a later one**. The restore warns you if the backup came
   from a newer release.
3. Set the same environment, with the engine address pointing at the **same engine**. If the app's address
   changed, point the old name at the new machine: runs in progress were given links based on the old
   `NANO_WORKFORCE_BASE_URL`.
4. Restore, then start:

   ```sh
   npm run restore -- /backups/nano-workforce.db
   npm start
   ```

   The restore refuses to overwrite an existing database. `--force` moves the old one aside first and prints
   where it went.
5. Read the start-up log. After a crash the app may first wait up to 50 seconds for the old app's lease to
   run out. Then it logs one summary line, plus a warning for each run it holds and each thing it could not recover:

   ```
   caught up with the engine after a restore (backup of 2026-01-01T12:00:00.000Z): 5 rebuilt, 2 finished, 1 held, 1 not recoverable
   held until an operator resumes or cancels it: pull_requests 2251799813685249: owner/repo#2: it may merge, and a dependency recorded since the backup would be missing: check the PR for prerequisites
   not recovered: pull_requests owner/repo#4: started and completed after the backup: its history is lost
   ```

   The same report is stored as JSON in the `app_restores` table.
6. **Decide about each held run** ([Held runs](#held-runs)). They do nothing until you do.

If the engine cannot be read, or its searches disagree about which runs are live, the app does not start. Nothing is
lost: fix the connection, or wait a moment, and start it again. The app may already have suspended some runs on the
engine by then; the next start holds them.

## What comes back, and what is lost

The backup is older than the engine, so the first start after a restore brings it up to date before any
worker or poller runs.

It rebuilds only what the engine states plainly, and holds every other run instead of guessing.

| At the time of the loss | After the restore |
|---|---|
| Feature run, or review-only PR run, still active on the engine | Active again, at the point it has reached, if the database shows its repo lock. A new run of an issue or PR the backup knows takes its own settings, not those of the earlier run. It is never marked orphaned |
| Open question | Open again with its text, and can be answered. If its run is held, resume that first |
| Question answered since the backup | Closed. The answer reached the run, but its text is lost from the history |
| PR run, or feature run with a PR, that plainly completed since the backup | Finished. For a PR, GitHub decides between merged, closed and converged |
| Agent working during the outage | Its result is picked up when it reports. If its job timed out, the engine hands the job out again |
| Run that started **and** ended since the backup | Reported, not recreated, unless a later run of the same issue or PR is active. Its result is on GitHub |
| Run terminated on the engine since the backup | Marked abandoned: the engine states that plainly |
| Any other run | **Held** |

Always lost, for the time since the backup: round-by-round history, blackboard entries, usage figures,
transcripts, and settings changed in the app.

If the **engine** was lost or reset too, it no longer has the runs in the backup and cannot say how they ended. The
app holds each one that was still active. Check its result on GitHub, cancel it, and submit it again if you still
want it.

## What the recovery guarantees

Recovery is a rare, supervised operation: one operator restores one backup on one machine, reads the restore report
and decides about the held runs. With at most one fault on the way (one crash, one out-of-date engine read or one
failed call), it guarantees this, and only this:

1. After a restore, no run merges, pushes or starts work without its lock, its dependencies or your decision.
2. Two apps do not both act on one engine, beyond the overlap described in
   [If two apps overlap anyway](#if-two-apps-overlap-anyway).
3. No run is lost silently: it is live, held, or named in the report.
4. Nobody can resume or cancel a run in a repository they cannot write to.
5. Without a restore, the app works as it did before this feature, apart from the [lease](#one-app-per-engine).

When the state of a run is unclear, it is held. So these can happen, and are accepted:

- The report names a wrong reason, or leaves one out.
- A run is held that could have continued.
- A held run can only be cancelled, and has to be submitted again.
- The app does not start the first time, and has to be started again.
- Two independent faults in one recovery break a guarantee.

## Held runs

A held run is suspended on the engine and has the status `held` in the app. No poller, worker, timer or agent
moves it. An agent that was working on it loses its job: the app revokes the job's lease, so the worker stops the agent
when it next renews the lease, and the cancel check the agent makes before a push tells it to stop. The job is handed out
again when you resume the run. A result handed in before that is accepted, but the run does not go on from there. A push
the agent had already begun cannot be recalled.

These runs are held:

| Run | Why |
|---|---|
| A PR run that may merge (auto-merge, or already in the merge stage) | A dependency recorded since the backup would be missing, and it could merge too early |
| A PR run waiting for a human assessment | The assessment was recorded only in the app |
| A PR or feature run waiting for a readiness check or a prerequisite | What it needs was recorded only in the app |
| A PR or feature run whose repo lock the database does not show | Another run may exclude it, or it may need the repo for itself. This includes a run that still waits for its lock, and most runs that started after the backup |
| A PR run of an epic that has no repo lock of its own | The epic's lock can end before the PR's run does. Resuming gives the run its own lock |
| A feature run that was cancelled or abandoned since the backup | How it ended is not guessed |
| A feature run that is about to end without a PR, or that is blocked with no open question | How it ended was recorded only in the app |
| A run in the backup that the engine no longer has | It does not say how the run ended. It can only be cancelled |
| A feature run that completed since the backup without a PR, or blocked | The app cannot tell "nothing to do" from "blocked" |
| A PR run that ended without converging, or converged with its merge still to come, while the PR is open or GitHub could not be read | The same |
| A feature run that hands over its PR, still active or not, when the database has no record of that PR | The PR's run may have ended since the backup, and would be started again without its dependencies. It can only be cancelled |
| Every epic, batch, delivery-graph, triage, release-gate and retrospective run | Their tasks, steps and requests are recorded only in the app |
| Every run of any other kind | What it did since the backup may be missing. One that started after the backup can only be cancelled |
| A run that was already suspended on the engine | Somebody stopped it |

A run that the backup caught while it was being started, and that the engine does not have, is not held: it is marked
abandoned and named in the report. No PR that the report names as not recovered, or whose held run you cancelled, is
started or adopted automatically, and that includes the promotion PR of an epic. Submit it again if you still want it. A
feature run that later delivers such a PR stops with an incident: submit the PR, then retry the incident.

List them with their reasons, then resume or cancel each one:

```sh
nwf holds list
nwf holds resolve <processInstanceKey> resume
nwf holds resolve <processInstanceKey> cancel
```

- **Resume** once you have checked the reason. For a PR that may merge, look for prerequisites that were added
  since the backup and wait until they have merged. If the reason names settings to check, compare them with what you submitted. The run takes its repo lock if that was missing, and goes on
  from where it stood. Add `--exclusive=true` if it had the repo to itself: its lock becomes exclusive even if it was not missing,
  and a run that takes no repo lock is refused. If another run holds a lock that excludes
  it, the resume is refused: try again when that run has ended. If a resume fails half-way, for example because the
  engine cannot be reached or does not confirm every process instance of the run, the run stays on the list: resume
  it again to finish.
- **Cancel** ends the run and marks it abandoned. Submit it again if you still want it. This also clears a held run
  that the engine no longer has.
- Some runs are listed as not resumable: they have already ended, or need records that are gone. Cancel those.

A run leaves the list only when you decide about it, or when the engine reports that it has ended. A run that the
engine's search merely does not show stays held. If it went on
and completed on the engine without your decision here, it stays on the list, not resumable, because how it ended is
not known: check its result, then cancel it.

An exclusive run is resumed only when no other run is active in its repository, including one that has no lock.

While a run is held, **no other run gets a new lock in its repository**, because the held run may be the one that
had it. For a held delivery-graph run, and for a run that does not say which repository it works on (a batch, for
example), that applies to every repository. So decide about the held runs soon.

## One app per engine

Two apps with separate databases must not share an engine. They would split its jobs, so each database would
see only part of every run, and both would act on GitHub.

The app therefore takes a lease on the engine before it deploys, works or serves anything:

- **Another app is active:** the new one exits with `another app is active on this engine`. Stop that app
  first.
- **The old machine comes back:** its app exits with `this database is out of date`, even if the new app is
  stopped at that moment. Retire that database. To move back to the old machine on purpose, take a backup of
  the current database and restore it there.
- **The app is restarted on the same machine:** the next start does not wait, even after a crash. The first start after
  a restore does wait, unless the old app released the lease when it stopped.

### If two apps overlap anyway

This can happen if the active app is frozen, or cut off from the engine, for longer than the lease lasts, and
another one is started meanwhile.

- The old app pauses its pollers once it has gone two thirds of the lease time without confirming its lease.
  The new app waits that long before it starts.
- A lease that ran out is never renewed. The old app stops its pollers and workers by restarting its process
  (it logs `app lease lapsed`), and must win a new lease like any app that starts. If another app has taken over,
  it is refused as out of date and exits with code 1. If nobody has, it carries on.
- If the old app sees that it was replaced before its lease has run out, it logs `app lease lost` and exits with
  code 1. A supervisor may restart it; it is then refused as out of date.
- A frozen app can still finish the one step it was in when it wakes up, for example a GitHub comment or a
  job result. The engine accepts each job result once, so runs do not fork, but check GitHub for a duplicate
  comment.
- Whatever the old app wrote to its own database in that time stays there and is not merged.

### Settings and limits

`NANO_APP_LEASE_TTL_MS` (default `30000`) is how long a lease lasts without a renewal. `0` turns the check
off, and then nothing detects a second app.

Each start adds one small cluster variable `nwf_app_lease_<number>` to the engine. They are never removed,
because a number that is used twice could let two apps start. Do not delete them by hand.
The lease is timed with a clock that changes to the system time do not affect, and that counts time the machine was suspended.
The active app also keeps one `nwf_app_beat_<id>` variable; the next app removes it when it takes over.

The check needs an engine with cluster variables. On one without them the app logs a warning and starts
unprotected. An app from a release before this check does not take a lease either, so stop it yourself.
