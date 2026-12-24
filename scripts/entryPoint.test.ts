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
  assert.equal(isEntryPoint({ url: "file:///x.ts" }, undefined), false);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
