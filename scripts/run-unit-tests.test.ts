import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { activeChildren, filterDiscovered, killActiveChildren, positiveIntEnv, runFile } from "./run-unit-tests.ts";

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

test("a worker spawn error is reported as a failed file, not a runner crash", async () => {
  const r = await runFile("x.test.ts", 5000, "/nonexistent/node-binary");
  assert.equal(r.timedOut, false);
  assert.notEqual(r.code, 0);
  assert.match(r.output, /spawn error/);
  assert.equal(activeChildren.size, 0);
});

test("killActiveChildren kills in-flight worker groups (runner interrupted by a signal)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rut-sig-"));
  try {
    const file = join(dir, "hang.test.ts");
    writeFileSync(file, 'import { test } from "node:test";\ntest("hang", () => new Promise(() => { setInterval(() => {}, 1e9); }));\n');
    const p = runFile(file, 60000);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(activeChildren.size, 1);
    killActiveChildren();
    const r = await p;
    assert.notEqual(r.code, 0);
    assert.equal(activeChildren.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filterDiscovered drops paths deleted from the working tree (still --cached until staged)", () => {
  const listing = "a.test.ts\nnode_modules/x.test.ts\ngone.test.ts\n\nb.test.ts\n";
  assert.deepEqual(
    filterDiscovered(listing, (f) => f !== "gone.test.ts"),
    ["a.test.ts", "b.test.ts"],
  );
});

