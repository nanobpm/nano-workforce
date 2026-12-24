import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// End-to-end guard for the entry-point check (scripts/entryPoint.ts): launching the
// script must actually run main(), not exit 0 silently having done nothing.
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-migrations.ts");

function run(scriptPath: string) {
  const env = { ...process.env };
  delete env.NODE_OPTIONS; // keep e.g. a --preserve-symlinks-main from the parent out of the child.
  return spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", scriptPath], {
    encoding: "utf8",
    env,
  });
}

function assertMainRan(r: ReturnType<typeof run>): void {
  const out = `${r.stdout}${r.stderr}`;
  // main() always prints one verdict line: the OK summary or the failure report.
  assert.match(out, /check-migrations: (OK \(\d+ migrations|db\/migrations failed)/, out);
  assert.equal(r.status, /check-migrations: OK/.test(r.stdout) ? 0 : 1, out);
}

test("check-migrations runs main() when launched directly", () => {
  assertMainRan(run(SCRIPT));
});

test("check-migrations runs main() when launched through a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-entry-"));
  try {
    const link = join(dir, "check-migrations.ts");
    symlinkSync(SCRIPT, link);
    assertMainRan(run(link));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
