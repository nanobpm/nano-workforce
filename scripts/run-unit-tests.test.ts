import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  DEFAULT_FILE_WARN_MS,
  slowFileWarnings,
  escapeCommandData,
  escapeCommandProperty,
  activeChildren,
  consoleDestinations,
  fileTag,
  MAX_TAG_LENGTH,
  filterDiscovered,
  junitOnStdout,
  killActiveChildren,
  mergeJunit,
  mergeTap,
  tapOnStdout,
  perFileFlags,
  positiveIntEnv,
  reporterOwnsStdout,
  resolveConcurrency,
  resolveReporters,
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

test("resolveConcurrency: precedence is CLI > env > config > default (an explicit limit is never overridden)", () => {
  assert.equal(resolveConcurrency([], undefined, undefined, 8), 8);
  assert.equal(resolveConcurrency([], undefined, 5, 8), 5);
  assert.equal(resolveConcurrency([], "3", 5, 8), 3);
  assert.equal(resolveConcurrency([], "", 5, 8), 5);
  assert.equal(resolveConcurrency(["--test-concurrency=2"], "3", 5, 8), 2);
  assert.equal(resolveConcurrency(["--test-concurrency", "16"], "3", 5, 4), 16);
  assert.equal(resolveConcurrency(["--test-concurrency=1", "--test-concurrency=6"], "3", 5, 8), 6);
  assert.throws(() => resolveConcurrency(["--test-concurrency=0"], "3", 5, 4), /--test-concurrency/);
  assert.throws(() => resolveConcurrency([], "x", 5, 4), /TEST_CONCURRENCY/);
});

test("resolveReporters: builtins pass, a present custom module resolves, a missing one fails clearly", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-rep-"));
  try {
    writeFileSync(join(dir, "rep.mjs"), "export default async function* (s) { for await (const _ of s) yield ''; }\n");
    assert.equal(resolveReporters(["--test-reporter=junit", "--test-reporter", "spec"], dir).size, 0);
    assert.equal(resolveReporters(["--test-reporter=./rep.mjs"], dir).get("./rep.mjs"), join(dir, "rep.mjs"));
    assert.throws(() => resolveReporters(["--test-reporter=./missing.mjs"], dir), /--test-reporter "\.\/missing\.mjs": module not found/);
    assert.throws(() => resolveReporters(["--test-reporter", "no-such-reporter-pkg-xyz"], dir), /cannot resolve reporter module/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveReporters: an ESM-only (import-condition exports) reporter package resolves", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-esm-"));
  try {
    const pkg = join(dir, "node_modules", "esm-only-rep");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "esm-only-rep", type: "module", exports: { ".": { import: "./index.js" } } }));
    writeFileSync(join(pkg, "index.js"), "export default async function* (s) { for await (const _ of s) yield ''; }\n");
    const sub = join(dir, "a", "b");
    mkdirSync(sub, { recursive: true });
    assert.equal(resolveReporters(["--test-reporter=esm-only-rep"], sub).get("esm-only-rep"), pkg);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reporterOwnsStdout / junitOnStdout: explicit stdout or an unpaired reporter owns stdout", () => {
  assert.equal(reporterOwnsStdout([]), false);
  assert.equal(reporterOwnsStdout(["--test-reporter=junit"]), true);
  assert.equal(reporterOwnsStdout(["--test-reporter=junit", "--test-reporter-destination=r.xml"]), false);
  assert.equal(reporterOwnsStdout(["--test-reporter=spec", "--test-reporter-destination=stdout"]), true);
  assert.equal(junitOnStdout(["--test-reporter=junit"]), true);
  assert.equal(junitOnStdout(["--test-reporter=junit", "--test-reporter-destination=r.xml"]), false);
  assert.equal(junitOnStdout(["--test-reporter=spec", "--test-reporter=junit", "--test-reporter-destination=stdout", "--test-reporter-destination=stdout"]), true);
});

