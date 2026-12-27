// Tests for scripts/pack-deps.ts (issue #2009): the published pack must ship the lock as
// npm-shrinkwrap.json, generated at pack time and never left behind in the checkout.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assert, assertEquals } from "#test-assert";
import { cleanShrinkwrap, packEntry, packShrinkwrapProblem, REPO_ROOT, writeShrinkwrap } from "./pack-deps.ts";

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

test("an extracted pack (shrinkwrap, no package-lock.json) keeps its shrinkwrap across prepack/postpack", () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf-shrinkwrap-extracted-"));
  try {
    writeFileSync(join(dir, "npm-shrinkwrap.json"), '{"lockfileVersion":3}\n');
    writeShrinkwrap(dir);
    cleanShrinkwrap(dir);
    assertEquals(readFileSync(join(dir, "npm-shrinkwrap.json"), "utf8"), '{"lockfileVersion":3}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packEntry reads both the npm <= 11 array and the npm 12 name-keyed object, and rejects other shapes", () => {
  const entry = { filename: "x-1.0.0.tgz", files: [{ path: "package.json" }] };
  assertEquals(packEntry([entry]), entry);
  assertEquals(packEntry({ "@scope/x": entry }), entry);
  for (const bad of [null, "x", [], {}, { error: { code: "E" } }]) assertEquals(packEntry(bad), null);
});

// Packs an isolated copy (never the shared checkout, which other pack tests use concurrently), under a
// path with a space so the entry-point guard is exercised against URL-encoded `import.meta.url`.
test("npm pack ships npm-shrinkwrap.json identical to package-lock.json and cleans it up", () => {
  const dir = mkdtempSync(join(tmpdir(), "nwf pack src "));
  try {
    mkdirSync(join(dir, "scripts"));
    for (const f of ["package.json", "package-lock.json", "scripts/pack-deps.ts", "scripts/entryPoint.ts"]) {
      copyFileSync(join(REPO_ROOT, f), join(dir, f));
    }
    assertEquals(packShrinkwrapProblem(dir), null);
    assert(!existsSync(join(dir, "npm-shrinkwrap.json")), "postpack must remove the generated shrinkwrap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("package.json wires the shrinkwrap into prepack/postpack", () => {
  const scripts = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts;
  assert(String(scripts.prepack).includes("--write-shrinkwrap"));
  assert(String(scripts.postpack).includes("--clean-shrinkwrap"));
});
