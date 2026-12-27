// `bootPreMigrated` — the one way unit tests boot the nano-workforce app (issue #1468).
//
// A drop-in for `@nanobpm/urban-testkit`'s `bootTestApp` that makes boots cheap: instead of letting
// every boot replay the whole forward-only migration set into a fresh SQLite file (~180 migrations,
// about a third of a boot), it copies a pre-migrated TEMPLATE database into the test's
// `NANO_APP_DB_URL` path first. The runtime's `applyMigrations` then finds every filename already in
// the `_urban_migrations` ledger and applies nothing.
//
// The template is built ONCE per migration set with `applyMigrationSet` (test/migrations.ts — the
// canonical mirror of the runtime's runner: same ledger, same lexical order, same per-file
// transaction) and cached in the OS temp dir under a content hash of `db/migrations/`. Any added,
// edited or renamed migration changes the hash, so a stale template is never reused; concurrent test
// processes share one template (written to a unique temp name, then atomically renamed into place).
//
// It also removes the quadratic worker-registration drain: the testkit's `registerWorker` drains the
// engine after EVERY registration, and each drain calls `activateJobs` once per registered job type,
// so mounting the app's ~70 workers costs ~70²/2 activation calls on an engine that has no jobs yet
// (about 0.7 s per boot — the single biggest boot cost). Inside a boot (scoped with
// AsyncLocalStorage, so another app's test-time registrations are untouched) those per-registration
// drains are deferred, and ONE drain runs when the boot returns. The observable state is the same: a
// fresh engine has no jobs to pick up, and the final drain still dispatches anything that is waiting.
// The upstream fix is tracked in `UPSTREAM_DRAIN_ISSUE`; drop this wrapper once it lands.
//
// Only a `file:` DB URL whose file does not exist yet is seeded — a test that pre-populates its DB,
// uses `:memory:`, or boots without a data URL gets exactly the testkit behaviour.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import "./completedElementInstances.ts";
import { bootTestApp, type TestApp, WasmEngineClient } from "@nanobpm/urban-testkit";
import { registerPullRequestTrackingReadModel } from "../app/prTrackingReadModel.ts";
import { applyMigrationSet, readMigrationSetFromDisk } from "./migrations.ts";

type BootOptions = NonNullable<Parameters<typeof bootTestApp>[1]>;

/** The upstream issue for the per-registration drain in `@nanobpm/urban-testkit`. */
export const UPSTREAM_DRAIN_ISSUE = "https://github.com/nanobpm/nano-ide/issues/720";

/** Per-boot context: the engines whose drains THIS boot deferred, so it can release all of them. */
const inBoot = new AsyncLocalStorage<Set<object>>();
const deferred = new WeakSet<object>();
/** Engines a completed boot already owns. A registration on one of these (e.g. from another boot's
 *  `seed` hook, which runs inside that boot's async context) is never deferred — deferral is scoped
 *  to the engine being booted, so it can never disable an already-booted app's drains. */
const booted = new WeakSet<object>();
let patched = false;

/** Install (once) the boot-scoped drain deferral on the testkit's WASM engine client. Fails loudly if
 *  the testkit no longer has the methods this relies on, instead of silently losing the speed-up. */
export function installBootDrainDeferral(): void {
  if (patched) return;
  const proto = WasmEngineClient.prototype;
  const register = proto.registerWorker;
  const drain = proto.drain;
  if (typeof register !== "function" || typeof drain !== "function") {
    throw new Error("test/bootApp.ts: WasmEngineClient.registerWorker/drain changed — revisit the boot drain deferral");
  }
  proto.registerWorker = function (this: WasmEngineClient, ...args: Parameters<typeof register>) {
    const boot = inBoot.getStore();
    if (boot && !booted.has(this)) {
      deferred.add(this);
      boot.add(this);
    }
    return register.apply(this, args);
  };
  proto.drain = function (this: WasmEngineClient) {
    if (deferred.has(this)) return Promise.resolve();
    return drain.apply(this);
  };
  patched = true;
}

/** Whether `engine`'s drains are currently deferred (true only while its boot is in progress). */
export function isDrainDeferred(engine: object): boolean {
  return deferred.has(engine);
}

let templatePath: string | undefined;

/** Content hash of the migration set (names + SQL, in apply order). */
export function migrationSetHash(): string {
  const h = createHash("sha256");
  const files = readMigrationSetFromDisk().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const f of files) h.update(f.name).update("\0").update(f.sql).update("\0");
  return h.digest("hex").slice(0, 16);
}

