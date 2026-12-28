-- 305_app_restores.sql — issue #2041: backup provenance and the pending catch-up after a restore
-- (app/dbBackup.ts, app/restoreCatchUp.ts). EXPAND only (one new table). `npm run backup` also runs this file
-- on the copy it takes, whatever that copy's age, so it must not refer to any other table.
--
-- `npm run backup` writes one row INTO THE COPY it takes, never into the live database. So a row whose
-- `caught_up_at` is NULL means "this database came from a backup and has not caught up with the engine
-- yet", even when an operator copied the file into place without `npm run restore`.
--
-- The runner wraps each file in its own transaction, so this file must NOT contain BEGIN/COMMIT.

CREATE TABLE IF NOT EXISTS app_restores (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  backup_at     TEXT NOT NULL,  -- when the backup was taken
  restored_at   TEXT,           -- when `npm run restore` put it in place (NULL: copied by hand)
  caught_up_at  TEXT,           -- when the boot catch-up finished (NULL: still owed)
  ended_at      TEXT,           -- when an operator ended restore-pending (NULL: the app starts and merges nothing)
  report        TEXT            -- JSON CatchUpReport: what was rebuilt, finished, held, and not recoverable
);
