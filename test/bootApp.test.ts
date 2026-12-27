// Guards for the cheap-boot test helper (issue #1468): the pre-migrated template must be exactly what
// the runtime's own migration runner produces, seeding must never clobber an existing DB, and a boot
// through the helper must leave a live, draining engine.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { bootTestApp, WasmEngineClient } from "@nanobpm/urban-testkit";
import { assert, assertEquals } from "#test-assert";
import {
  bootPreMigrated,
  fileDbPath,
  installBootDrainDeferral,
  isDrainDeferred,
  migratedTemplate,
  migrationSetHash,
  relativeDbUrl,
  seedMigratedDb,
  testTmpDir,
} from "./bootApp.ts";
import { readMigrationSetFromDisk } from "./migrations.ts";

const APP_ROOT = resolve(import.meta.dirname, "..");
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function scratch(): string {
  const d = testTmpDir("nwf-bootapp-");
  dirs.push(d);
  return d;
}

/** The runtime-managed `instanceTracking` read-model VIEWs, derived from the manifest the runtime reads
 *  (`readModel.view`, else the runtime's default `<table>__tracking`). They are created at boot, not by
 *  a migration, so they are absent from the template by design. */
function managedTrackingViews(): Set<string> {
  const manifest: unknown = JSON.parse(readFileSync(join(APP_ROOT, "nano.app.json"), "utf8"));
  const bindings = typeof manifest === "object" && manifest !== null ? Reflect.get(manifest, "instanceTracking") : undefined;
  const names = new Set<string>();
  for (const b of Array.isArray(bindings) ? bindings : []) {
    const readModel: unknown = Reflect.get(b, "readModel");
    const view = typeof readModel === "object" && readModel !== null ? Reflect.get(readModel, "view") : undefined;
    names.add(typeof view === "string" ? view : `${String(Reflect.get(b, "table"))}__tracking`);
  }
  return names;
}

/** True for an object the runtime itself provisions at boot: its `_urban_*` sidecars (except the
 *  migration ledger) and the managed tracking views. Matched by NAME, never by serialized SQL. */
function isRuntimeOwned(name: string): boolean {
  return (name.startsWith("_urban_") && name !== "_urban_migrations") || managedTrackingViews().has(name);
}

function schema(path: string, opts: { appOnly?: boolean } = {}): string[] {
  const db = new DatabaseSync(path);
  try {
    const rows = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    return rows
      // Filter on the object's identity (its name and owning table), never the serialized SQL:
      // an app-owned view may legitimately reference `_urban_*` aliases in its body.
      .filter((r) => !opts.appOnly || !(isRuntimeOwned(String(r.name)) || isRuntimeOwned(String(r.tbl_name))))
      .map((r) => `${String(r.type)} ${String(r.name)} ${String(r.sql)}`);
  } finally {
    db.close();
  }
}

function ledger(path: string): string[] {
  const db = new DatabaseSync(path);
  try {
    return db
      .prepare("SELECT name FROM _urban_migrations ORDER BY name")
      .all()
      .map((r) => String(r.name));
  } finally {
    db.close();
  }
}

test("fileDbPath: only a file: URL with a real path is seeded", () => {
  assertEquals(fileDbPath("file:/tmp/x/app.db"), "/tmp/x/app.db");
  assertEquals(fileDbPath("file:/tmp/x/app.db?mode=rwc"), "/tmp/x/app.db");
  assertEquals(fileDbPath("file:///tmp/x/app.db"), "/tmp/x/app.db");
  assertEquals(fileDbPath("file::memory:"), undefined);
  assertEquals(fileDbPath(":memory:"), undefined);
  assertEquals(fileDbPath(undefined), undefined);
});

test("the template is keyed by the migration set and records every migration in the ledger", () => {
  const path = migratedTemplate();
  assert(path.includes(migrationSetHash()), "template file name carries the migration-set hash");
  const expected = readMigrationSetFromDisk()
    .map((f) => f.name)
    .sort();
  assertEquals(ledger(path), expected);
});

