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
   run out. Then it logs one summary line, plus a warning for each thing it could not recover:

   ```
   caught up with the engine after a restore (backup of 2026-01-01T12:00:00.000Z): 5 rebuilt, 2 finished, 1 not recoverable
   not recovered: pull_requests owner/repo#4: started and completed after the backup: its history is lost
   ```

   The same report is stored as JSON in the `app_restores` table.

If the engine cannot be read, the app does not start. Nothing is lost: fix the connection and start it again.

## What comes back, and what is lost

The backup is older than the engine, so the first start after a restore brings it up to date before any
worker or poller runs.

| At the time of the loss | After the restore |
|---|---|
| Run still active on the engine | Active again, at the point it has reached, even if it started after the backup. It is never marked orphaned |
| Open question | Open again with its text, and can be answered |
| Question answered since the backup | Closed. The answer reached the run, but its text is lost from the history |
| Repo lock held or waited for | Restored from the engine: an exclusive run stays alone in its repo, a waiting run stays queued. A lock you released by hand before the backup stays released; one released by hand since then has to be released again |
| Run that ended since the backup | Finished. For a PR, GitHub decides between merged, closed and converged |
| Agent working during the outage | Its result is picked up when it reports. If its job timed out, the engine hands the job out again |
| PR waiting for a review or a merge | The poller reads GitHub again and carries on |
| Run that started **and** ended since the backup | Reported, not recreated. Its result is on GitHub |
| Epic task that ended since the backup | Outcome taken from the engine, or from a PR on its branch. If neither has it, the task is marked `blocked` and reported |
| Batch or delivery-graph run started since the backup | Still runs on the engine, but its row is lost. Reported: follow it on the engine, or cancel it and start it again |

Always lost, for the time since the backup: round-by-round history, blackboard entries, usage figures,
transcripts, and settings changed in the app.

If the **engine** was lost or reset too, there is nothing to catch up with, and the app marks the runs it can
no longer find as orphaned. Submit those again.

## One app per engine

Two apps with separate databases must not share an engine. They would split its jobs, so each database would
see only part of every run, and both would act on GitHub.

The app therefore takes a lease on the engine before it deploys, works or serves anything:

- **Another app is active:** the new one exits with `another app is active on this engine`. Stop that app
  first.
- **The old machine comes back:** its app exits with `this database is out of date`, even if the new app is
  stopped at that moment. Retire that database. To move back to the old machine on purpose, take a backup of
  the current database and restore it there.
- **The app is restarted on the same machine:** the next start does not wait, even after a crash.

### If two apps overlap anyway

This can happen if the active app is frozen, or cut off from the engine, for longer than the lease lasts, and
another one is started meanwhile.

- The old app pauses its pollers once it has gone two thirds of the lease time without confirming its lease.
  The new app waits that long before it starts.
- A lease that ran out is not simply renewed: the old app has to take the next one, which fails if another app
  has it. If nobody took over, the old app carries on.
- As soon as the old app reaches the engine again it sees that it was replaced, logs `app lease lost` and
  exits with code 1. A supervisor may restart it; it is then refused as out of date.
- A frozen app can still finish the one step it was in when it wakes up, for example a GitHub comment or a
  job result. The engine accepts each job result once, so runs do not fork, but check GitHub for a duplicate
  comment.
- Whatever the old app wrote to its own database in that time stays there and is not merged.

### Settings and limits

`NANO_APP_LEASE_TTL_MS` (default `30000`) is how long a lease lasts without a renewal. `0` turns the check
off, and then nothing detects a second app.

Each start, and each lease that ran out, adds one small cluster variable `nwf_app_lease_<number>` to the engine. They are never removed,
because a number that is used twice could let two apps start. Do not delete them by hand.

The check needs an engine with cluster variables. On one without them the app logs a warning and starts
unprotected. An app from a release before this check does not take a lease either, so stop it yourself.
