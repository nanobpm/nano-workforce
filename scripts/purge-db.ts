// npm run purge — wipe the app's sqlite datasource so `npm start`
// comes up against a fresh schema (the runtime re-applies db/migrations on boot). Deletes the
// sqlite file and its WAL/SHM sidecars for the `app` source declared in nano.app.json.
import { rmSync } from "node:fs";
import { DEFAULT_APP_DB_URL, fileUrlToDbPath } from "../app/dbBackup.ts";

const path = fileUrlToDbPath(process.env.NANO_APP_DB_URL ?? DEFAULT_APP_DB_URL);

for (const suffix of ["", "-wal", "-shm"]) {
  try {
    rmSync(path + suffix);
    console.log(`removed ${path}${suffix}`);
  } catch (err) {
    const code = typeof err === "object" && err !== null ? Reflect.get(err, "code") : undefined;
    if (code !== "ENOENT") throw err;
  }
}
console.log("app db purged");
