import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  activeChildren,
  consoleDestinations,
  fileTag,
  MAX_TAG_LENGTH,
  filterDiscovered,
  killActiveChildren,
  perFileFlags,
  positiveIntEnv,
  resolveConcurrency,
  runFile,
  splitArgs,
} from "./run-unit-tests.ts";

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


test("splitArgs: -- flags are forwarded, the rest are files; flag-only argv leaves files empty (discover)", () => {
  assert.deepEqual(splitArgs(["--test-name-pattern=X"]), { flags: ["--test-name-pattern=X"], files: [] });
  assert.deepEqual(splitArgs(["--test-skip-pattern", "slow", "a.test.ts"]), {
    flags: ["--test-skip-pattern", "slow"],
    files: ["a.test.ts"],
  });
  assert.deepEqual(splitArgs(["a.test.ts", "b.test.ts"]), { flags: [], files: ["a.test.ts", "b.test.ts"] });
});

test("runFile forwards a name pattern to the node --test child", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rut-flags-"));
  try {
    const file = join(dir, "f.test.ts");
    writeFileSync(file, 'import { test } from "node:test";\ntest("keep", () => {});\ntest("drop", () => { throw new Error("ran"); });\n');
    const unfiltered = await runFile(file, 60000);
    assert.notEqual(unfiltered.code, 0);
    const r = await runFile(file, 60000, process.execPath, ["--test-name-pattern=keep"]);
    assert.equal(r.code, 0, r.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("splitArgs: --test-shard is rejected (per-file children would silently run nothing)", () => {
  assert.throws(() => splitArgs(["--test-shard=2/2"]), /--test-shard/);
  assert.throws(() => splitArgs(["--test-shard", "2/2"]), /--test-shard/);
});

test("splitArgs: --test-concurrency and --test-reporter-destination are forwarded (both forms)", () => {
  for (const f of ["--test-concurrency", "--test-reporter-destination"]) {
    assert.deepEqual(splitArgs([`${f}=1`, "a.test.ts"]).flags, [`${f}=1`]);
    assert.deepEqual(splitArgs([f, "1", "a.test.ts"]), { flags: [f, "1"], files: ["a.test.ts"] });
  }
});

test("resolveConcurrency: --test-concurrency bounds the outer queue; never widens TEST_CONCURRENCY", () => {
  assert.equal(resolveConcurrency([], 8), 8);
  assert.equal(resolveConcurrency(["--test-concurrency=2"], 8), 2);
  assert.equal(resolveConcurrency(["--test-concurrency", "3"], 8), 3);
  assert.equal(resolveConcurrency(["--test-concurrency=16"], 4), 4);
  assert.throws(() => resolveConcurrency(["--test-concurrency=0"], 4), /--test-concurrency/);
});

test("perFileFlags: each file gets a distinct reporter destination; stdout/stderr untouched", () => {
  assert.deepEqual(perFileFlags(["--test-reporter-destination=out/r.xml"], "app/a.test.ts"), [
    "--test-reporter-destination=out/r.app_sa_dtest_dts.xml",
  ]);
  assert.deepEqual(perFileFlags(["--test-reporter-destination", "report"], "b.test.ts"), [
    "--test-reporter-destination",
    "report.b_dtest_dts",
  ]);
  assert.deepEqual(perFileFlags(["--test-reporter-destination=stdout", "--x"], "b.test.ts"), [
    "--test-reporter-destination=stdout",
    "--x",
  ]);
  const a = perFileFlags(["--test-reporter-destination=r.txt"], "a/x.test.ts");
  const b = perFileFlags(["--test-reporter-destination=r.txt"], "b/x.test.ts");
  assert.notDeepEqual(a, b);
});

test("per-file reporter destinations keep every child's report (none overwritten)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rut-rep-"));
  try {
    const files = ["one", "two"].map((n) => {
      const f = join(dir, `${n}.test.ts`);
      writeFileSync(f, `import { test } from "node:test";\ntest("${n}-case", () => {});\n`);
      return f;
    });
    const dest = join(dir, "report.txt");
    const base = ["--test-reporter=spec", `--test-reporter-destination=${dest}`];
    const outs = await Promise.all(files.map((f) => runFile(f, 60000, process.execPath, perFileFlags(base, f))));
    for (const r of outs) assert.equal(r.code, 0, r.output);
    for (const [i, n] of ["one", "two"].entries()) {
      const flag = perFileFlags(base, files[i] ?? "")[1] ?? "";
      const path = flag.slice("--test-reporter-destination=".length);
      assert.match(readFileSync(path, "utf8"), new RegExp(`${n}-case`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fileTag is injective: separator/underscore/odd-char paths never collide", () => {
  const paths = ["app/a_b.test.ts", "app_a/b.test.ts", "a/b.test.ts", "a_b.test.ts", "a__b.test.ts", "a_s/b.test.ts", "a/sb.test.ts", "a b.test.ts", "a_x20_b.test.ts", "./a/b.test.ts"];
  const tags = paths.slice(0, -1).map(fileTag);
  assert.equal(new Set(tags).size, tags.length);
  for (const t of tags) assert.match(t, /^[A-Za-z0-9._-]+$/);
  assert.equal(fileTag("./a/b.test.ts"), fileTag("a/b.test.ts"));
});

test("perFileFlags: dotted tags never collide and never yield a discoverable *.test.ts report", () => {
  const p = (d: string, f: string) => perFileFlags([`--test-reporter-destination=${d}`], f)[0];
  assert.notEqual(p("report.xml", "a.b.test.ts"), p("report.a.xml", "b.test.ts"));
  for (const d of ["report", "out/report", "r.xml"]) assert.doesNotMatch(p(d, "x.test.ts") ?? "", /\.test\.ts$/);
  assert.deepEqual(
    perFileFlags(["--test-reporter-destination=a.xml", "--test-reporter-destination", "stdout"], "x.test.ts"),
    ["--test-reporter-destination=a.x_dtest_dts.xml", "--test-reporter-destination", "stdout"],
  );
});

test("consoleDestinations finds explicitly requested stdout/stderr reports (both forms)", () => {
  assert.deepEqual([...consoleDestinations(["--test-reporter-destination=stdout", "--test-reporter-destination", "stderr"])].sort(), ["stderr", "stdout"]);
  assert.equal(consoleDestinations(["--test-reporter-destination=r.xml"]).size, 0);
});

test("perFileFlags: Windows separators bound the basename (a dotted dir is not an extension)", () => {
  assert.deepEqual(perFileFlags(["--test-reporter-destination=C:\\ci.reports\\report"], "a.test.ts"), [
    `--test-reporter-destination=C:\\ci.reports\\report.${fileTag("a.test.ts")}`,
  ]);
  assert.deepEqual(perFileFlags(["--test-reporter-destination=C:\\ci.reports\\r.xml"], "a.test.ts"), [
    `--test-reporter-destination=C:\\ci.reports\\r.${fileTag("a.test.ts")}.xml`,
  ]);
});

test("fileTag: long paths get a bounded, distinct, dot-free tag", () => {
  const deep = `${"very-long-directory-name/".repeat(20)}x.test.ts`;
  const deep2 = `${"very-long-directory-name/".repeat(20)}y.test.ts`;
  const other = `${"very-long-directory-nam3/".repeat(20)}x.test.ts`;
  const tags = [deep, deep2, other].map(fileTag);
  for (const t of tags) {
    assert.ok(t.length <= MAX_TAG_LENGTH, t);
    assert.ok(!t.includes("."));
  }
  assert.equal(new Set(tags).size, 3);
  assert.equal(fileTag("a/b.test.ts"), "a_sb_dtest_dts");
});
