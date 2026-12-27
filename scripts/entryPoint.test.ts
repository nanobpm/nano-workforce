import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { isEntryPoint } from "./entryPoint.ts";

test("isEntryPoint: import.meta.main wins when defined", () => {
  assert.equal(isEntryPoint({ url: "file:///x.ts", main: true }, undefined), true);
  assert.equal(isEntryPoint({ url: "file:///x.ts", main: false }, "/x.ts"), false);
});

test("isEntryPoint: no argv path is not the entry point", () => {
  const saved = process.argv[1];
  process.argv[1] = "";
  try {
    // Default parameter reads the (now empty) process.argv[1].
    assert.equal(isEntryPoint({ url: pathToFileURL("/").href }), false);
    assert.equal(isEntryPoint({ url: pathToFileURL("/").href }, undefined), false);
  } finally {
    process.argv[1] = saved;
  }
});

test("isEntryPoint: argv launched through a symlink matches the real module path", () => {
  const dir = mkdtempSync(join(tmpdir(), "entry-"));
  try {
    const real = join(dir, "real.ts");
    const link = join(dir, "link.ts");
    writeFileSync(real, "");
    symlinkSync(real, link);
    const meta = { url: pathToFileURL(realpathSync(real)).href };
    assert.equal(isEntryPoint(meta, link), true);
    assert.equal(isEntryPoint(meta, join(dir, "other.ts")), false);
    // --preserve-symlinks-main: import.meta.url keeps the symlink path.
    const preserved = { url: pathToFileURL(link).href };
    assert.equal(isEntryPoint(preserved, link), true);
    assert.equal(isEntryPoint(preserved, join(dir, "other.ts")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
