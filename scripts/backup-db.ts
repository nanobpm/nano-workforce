// npm run backup -- <path>
//
// Take a consistent, verified backup of the app database (NANO_APP_DB_URL, default file:./app.db).
// Safe while the app runs and safe to schedule: <path> is only ever replaced by a complete, verified
// file. See docs/recovery.md.
import { backupDatabase, DEFAULT_APP_DB_URL, fileUrlToDbPath } from "../app/dbBackup.ts";

const args = process.argv.slice(2);
const [dest] = args;
if (args.length !== 1 || dest === undefined || dest.startsWith("-")) {
  console.error("usage: npm run backup -- <path>");
  process.exit(2);
}
try {
  const r = await backupDatabase(fileUrlToDbPath(process.env.NANO_APP_DB_URL ?? DEFAULT_APP_DB_URL), dest);
  console.log(`backed up the app database to ${r.path} (${r.bytes} bytes, verified, taken ${r.backupAt})`);
} catch (err) {
  console.error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