test("seedMigratedDb copies the template into a missing DB and never overwrites an existing one", () => {
  const dir = scratch();
  const fresh = join(dir, "nested", "app.db");
  seedMigratedDb({ NANO_APP_DB_URL: `file:${fresh}` });
  assert(existsSync(fresh), "missing DB was seeded");
  assertEquals(schema(fresh), schema(migratedTemplate()));

  const existing = join(dir, "existing.db");
  writeFileSync(existing, "");
  seedMigratedDb({ NANO_APP_DB_URL: `file:${existing}` });
  assertEquals(schema(existing), [], "an existing DB is left untouched");
});

test("the template schema is identical to what the runtime's own migration runner builds", async () => {
  const dir = scratch();
  const path = join(dir, "runtime.db");
  const app = await bootTestApp(APP_ROOT, { env: { NANO_APP_DB_URL: relativeDbUrl(`file:${path}`, APP_ROOT) } });
  await app.stop();
  // The runtime also provisions its own `_urban_*` sidecars on every boot; compare app schema only.
  const template = schema(migratedTemplate(), { appOnly: true });
  assert(
    template.some((r) => r.startsWith("view feature_read_model ")),
    "app-owned views that reference runtime aliases stay in the parity check",
  );
  assertEquals(template, schema(path, { appOnly: true }));
});

test("a pre-migrated boot applies no migrations and leaves the engine draining", async () => {
  const dir = scratch();
  const path = join(dir, "app.db");
  const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${path}` }, captureLogs: true });
  try {
    const provisioned = app.logs.find((l) => l.msg.includes("datasource: provisioned"));
    assert(provisioned, "datasource provisioned log captured");
    assertEquals(provisioned.fields?.migrationsApplied, []);
    // The boot-scoped drain deferral must not leak past the boot.
    assertEquals(isDrainDeferred(app.engine), false);
  } finally {
    await app.stop();
  }
});

test("a seed hook registering on an already-booted app never defers that app's drains", async () => {
  const a = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(scratch(), "a.db")}` } });
  try {
    let deferredDuringSeed: boolean | undefined;
    const b = await bootPreMigrated(APP_ROOT, {
      env: { NANO_APP_DB_URL: `file:${join(scratch(), "b.db")}` },
      seed: () => {
        a.engine.registerWorker("test.cross-boot", async () => ({}));
        deferredDuringSeed = isDrainDeferred(a.engine);
      },
    });
    try {
      assertEquals(deferredDuringSeed, false);
      assertEquals(isDrainDeferred(a.engine), false);
      assertEquals(isDrainDeferred(b.engine), false);
    } finally {
      await b.stop();
    }
  } finally {
    await a.stop();
  }
});

