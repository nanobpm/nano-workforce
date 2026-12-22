// The operator provisioning CLI for hostMemory per-host keys (issue #1833): issue prints the key once,
// refuses a keyed host without --rotate, rotates, revokes, and rejects bad usage.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";

const SCRIPT = new URL("./host-key.ts", import.meta.url).pathname;
const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, ...args], { encoding: "utf8" });

test("host-key issue / rotate / revoke against an app DB", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-key-"));
  try {
    const dbPath = join(dir, "app.sqlite");
    const raw = new DatabaseSync(dbPath);
    raw.exec(readFileSync(new URL("../db/migrations/283_host_identity_keys.sql", import.meta.url), "utf8"));
    raw.close();

    const issued = run("issue", dbPath, "worker-1");
    assertEquals(issued.status, 0);
    const key = issued.stdout.trim();
    assert(/^[A-Za-z0-9_-]{43}$/.test(key), "stdout is exactly the key");

    const again = run("issue", dbPath, "worker-1");
    assertEquals(again.status, 2);
    assert(again.stderr.includes("--rotate"));

    const rotated = run("issue", dbPath, "worker-1", "--rotate");
    assertEquals(rotated.status, 0);
    assert(rotated.stdout.trim() !== key);

    assertEquals(run("issue", dbPath, "bad host/x").status, 2);
    assertEquals(run("revoke", dbPath, "worker-1", "--rotate").status, 2);
    assertEquals(run("revoke", dbPath, "worker-1").status, 0);
    const db = new DatabaseSync(dbPath);
    assertEquals(db.prepare("SELECT COUNT(*) AS n FROM host_identity_keys").get()?.n, 0);
    db.close();

    assertEquals(run("issue", join(dir, "missing.sqlite"), "worker-1").status, 2);
    assertEquals(run("bogus", dbPath, "worker-1").status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