/** Minimal well-formedness check: one root element, every tag balanced. */
function assertWellFormedXml(xml: string): void {
  const body = xml.replace(/^<\?xml[^?]*\?>\s*/u, "").replace(/<!--[\s\S]*?-->/gu, "").trim();
  const stack: string[] = [];
  let roots = 0;
  const re = /<(\/?)([A-Za-z_][\w.:-]*)[^>]*?(\/?)>/gu;
  let last = 0;
  for (let m = re.exec(body); m !== null; m = re.exec(body)) {
    if (stack.length === 0) assert.equal(body.slice(last, m.index).trim(), "", `text outside the root: ${body.slice(last, m.index)}`);
    const [, close, name, self] = m;
    if (close === "/") assert.equal(stack.pop(), name, `unbalanced </${name}>`);
    else if (self !== "/") {
      if (stack.length === 0) roots++;
      stack.push(name ?? "");
    } else if (stack.length === 0) roots++;
    last = re.lastIndex;
  }
  assert.equal(stack.length, 0, "unclosed tags");
  assert.equal(body.slice(last).trim(), "", "trailing text after the root");
  assert.equal(roots, 1, "exactly one root element");
}

test("mergeJunit folds per-file documents into one well-formed document", () => {
  const doc = (n: string) => `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testcase name="${n}"/>\n</testsuites>\n`;
  const merged = mergeJunit([doc("a"), doc("b"), "truncated <testsu"]);
  assertWellFormedXml(merged);
  assert.match(merged, /name="a"[\s\S]*name="b"/u);
});