test("boot-time registrations defer activation to ONE final drain; later registrations drain normally", async () => {
  installBootDrainDeferral();
  const proto = WasmEngineClient.prototype;
  const deferring = proto.drain;
  // Spy OUTSIDE the deferral wrapper: classify every drain call as deferred (no-op) or real.
  const calls = new Map<object, { deferred: number; real: number }>();
  proto.drain = function (this: WasmEngineClient) {
    const c = calls.get(this) ?? { deferred: 0, real: 0 };
    calls.set(this, c);
    if (isDrainDeferred(this)) c.deferred++;
    else c.real++;
    return deferring.apply(this);
  };
  try {
    const app = await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:${join(scratch(), "spy.db")}` } });
    try {
      const atBoot = { ...(calls.get(app.engine) ?? { deferred: 0, real: 0 }) };
      assert(atBoot.deferred > 0, `boot-time registration drains are deferred (got ${atBoot.deferred})`);
      assertEquals(atBoot.real, 1, "exactly one real drain runs, when the boot returns");
      await app.engine.registerWorker("test.after-boot", async () => ({}));
      const later = calls.get(app.engine) ?? { deferred: 0, real: 0 };
      assertEquals(later.deferred, atBoot.deferred, "no deferral after the boot");
      assert(later.real > atBoot.real, "a registration after boot drains normally");
    } finally {
      await app.stop();
    }
  } finally {
    proto.drain = deferring;
  }
});

// Tests that assert on the migration ledger itself use `bootMigrating` from #test-boot (which registers
// the app read models like main.ts) — never a raw `bootTestApp`, which boots a schema production never has.
// Matches a direct `bootTestApp` import from the testkit, single- or multi-line.
function importsBootTestApp(source: string): boolean {
  return /import\s*(?:type\s*)?\{[^}]*\bbootTestApp\b[^}]*\}\s*from\s*["']@nanobpm\/urban-testkit["']/.test(source);
}

test("importsBootTestApp catches single- and multi-line imports", () => {
  assertEquals(importsBootTestApp('import { bootTestApp } from "@nanobpm/urban-testkit";'), true);
  assertEquals(importsBootTestApp('import {\n  WasmEngineClient,\n  bootTestApp,\n} from "@nanobpm/urban-testkit";'), true);
  assertEquals(importsBootTestApp("import { bootTestApp } from '@nanobpm/urban-testkit';"), true);
  assertEquals(importsBootTestApp('import { bootPreMigrated, testTmpDir } from "#test-boot";'), false);
});

test("tests boot through bootPreMigrated, never bootTestApp directly (#1468)", () => {
  const res = spawnSync("git", ["grep", "-l", "-w", "bootTestApp", "--", "*.ts"], {
    cwd: APP_ROOT,
    encoding: "utf8",
  });
  const offenders = res.stdout
    .split("\n")
    .filter((f) => f !== "" && !f.startsWith("test/bootApp"))
    .filter((f) => importsBootTestApp(readFileSync(join(APP_ROOT, f), "utf8")));
  assertEquals(offenders, [], "boot via `bootPreMigrated` from #test-boot so boots stay cheap");
});

test("relativeDbUrl: a DB under the app root becomes root-relative; one outside it fails loudly (urban >= 0.108 confinement)", () => {
  const root = "/srv/app";
  assertEquals(relativeDbUrl("file:/srv/app/.test-tmp/x/app.db", root), "file:./.test-tmp/x/app.db");
  assertEquals(relativeDbUrl("file:/srv/app/a.db?mode=rwc", root), "file:./a.db?mode=rwc");
  assertEquals(relativeDbUrl("file:./app.db", root), "file:./app.db");
  assertEquals(relativeDbUrl("file::memory:", root), "file::memory:");
  assertEquals(relativeDbUrl(undefined, root), undefined);
  let threw = false;
  try {
    relativeDbUrl("file:/tmp/elsewhere/app.db", root);
  } catch (err) {
    threw = String(err).includes("testTmpDir");
  }
  assert(threw, "an absolute DB path outside the root must throw, pointing at testTmpDir");
});

test("relativeDbUrl: a RELATIVE url escaping the root fails loudly too, and bootPreMigrated seeds nothing for it", async () => {
  const root = "/srv/app";
  for (const url of ["file:../outside/app.db", "file:./x/../../outside/app.db", "file:a/../../b.db"]) {
    let threw = false;
    try {
      relativeDbUrl(url, root);
    } catch (err) {
      threw = String(err).includes("testTmpDir");
    }
    assert(threw, `${url} escapes the root and must throw`);
  }
  assertEquals(relativeDbUrl("file:sub/../app.db", root), "file:./app.db");
  const name = `nwf-escape-${process.pid}-${Date.now()}`;
  const outside = join(APP_ROOT, "..", name);
  let rejected = false;
  try {
    await bootPreMigrated(APP_ROOT, { env: { NANO_APP_DB_URL: `file:../${name}/app.db` } });
  } catch {
    rejected = true;
  }
  assert(rejected, "bootPreMigrated must reject a url escaping the root");
  assertEquals(existsSync(outside), false, "a rejected url must not create anything outside the root");
});

test("testTmpDir creates scratch dirs inside the project root", () => {
  const d = testTmpDir("nwf-boot-tmp-");
  dirs.push(d);
  assert(d.startsWith(`${APP_ROOT}/`), `${d} should be under ${APP_ROOT}`);
  assert(existsSync(d), "the dir exists");
});
