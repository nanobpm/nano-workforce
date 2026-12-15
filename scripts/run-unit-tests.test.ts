import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { positiveIntEnv, runFile } from "./run-unit-tests.ts";

test("a file that never exits is killed (with its node --test grandchild) and reported TIMEOUT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-"));
  try {
    const file = join(dir, "hang.test.ts");
    writeFileSync(file, 'import { test } from "node:test";\ntest("hang", () => new Promise(() => { setInterval(() => {}, 1e9); }));\n');
    const started = Date.now();
    const r = await runFile(file, 1500);
    assert.equal(r.timedOut, true, r.output);
    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("positiveIntEnv: default when unset, value when valid, throws on invalid", () => {
  assert.equal(positiveIntEnv("X", undefined, 7), 7);
  assert.equal(positiveIntEnv("X", "", 7), 7);
  assert.equal(positiveIntEnv("X", "3", 7), 3);
  for (const bad of ["abc", "0", "-1", "1.5", "NaN"]) assert.throws(() => positiveIntEnv("X", bad, 7), /positive integer/);
});
