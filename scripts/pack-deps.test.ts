// Tests for scripts/pack-deps.ts (issue #2009): the published pack must ship the lock as
// npm-shrinkwrap.json, generated at pack time and never left behind in the checkout.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { cleanShrinkwrap, packShrinkwrapProblem, REPO_ROOT, writeShrinkwrap } from "./pack-deps.ts";

test("writeShrinkwrap copies the lock verbatim and cleanShrinkwrap removes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-shrinkwrap-"));
  try {
    writeFileSync(join(dir, "package-lock.json"), '{"lockfileVersion":3}\n');
    writeShrinkwrap(dir);
    assertEquals(readFileSync(join(dir, "npm-shrinkwrap.json"), "utf8"), '{"lockfileVersion":3}\n');
    cleanShrinkwrap(dir);
    assert(!existsSync(join(dir, "npm-shrinkwrap.json")));
    cleanShrinkwrap(dir); // idempotent
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("npm pack of the repo ships npm-shrinkwrap.json identical to package-lock.json", () => {
  assertEquals(packShrinkwrapProblem(), null);
  assert(!existsSync(join(REPO_ROOT, "npm-shrinkwrap.json")), "postpack must remove the generated shrinkwrap");
});

test("package.json wires the shrinkwrap into prepack/postpack", () => {
  const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
  assert(String(scripts.prepack).includes("--write-shrinkwrap"));
  assert(String(scripts.postpack).includes("--clean-shrinkwrap"));
});
