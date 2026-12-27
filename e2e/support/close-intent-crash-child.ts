// The app process the close-intent restart e2e crashes (issue #1857). It boots the real app over the
// on-disk database named by NANO_APP_DB_URL and runs one nudge pass against the fake `gh`. The parent test
// SIGKILLs it while a configured `gh` call hangs, so nothing after that point (cleanup, settle, retry) runs:
// what is left on disk is exactly what a crash or a host restart leaves behind.
import { bootPreMigrated } from "#test-boot";
import { APP_ROOT, nudgePass } from "./close-intent-restart.ts";

const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: process.env.NANO_APP_DB_URL ?? "" } });
process.stdout.write("booted\n");
const result = await nudgePass(app.db, "open");
// Reaching here means the configured hang never fired: the parent treats that as a test failure.
process.stdout.write(`pass-finished ${String(result)}\n`);
await app.stop();