test("junit on stdout: the runner's stdout is ONE valid XML document; logs go to stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-xml-"));
  try {
    const a = join(dir, "a.test.ts");
    const b = join(dir, "b.test.ts");
    writeFileSync(a, 'import { test } from "node:test";\ntest("a", () => { console.log("noise"); });\n');
    writeFileSync(b, 'import { test } from "node:test";\ntest("b", () => { throw new Error("boom"); });\n');
    const r = spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "run-unit-tests.ts"), "--test-reporter=junit", a, b], {
      encoding: "utf8",
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("NODE_TEST_"))),
    });
    assert.equal(r.status, 1, r.stderr);
    assertWellFormedXml(r.stdout);
    assert.match(r.stdout, /name="a"/u);
    assert.match(r.stdout, /name="b"/u);
    assert.match(r.stderr, /ok\s+[\d.]+s\s+\S*a\.test\.ts/u);
    assert.match(r.stderr, /1 file\(s\) failed/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("junit to a file: the runner's progress never goes to the reporter's stream", () => {
  assert.equal(reporterOwnsStdout(["--test-reporter=junit", "--test-reporter-destination=out.xml"]), false);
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

test("mergeTap nests per-file TAP documents under ONE outer plan", () => {
  const doc = (n: string) => `TAP version 13\n# Subtest: ${n}\nok 1 - ${n}\n1..1\n`;
  const merged = mergeTap([
    { file: "a.test.ts", ok: true, doc: doc("x") },
    { file: "b#.test.ts", ok: false, doc: doc("y") },
  ]);
  const lines = merged.trimEnd().split("\n");
  assert.equal(lines.filter((l) => l.startsWith("TAP version")).length, 1);
  assert.equal(lines.filter((l) => /^1\.\.\d+$/u.test(l)).length, 1);
  assert.equal(lines.at(-1), "1..2");
  assert.ok(lines.includes("ok 1 - a.test.ts"));
  assert.ok(lines.includes("not ok 2 - b_.test.ts"));
  assert.ok(lines.includes("    ok 1 - x"));
  assert.equal(tapOnStdout(["--test-reporter=tap"]), true);
  assert.equal(tapOnStdout(["--test-reporter=tap", "--test-reporter-destination=r.tap"]), false);
});

// ---- issue #1325: reporter resolution, spawn-error visibility, stderr aggregation edge cases ----

test("resolveReporters: relative paths (./, ../, file: URL) resolve against cwd; a missing one names the path", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-rel-"));
  try {
    const sub = join(dir, "sub");
    mkdirSync(join(dir, "reporters"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    const rep = join(dir, "reporters", "rep.mjs");
    writeFileSync(rep, "export default async function* (s) { for await (const _ of s) yield ''; }\n");
    assert.equal(resolveReporters(["--test-reporter=./reporters/rep.mjs"], dir).get("./reporters/rep.mjs"), rep);
    assert.equal(resolveReporters(["--test-reporter", "../reporters/rep.mjs"], sub).get("../reporters/rep.mjs"), rep);
    assert.equal(resolveReporters([`--test-reporter=${rep}`], sub).get(rep), rep);
    const url = pathToFileURL(rep).href;
    assert.equal(resolveReporters([`--test-reporter=${url}`], sub).get(url), rep);
    assert.throws(() => resolveReporters(["--test-reporter=../reporters/gone.mjs"], sub), (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /module not found/);
      assert.ok(e.message.includes(join(dir, "reporters", "gone.mjs")), e.message);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveReporters: package names (CJS main, scoped, subpath) resolve from an ancestor node_modules", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "run-unit-tests-pkg-")));
  try {
    const cjs = join(dir, "node_modules", "cjs-rep");
    mkdirSync(cjs, { recursive: true });
    writeFileSync(join(cjs, "package.json"), JSON.stringify({ name: "cjs-rep", main: "main.js" }));
    writeFileSync(join(cjs, "main.js"), "module.exports = async function* (s) { for await (const _ of s) yield ''; };\n");
    const scoped = join(dir, "node_modules", "@acme", "rep");
    mkdirSync(join(scoped, "lib"), { recursive: true });
    writeFileSync(join(scoped, "package.json"), JSON.stringify({ name: "@acme/rep", main: "index.js" }));
    writeFileSync(join(scoped, "index.js"), "module.exports = () => {};\n");
    writeFileSync(join(scoped, "lib", "tap.js"), "module.exports = () => {};\n");
    const sub = join(dir, "x", "y");
    mkdirSync(sub, { recursive: true });
    const got = resolveReporters(["--test-reporter=cjs-rep", "--test-reporter=@acme/rep", "--test-reporter=@acme/rep/lib/tap.js"], sub);
    assert.equal(got.get("cjs-rep"), join(cjs, "main.js"));
    assert.equal(got.get("@acme/rep"), join(scoped, "index.js"));
    assert.equal(got.get("@acme/rep/lib/tap.js"), join(scoped, "lib", "tap.js"));
    assert.throws(() => resolveReporters(["--test-reporter=@acme/missing"], sub), /"@acme\/missing": cannot resolve reporter module/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relative-path reporter is actually used by every child (end to end through the runner)", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-rel-e2e-"));
  try {
    writeFileSync(
      join(dir, "rep.mjs"),
      "export default async function* (s) { for await (const e of s) if (e.type === 'test:pass') yield `CUSTOM-PASS ${e.data.name}\\n`; }\n",
    );
    writeFileSync(join(dir, "a.test.ts"), 'import { test } from "node:test";\ntest("alpha", () => {});\n');
    writeFileSync(join(dir, "b.test.ts"), 'import { test } from "node:test";\ntest("beta", () => {});\n');
    const r = spawnSync(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "run-unit-tests.ts"), "--test-reporter=./rep.mjs", "a.test.ts", "b.test.ts"], {
      cwd: dir,
      encoding: "utf8",
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("NODE_TEST_"))),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CUSTOM-PASS alpha/u);
    assert.match(r.stdout, /CUSTOM-PASS beta/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a spawn failure with ENOENT is a failed file carrying the error text", async () => {
  const r = await runFile("x.test.ts", 5000, "/nonexistent/node-binary");
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1);
  assert.match(r.output, /spawn error: .*ENOENT/u);
  assert.match(r.output, /\/nonexistent\/node-binary/u);
  assert.equal(activeChildren.size, 0);
});

test("a spawn failure with EACCES (non-executable binary) is a failed file carrying the error text", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("EACCES is not raised on Windows or for root");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-eacces-"));
  try {
    const bin = join(dir, "not-executable");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o644);
    const r = await runFile("x.test.ts", 5000, bin);
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 1);
    assert.match(r.output, /spawn error: .*EACCES/u);
    assert.equal(activeChildren.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stderr reports from several concurrent workers are aggregated per file, never interleaved", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-stderr-"));
  try {
    const files = ["a", "b", "c", "d"].map((n) => {
      const body = Array.from({ length: 40 }, (_, k) => `test("${n}-case-${k}", async () => { await new Promise((r) => setTimeout(r, ${k % 3})); });`).join("\n");
      writeFileSync(join(dir, `${n}.test.ts`), `import { test } from "node:test";\n${body}\n`);
      return `${n}.test.ts`;
    });
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(import.meta.dirname, "run-unit-tests.ts"), "--test-concurrency=4", "--test-reporter=tap", "--test-reporter-destination=stderr", ...files],
      { cwd: dir, encoding: "utf8", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("NODE_TEST_"))) },
    );
    assert.equal(r.status, 0, r.stderr);
    const names = [...r.stderr.matchAll(/^ok \d+ - ([a-d])-case-(\d+)$/gmu)].map((m) => `${m[1]}-${m[2]}`);
    assert.equal(names.length, 160, r.stderr);
    for (const n of ["a", "b", "c", "d"]) {
      const idx = names.flatMap((x, i) => (x.startsWith(`${n}-`) ? [i] : []));
      assert.equal(idx.length, 40, `${n}: every report line present exactly once`);
      assert.equal((idx.at(-1) ?? 0) - (idx[0] ?? 0), 39, `${n}: report is one contiguous block`);
      const ids = idx.map((i) => names[i]).sort();
      const expected = Array.from({ length: 40 }, (_, k) => `${n}-${k}`).sort();
      assert.deepEqual(ids, expected, `${n}: every case id 0..39 reported exactly once`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runFile forces the in-process GitHub client off even when the parent env enables it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unit-tests-"));
  const prev = process.env.NANO_PR_GITHUB_HTTP_CLIENT;
  try {
    const file = join(dir, "env.test.ts");
    writeFileSync(file, 'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("env", () => assert.equal(process.env.NANO_PR_GITHUB_HTTP_CLIENT, "off"));\n');
    process.env.NANO_PR_GITHUB_HTTP_CLIENT = "on";
    const r = await runFile(file, 60000);
    assert.equal(r.code, 0, r.output);
  } finally {
    if (prev === undefined) delete process.env.NANO_PR_GITHUB_HTTP_CLIENT;
    else process.env.NANO_PR_GITHUB_HTTP_CLIENT = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slowFileWarnings names only files over the threshold, slowest first, as annotations in CI (#2107)", () => {
  const results = [
    { file: "a.test.ts", ms: 1000 },
    { file: "b.test.ts", ms: 61000 },
    { file: "c.test.ts", ms: 200000 },
    { file: "d.test.ts", ms: DEFAULT_FILE_WARN_MS },
  ];
  const local = slowFileWarnings(results, DEFAULT_FILE_WARN_MS, false);
  assert.equal(local.length, 2, "only files strictly over the threshold warn");
  assert.match(local[0] ?? "", /^WARNING c\.test\.ts took 200\.0s, over the 60s/);
  assert.match(local[1] ?? "", /^WARNING b\.test\.ts took 61\.0s/);
  const ci = slowFileWarnings(results, DEFAULT_FILE_WARN_MS, true);
  assert.match(ci[0] ?? "", /^::warning file=c\.test\.ts,title=Slow test file::c\.test\.ts took 200\.0s/);
  assert.deepEqual(slowFileWarnings(results, 300000, false), []);
});

test("slowFileWarnings escapes annotation properties and message so a comma in a path cannot split it (#2107)", () => {
  const [w] = slowFileWarnings([{ file: "app/parser,legacy%:x.test.ts", ms: 200000 }], DEFAULT_FILE_WARN_MS, true);
  assert.match(w ?? "", /^::warning file=app\/parser%2Clegacy%25%3Ax\.test\.ts,title=Slow test file::app\/parser,legacy%25:x\.test\.ts took/);
  assert.equal(escapeCommandData("a%\r\nb"), "a%25%0D%0Ab");
  assert.equal(escapeCommandProperty("a,b:c"), "a%2Cb%3Ac");
});