/** Path of the fully-migrated template DB for the current migration set, building it if absent. */
export function migratedTemplate(): string {
  if (templatePath && existsSync(templatePath)) return templatePath;
  const dir = join(tmpdir(), "nwf-test-db-templates");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `app-${migrationSetHash()}.db`);
  if (!existsSync(path)) {
    const scratch = `${path}.${process.pid}.${Date.now()}.tmp`;
    const db = new DatabaseSync(scratch);
    try {
      applyMigrationSet(db, readMigrationSetFromDisk());
    } finally {
      db.close();
    }
    renameSync(scratch, path);
  }
  templatePath = path;
  return path;
}

/** The filesystem path behind a `file:` SQLite URL, or undefined for any other URL. */
export function fileDbPath(url: string | undefined): string | undefined {
  if (!url?.startsWith("file:")) return undefined;
  const raw = url.slice("file:".length).split("?")[0] ?? "";
  if (raw === "" || raw === ":memory:") return undefined;
  return raw.startsWith("//") ? fileURLToPath(url.split("?")[0] ?? url) : raw;
}

/** The repository root — the app root every test boots (`APP_ROOT`). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Where per-test scratch dirs live. Inside the project root because `@nanobpm/urban` >= 0.108
 *  confines a sqlite datasource url to a path relative to the project root (absolute and `..`
 *  urls are rejected), so a test DB under the OS temp dir can no longer be opened. Gitignored. */
export const TEST_TMP_ROOT = join(REPO_ROOT, ".test-tmp");

/** A fresh scratch dir under the project root — the replacement for `mkdtempSync(join(tmpdir(), prefix))`
 *  in any test whose dir holds a booted app's DB. */
export function testTmpDir(prefix: string): string {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(join(TEST_TMP_ROOT, prefix));
}

/** Rewrite an absolute `file:` DB url that lies under `root` into the root-relative form the
 *  runtime's datasource confinement accepts. Any other url is returned unchanged; an absolute path
 *  outside `root` fails loudly with a pointer to `testTmpDir`. */
export function relativeDbUrl(url: string | undefined, root: string): string | undefined {
  const path = fileDbPath(url);
  if (!url || !path) return url;
  // A relative path is resolved against the app root (where the runtime opens it), so a
  // `file:../x.db` escape is caught exactly like an absolute path outside the root.
  const rel = relative(resolve(root), resolve(root, path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `test DB "${path}" lies outside the app root "${root}"; urban confines datasource urls to the project root — create it with testTmpDir() from #test-boot`,
    );
  }
  const query = url.includes("?") ? url.slice(url.indexOf("?")) : "";
  return `file:./${rel.split(sep).join("/")}${query}`;
}

/** Seed `env.NANO_APP_DB_URL`'s file with the migrated template when it does not exist yet. */
export function seedMigratedDb(env: Record<string, string | undefined> | undefined, root = process.cwd()): void {
  const raw = fileDbPath(env?.NANO_APP_DB_URL);
  if (!raw) return;
  // Resolve a relative url against the app root — where the runtime opens it — not the cwd.
  const path = resolve(root, raw);
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  try {
    copyFileSync(migratedTemplate(), path);
  } catch (err) {
    // Never leave a half-copied DB behind: the runtime would treat it as migrated.
    rmSync(path, { force: true });
    throw err;
  }
}

/** Register the app-owned read models `main.ts` registers before boot, so EVERY test boot (pre-migrated
 *  or migrating) sees the same schema as production: the merge-aware `pull_requests__tracking` VIEW
 *  (with its `owner_terminated` column, read by the repo lock) replaces the framework's default
 *  (issue #1366). One place, so a boot path can never silently miss a read model. */
function registerAppReadModels(): void {
  registerPullRequestTrackingReadModel();
}

/** A REAL migrating boot (no template DB), for the rare test that asserts on the migration ledger
 *  itself. Registers the same app read models as {@link bootPreMigrated} / `main.ts`. */
export async function bootMigrating(root: string, opts: BootOptions = {}): Promise<TestApp> {
  registerAppReadModels();
  return bootTestApp(root, opts);
}

/** Boot the app like `bootTestApp`, with the DB pre-migrated from the cached template. */
export async function bootPreMigrated(root: string, opts: BootOptions = {}): Promise<TestApp> {
  registerAppReadModels();
  // Validate confinement BEFORE seeding, so a rejected url never writes outside the root.
  const dbUrl = opts.env?.NANO_APP_DB_URL;
  const confined = dbUrl ? (relativeDbUrl(dbUrl, root) ?? dbUrl) : undefined;
  seedMigratedDb(opts.env, root);
  if (confined) opts = { ...opts, env: { ...opts.env, NANO_APP_DB_URL: confined } };
  installBootDrainDeferral();
  const mine = new Set<object>();
  try {
    const app = await inBoot.run(mine, () => bootTestApp(root, opts));
    booted.add(app.engine);
    for (const e of mine) deferred.delete(e);
    await app.engine.drain();
    return app;
  } finally {
    // A failed boot (or an engine other than app.engine) must never stay deferred.
    for (const e of mine) deferred.delete(e);
  }
}
