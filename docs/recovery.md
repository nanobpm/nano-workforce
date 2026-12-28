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
- The destination cannot be the app database itself or one of its `-wal`, `-shm` and `-journal` files.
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
   run out. Then it logs one summary line, plus a warning for each run it holds and each thing it could not recover.
   From then on it is [restore-pending](#restore-pending): it serves its pages and starts nothing.

   ```
   caught up with the engine after a restore (backup of 2026-01-01T12:00:00.000Z): 3 rebuilt, 2 finished, 1 held, 1 not recoverable
   held until an operator resumes or cancels it: pull_requests 2251799813685249: owner/repo#2: a dependency, an assessment or a readiness wait recorded since the backup would be missing: check the PR for prerequisites
   not recovered: pull_requests owner/repo#4: started and completed after the backup: its history is lost
   ```

   The same report is stored as JSON in the `app_restores` table.
6. **Decide about each held run** ([Held runs](#held-runs)):

   ```sh
   nwf holds list
   nwf holds resolve <processInstanceKey> resume   # or: cancel
   ```
7. **End the recovery.** The app then restarts itself, with its workers and pollers:

   ```sh
   nwf holds end
   ```
8. Submit again what the report names as not recovered and what you cancelled, if you still want it.

If the engine cannot be read, or its searches disagree about which runs are live, the app does not start. Nothing is
lost: fix the connection, or wait a moment, and start it again. The app may already have suspended some runs on the
engine by then; the next start holds them.

The app waits up to 10 seconds for the engine's searches to catch up before it relies on them. It also suspends every
run that the backup knows by its key, and waits until the engine confirms that no agent holds one of its jobs.

## What comes back, and what is lost

The backup is older than the engine, so the first start after a restore brings it up to date before any
worker or poller runs.

It rebuilds only what the engine states plainly, and holds every live run for you to decide about.

| At the time of the loss | After the restore |
|---|---|
| Feature run or PR run still active on the engine | **Held**. Its row shows the point it has reached. A new run of an issue or PR the backup knows takes its own settings, not those of the earlier run |
| Any other run still active on the engine | **Held** |
| Open question | Open again with its text. It can be answered once its run is resumed |
| Question answered since the backup | Closed. The answer reached the run, but its text is lost from the history |
| PR run, or feature run with a PR, that plainly completed since the backup | Finished. For a PR, GitHub decides between merged, closed and converged |
| Run that ended since the backup in any other way | **Held**, and can only be cancelled |
| Run terminated on the engine since the backup | Marked abandoned: the engine states that plainly |
| Run that started **and** ended since the backup | Reported, not recreated, unless a later run of the same issue or PR is active. Its result is on GitHub |
| Run that was being started when the backup was made, and that the engine does not have | Marked abandoned and reported |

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
- On an engine with several partitions, or without cluster variables, the catch-up can miss a run that started after the
  backup if the engine's searches are behind. An agent already working on that run can go on until a later search shows
  it, and the run is then held. The app searches as soon as it has started, then at least every 10 seconds, and once
  more before the recovery ends. On an engine with one partition, which is the default, the catch-up first waits until
  the searches are up to date.

## Restore-pending

A restored database is restore-pending from its first start until you run `nwf holds end`. Restarting the app does not
change that. While it lasts:

- Every live run is held.
- The app hosts no workers and runs no pollers. It serves its pages and the API, and keeps the held runs suspended.
- Every start of a run is refused, your own submissions included.
- Every change to a PR is refused: merge, merge queue, reopen, base branch and ready for review.

`nwf holds end` is refused while a held run is undecided, or while the catch-up has not finished. It looks at the engine
once more first, so it can find a live run that the catch-up missed. That run is then held too, and has to be decided.

**PRs the restore lost.** These are the PRs that the report names as not recovered, and those whose held run you
cancelled. Nothing starts or adopts them automatically, also after the recovery has ended, and that includes the
promotion PR of an epic. Only your explicit submission of the PR does. A feature run that later delivers such a PR
stops with an incident: submit the PR, then retry the incident. The same goes for the PR of a run that was found only
after the catch-up, once you cancel that run.

## Held runs

A held run is suspended on the engine. No worker, timer or agent moves it. An agent that was working on it loses its
job: the app revokes the job's lease, so the worker stops the agent when it next renews the lease. The job is handed
out again after you resume the run. A result handed in before that is accepted, but the run does not go on from there.
A push the agent had already begun cannot be recalled.

List the held runs with their reasons, then resume or cancel each one:

```sh
nwf holds list
nwf holds resolve <processInstanceKey> resume
nwf holds resolve <processInstanceKey> cancel
```

- **Resume** once you have checked the reason. For a PR, look for prerequisites that were added since the backup and
  wait until they have merged; look also at its assessment and its approval. Every resume checks the
  repo lock of the run and takes it if it is missing. Agents can work on the run from then on, but the app's own steps wait until you end the recovery.
  Add `--exclusive=true` if the run had the repo to itself: its lock becomes exclusive, and a run that takes no repo
  lock is refused. If another run holds a lock that excludes it, the resume is refused: decide about that run first. A
  resume that fails half-way leaves the run on the list: resume it again.
- **Cancel** ends the run and marks it abandoned. This also clears a held run that the engine no longer has.
- Some runs are listed as not resumable: they have already ended, or need records that are gone. That includes a
  feature run whose PR the database does not know, and a run of another kind that the database does not know. Cancel
  those. For one that has ended, check its result first.

No run gets a new repo lock from the queue before the recovery has ended, so decide about the held runs soon.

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
