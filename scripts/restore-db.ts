// npm run restore -- <backup> [--force]
//
// Put a backup in place as the app database (NANO_APP_DB_URL, default file:./app.db). The app must be
// stopped. Refuses to overwrite an existing database; --force moves it aside first. On its next start
// the app catches up with the engine. See docs/recovery.md.
import { DEFAULT_APP_DB_URL, fileUrlToDbPath, restoreDatabase } from "../app/dbBackup.ts";

const args = process.argv.slice(2);
const force = args.includes("--force");
const [source, ...extra] = args.filter((a) => a !== "--force");
if (source === undefined || source.startsWith("-") || extra.length > 0) {
  console.error("usage: npm run restore -- <backup> [--force]");
  process.exit(2);
}
try {
  const r = restoreDatabase(source, fileUrlToDbPath(process.env.NANO_APP_DB_URL ?? DEFAULT_APP_DB_URL), { force });
  if (r.replaced) console.log(`moved the previous database to ${r.replaced}`);
  if (r.unknownMigrations.length > 0) {
    console.warn(
      `warning: the backup was taken by a newer release (${r.unknownMigrations.join(", ")}); ` +
        "install that release or a later one before starting the app",
    );
  }
  console.log(`restored ${r.path} from the backup taken ${r.backupAt}; start the app to catch up with the engine`);
} catch (err) {
  console.error(`restore failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
