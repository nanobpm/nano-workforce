/**
 * Unit-suite runner with a PER-FILE wall-clock timeout (issue #1255).
 *
 * `node --test` alone has only a per-TEST timeout: a file that never exits (an open handle, a
 * real poll/socket wait at module scope) stalls the whole suite with no name attached. This
 * runner spawns one `node --test` child per file (the same process isolation `node --test` uses),
 * kills any file that exceeds the budget, and reports it BY NAME — so one hanging file fails fast
 * instead of eating a sandbox's 30-minute budget. It also prints the slowest files.
 *
 * Usage: node --experimental-strip-types scripts/run-unit-tests.ts [--node-test-flag ...] [file ...]
 *   Args starting with `--` (e.g. `--test-name-pattern=X`) are forwarded to every `node --test`
 *   child; the rest are files (none → discover every test file).
 *   TEST_FILE_TIMEOUT_MS  per-file budget (default 300000 = 5 min)
 *   TEST_FILE_WARN_MS     slow-file warning threshold (default 60000 = 1 min): a file over it is named in a
 *                         warning (a GitHub Actions `::warning` annotation in CI) so it is split before it
 *                         nears the timeout on a slower host (issue #2107). Advisory: timing never fails a run.
 *   TEST_CONCURRENCY      parallel files (default: available CPUs); `--test-concurrency=N` overrides it
 *   When a reporter writes to stdout, runner logs go to stderr; junit-on-stdout is merged into ONE document
 *   `--test-reporter-destination=out.xml` writes one report per file (`out.<file-tag>.xml`)
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntryPoint } from "./entryPoint.ts";

/** Parse a positive-integer env knob; an unset value takes the default, an invalid one THROWS (fail closed). */
export function positiveIntEnv(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

/**
 * Filter a `git ls-files` listing to runnable test paths. `--cached` still lists a file deleted from
 * the working tree until the deletion is staged, so a path must also EXIST on disk.
 */
export function filterDiscovered(listing: string, exists: (f: string) => boolean = existsSync): string[] {
  return listing.split("\n").filter((f) => f.length > 0 && !f.startsWith("node_modules/") && exists(f));
}

/** `node --test` flags whose value may be the NEXT argv entry (`--test-name-pattern X`). */
const VALUE_FLAGS = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-timeout",
  "--import",
  "--require",
  "--conditions",
]);

/**
 * Flags whose meaning is SUITE-level and silently breaks when forwarded to each single-file child.
 * Rejected loudly rather than forwarded.
 */
const SUITE_LEVEL_FLAGS = new Map<string, string>([
  ["--test-shard", "shard 2/2 of one file runs nothing yet passes; shard the file list instead"],
]);

/** Split runner argv into flags forwarded to each `node --test` child and the explicit file list. */
export function splitArgs(argv: readonly string[]): { flags: string[]; files: string[] } {
  const flags: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;
    if (a.startsWith("--")) {
      const name = a.split("=", 1)[0] ?? a;
      const why = SUITE_LEVEL_FLAGS.get(name);
      if (why !== undefined) throw new Error(`${name} is not supported by the per-file runner: ${why}`);
      flags.push(a);
      const next = argv[i + 1];
      if (!a.includes("=") && VALUE_FLAGS.has(a) && next !== undefined) {
        flags.push(next);
        i++;
      }
    } else files.push(a);
  }
  return { flags, files };
}

/** Read the LAST value of a forwarded flag (`--f=v` or `--f v`), or undefined. */
function flagValue(flags: readonly string[], name: string): string | undefined {
  let v: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (a === name) v = flags[i + 1];
    else if (a?.startsWith(`${name}=`)) v = a.slice(name.length + 1);
  }
  return v;
}

/**
 * The outer file-queue width, by strict precedence CLI > env > config > default (issue #1261): an
 * explicit `--test-concurrency=N` (also forwarded to each child) WINS outright, then TEST_CONCURRENCY,
 * then a config value, then the default (CPUs). A higher layer is never overridden by a lower one.
 */
export function resolveConcurrency(
  flags: readonly string[],
  env: string | undefined,
  config: number | undefined,
  fallback: number,
): number {
  const cli = flagValue(flags, "--test-concurrency");
  if (cli !== undefined) return positiveIntEnv("--test-concurrency", cli, fallback);
  if (env !== undefined && env.trim() !== "") return positiveIntEnv("TEST_CONCURRENCY", env, fallback);
  if (config !== undefined) return positiveIntEnv("config concurrency", String(config), fallback);
  return fallback;
}

/** Reporters built into `node --test`; anything else is a module specifier resolved from cwd. */
const BUILTIN_REPORTERS = new Set(["spec", "tap", "dot", "junit", "lcov"]);

/** Every value of a (possibly repeated) forwarded flag, in order. */
function flagValues(flags: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (a === name && flags[i + 1] !== undefined) out.push(flags[i + 1] ?? "");
    else if (a?.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
  }
  return out;
}

/**
 * Resolve every configured `--test-reporter` up front (relative to `cwd`, as the children do) and
 * THROW a clear error naming a missing one — instead of every child failing with a cryptic
 * module-not-found buried in its output. Returns the resolved path per custom reporter.
 */
export function resolveReporters(flags: readonly string[], cwd: string = process.cwd()): Map<string, string> {
  const out = new Map<string, string>();
  const req = createRequire(pathToFileURL(join(cwd, "noop.js")).href);
  for (const r of flagValues(flags, "--test-reporter")) {
    if (BUILTIN_REPORTERS.has(r)) continue;
    const abs = r.startsWith("file:") ? fileURLToPath(r) : isAbsolute(r) || r.startsWith(".") ? resolve(cwd, r) : undefined;
    if (abs !== undefined) {
      if (!existsSync(abs)) throw new Error(`--test-reporter ${JSON.stringify(r)}: module not found at ${abs}`);
      out.set(r, abs);
      continue;
    }
    try {
      out.set(r, req.resolve(r));
    } catch {
      // `require.resolve` uses CJS conditions; node --test loads reporters via ESM `import`, so an
      // import-only `exports` package is valid. Fall back to locating the package directory.
      const pkgDir = findPackageDir(r, cwd);
      if (pkgDir !== undefined) {
        out.set(r, pkgDir);
        continue;
      }
      throw new Error(`--test-reporter ${JSON.stringify(r)}: cannot resolve reporter module from ${cwd}`);
    }
  }
  return out;
}

/** Bare specifier → package name (`@scope/pkg/sub` → `@scope/pkg`). */
function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? spec);
}

/** Walk up from `cwd` for `node_modules/<pkg>/package.json` (ESM-agnostic existence check). */
export function findPackageDir(spec: string, cwd: string): string | undefined {
  const name = packageName(spec);
  let dir = resolve(cwd);
  for (;;) {
    const cand = join(dir, "node_modules", name);
    if (existsSync(join(cand, "package.json"))) return cand;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Whether some reporter writes to STDOUT — an explicit `stdout` destination, or a reporter left
 * unpaired (node defaults it to stdout). When true, the runner's own logs/progress go to stderr so
 * the stdout stream carries ONLY reporter output.
 */
export function reporterOwnsStdout(flags: readonly string[]): boolean {
  const reporters = flagValues(flags, "--test-reporter");
  const dests = flagValues(flags, "--test-reporter-destination");
  if (dests.includes("stdout")) return true;
  return reporters.length > dests.length;
}

/** Whether the junit reporter's output lands on stdout (so per-file documents must be merged into one). */
export function junitOnStdout(flags: readonly string[]): boolean {
  return reporterOnStdout(flags, "junit");
}

/** Whether the tap reporter's output lands on stdout (so per-file TAP documents must be merged into one). */
export function tapOnStdout(flags: readonly string[]): boolean {
  return reporterOnStdout(flags, "tap");
}

function reporterOnStdout(flags: readonly string[], name: string): boolean {
  const reporters = flagValues(flags, "--test-reporter");
  const dests = flagValues(flags, "--test-reporter-destination");
  return reporters.some((r, i) => r === name && (dests[i] ?? "stdout") === "stdout");
}

/**
 * Merge per-file TAP documents into ONE valid TAP stream: each child's document (with its own
 * restarted numbering and `1..N` plan) becomes an indented subtest under one outer plan, so TAP
 * consumers see a single report. The outer `ok`/`not ok` line reflects the file's pass/fail.
 */
export function mergeTap(results: readonly { file: string; ok: boolean; doc: string }[]): string {
  const out = ["TAP version 13"];
  results.forEach((r, i) => {
    const name = r.file.replace(/[#\\\n\r]/gu, "_");
    out.push(`# Subtest: ${name}`);
    for (const line of r.doc.split(/\r?\n/u)) {
      if (line.length === 0 || /^TAP version \d+$/u.test(line)) continue;
      out.push(`    ${line}`);
    }
    out.push(`${r.ok ? "ok" : "not ok"} ${i + 1} - ${name}`);
  });
  out.push(`1..${results.length}`);
  return `${out.join("\n")}\n`;
}

/**
 * Merge per-file junit documents into ONE well-formed `<testsuites>` document (concatenating several
 * `<?xml?>` documents on one stream is not valid XML). A document without a `<testsuites>` root
 * (e.g. a killed child's truncated output) is dropped.
 */
export function mergeJunit(docs: readonly string[]): string {
  const inner: string[] = [];
  for (const d of docs) {
    const m = /<testsuites>([\s\S]*)<\/testsuites>/u.exec(d);
    if (m?.[1] !== undefined) inner.push(m[1].replace(/^\n+|\n+$/gu, ""));
  }
  return `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${inner.filter((x) => x.length > 0).join("\n")}\n</testsuites>\n`;
}

/**
 * A filesystem-safe, INJECTIVE tag for a test file path: `_` is the escape char (`_` → `__`,
 * `/` → `_s`, `.` → `_d`, any other unsafe char → `_x<hex codepoint>_`), so two distinct paths can
 * never share a tag (e.g. `a/b.test.ts` → `a_sb_dtest_dts` vs `a_b.test.ts` → `a__b_dtest_dts`). The tag
 * contains NO dot, so the inserted `.<tag>` segment is unambiguous (no destination/file pair collides)
 * and a generated report can never end in `.test.ts` and be rediscovered as a test.
 */
export const MAX_TAG_LENGTH = 80;

export function fileTag(file: string): string {
  const full = file.replace(/^\.\/+/, "").replace(/[^A-Za-z0-9-]/gu, (c) => {
    if (c === "_") return "__";
    if (c === ".") return "_d";
    if (c === "/") return "_s";
    return `_x${(c.codePointAt(0) ?? 0).toString(16)}_`;
  });
  if (full.length <= MAX_TAG_LENGTH) return full;
  // Bounded (ENAMETOOLONG-safe): keep a readable tail + a sha256 of the FULL tag. `_h` never occurs
  // in an escaped tag (`_` is only ever followed by `_`, `d`, `s`, `x`), so bounded tags can't alias
  // short ones, and the hash keeps distinct long paths distinct.
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 32);
  return `${full.slice(full.length - (MAX_TAG_LENGTH - 34)).replace(/^_+/u, "")}_h${hash}`;
}

/**
 * Rewrite every file `--test-reporter-destination` to a PER-FILE path (`<dest>.<file-tag>` before the
 * extension) so children never overwrite one shared report (issue #1261). `stdout`/`stderr` are kept.
 */
export function perFileFlags(flags: readonly string[], file: string): string[] {
  const rewrite = (dest: string): string => {
    if (dest === "stdout" || dest === "stderr") return dest;
    const slash = Math.max(dest.lastIndexOf("/"), dest.lastIndexOf("\\"));
    const dot = dest.lastIndexOf(".");
    const tag = fileTag(file);
    return dot > slash + 1 ? `${dest.slice(0, dot)}.${tag}${dest.slice(dot)}` : `${dest}.${tag}`;
  };
  const out: string[] = [];
  const name = "--test-reporter-destination";
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (a === undefined) continue;
    if (a === name && flags[i + 1] !== undefined) {
      out.push(a, rewrite(flags[i + 1] ?? ""));
      i++;
    } else if (a.startsWith(`${name}=`)) out.push(`${name}=${rewrite(a.slice(name.length + 1))}`);
    else out.push(a);
  }
  return out;
}

/** The console streams (`stdout`/`stderr`) a caller explicitly requested as reporter destinations. */
export function consoleDestinations(flags: readonly string[]): Set<"stdout" | "stderr"> {
  const out = new Set<"stdout" | "stderr">();
  const name = "--test-reporter-destination";
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    const v = a === name ? flags[i + 1] : a?.startsWith(`${name}=`) ? a.slice(name.length + 1) : undefined;
    if (v === "stdout" || v === "stderr") out.add(v);
  }
  return out;
}

/** The default file set: every tracked or untracked-but-not-ignored `*.test.ts` present in the working tree. */
function discover(): string[] {
  return filterDiscovered(
    execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "*.test.ts"], { encoding: "utf8" }),
  );
}

/** GitHub Actions workflow-command escaping for a message (`data`) value. */
export function escapeCommandData(v: string): string {
  return v.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** GitHub Actions workflow-command escaping for a property value (also `:` and `,`, the property separators). */
export function escapeCommandProperty(v: string): string {
  return escapeCommandData(v).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/** Default slow-file warning threshold: a fifth of the per-file timeout (issue #2107). */
export const DEFAULT_FILE_WARN_MS = 60000;

/**
 * Warning lines for every file slower than `warnMs`, slowest first (issue #2107). A passing file that
 * creeps toward the per-file timeout on a fast host times out on a loaded worker host, so it is named
 * early. In GitHub Actions each line is an `::warning` annotation so it shows on the run summary.
 */
export function slowFileWarnings(results: readonly Pick<FileResult, "file" | "ms">[], warnMs: number, githubActions: boolean): string[] {
  return [...results]
    .filter((r) => r.ms > warnMs)
    .sort((a, b) => b.ms - a.ms)
    .map((r) => {
      const msg = `${r.file} took ${(r.ms / 1000).toFixed(1)}s, over the ${(warnMs / 1000).toFixed(0)}s slow-file threshold (TEST_FILE_WARN_MS): split it or share its fixtures before it nears the per-file timeout`;
      return githubActions ? `::warning file=${escapeCommandProperty(r.file)},title=Slow test file::${escapeCommandData(msg)}` : `WARNING ${msg}`;
    });
}

export interface FileResult {
  file: string;
  ms: number;
  code: number | null;
  timedOut: boolean;
  /** Combined stdout+stderr, in arrival order (printed for a failed file). */
  output: string;
  stdout: string;
  stderr: string;
}

/** Process groups of in-flight workers, killed if the runner itself is interrupted. */
export const activeChildren = new Set<number>();

function killGroup(pid: number): void {
  try {
    if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
    else process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/** Kill every in-flight worker group (detached workers would otherwise outlive an interrupted runner). */
export function killActiveChildren(): void {
  for (const pid of activeChildren) killGroup(pid);
  activeChildren.clear();
}

/**
 * Run one file under a wall-clock budget. `node --test` runs the file in a GRANDCHILD that inherits
 * our pipes, so the child is spawned as its own process-group leader and the WHOLE group is killed on
 * timeout; we also resolve on 'exit' after a timeout so a surviving pipe holder can never hang us.
 */
export function runFile(
  file: string,
  fileTimeoutMs: number,
  execPath: string = process.execPath,
  flags: readonly string[] = [],
): Promise<FileResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(execPath, ["--experimental-strip-types", "--test", ...flags, file], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      // Drop a parent test runner's NODE_TEST_* context so the child is a standalone `node --test` run.
      // The in-process GitHub client (issue #1858) stays off by default in tests so a gh-transport test can
      // never read a developer's real token via `gh auth token` and reach the live API; its own tests opt in.
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("NODE_TEST_"))), NANO_PR_GITHUB_HTTP_CLIENT: "off" },
    });
    let settled = false;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.pid !== undefined) activeChildren.delete(child.pid);
      resolve({ file, ms: Date.now() - started, code: code ?? (timedOut ? null : 1), timedOut, output, stdout, stderr });
    };
    let output = "";
    let stdout = "";
    let stderr = "";
    if (child.pid !== undefined) activeChildren.add(child.pid);
    // A spawn failure (ENOENT/EAGAIN/EMFILE) is an async 'error' event: report it as a failed file.
    child.on("error", (err) => {
      output += `spawn error: ${err.message}\n`;
      finish(null);
    });
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      output += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
      output += d.toString();
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killGroup(child.pid);
      else child.kill("SIGKILL");
    }, fileTimeoutMs);
    child.on("exit", (code) => {
      if (timedOut) finish(code);
    });
    child.on("close", (code) => finish(code));
  });
}

async function main(): Promise<void> {
  const fileTimeoutMs = positiveIntEnv("TEST_FILE_TIMEOUT_MS", process.env.TEST_FILE_TIMEOUT_MS, 300000);
  const fileWarnMs = positiveIntEnv("TEST_FILE_WARN_MS", process.env.TEST_FILE_WARN_MS, DEFAULT_FILE_WARN_MS);
  const { flags, files: explicit } = splitArgs(process.argv.slice(2));
  const concurrency = resolveConcurrency(flags, process.env.TEST_CONCURRENCY, undefined, availableParallelism());
  resolveReporters(flags);
  const consoleDests = consoleDestinations(flags);
  // Reporter output owns stdout → every runner log goes to stderr so stdout stays parseable.
  const ownsStdout = reporterOwnsStdout(flags);
  const mergeXml = junitOnStdout(flags);
  const mergeTapOut = !mergeXml && tapOnStdout(flags);
  const log = (s: string): void => {
    (ownsStdout ? process.stderr : process.stdout).write(s);
  };
  const files = explicit.length > 0 ? explicit : discover();
  const queue = [...files];
  const results: FileResult[] = [];
  const started = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
        const r = await runFile(f, fileTimeoutMs, process.execPath, perFileFlags(flags, f));
        results.push(r);
        const tag = r.timedOut ? "TIMEOUT" : r.code === 0 ? "ok" : "FAIL";
        log(`${tag.padEnd(7)} ${(r.ms / 1000).toFixed(1).padStart(6)}s  ${f}\n`);
      }
    }),
  );
  const failed = results.filter((r) => r.timedOut || r.code !== 0);
  if (ownsStdout) {
    // stdout carries ONLY reporter output — for every file, passing or failing.
    if (mergeXml) process.stdout.write(mergeJunit(results.map((r) => r.stdout)));
    else if (mergeTapOut)
      process.stdout.write(mergeTap(results.map((r) => ({ file: r.file, ok: !r.timedOut && r.code === 0, doc: r.stdout }))));
    else for (const r of results) process.stdout.write(r.stdout);
  }
  // Explicitly requested console reports are forwarded for PASSING files too (failed ones print below).
  for (const r of results) {
    if (r.timedOut || r.code !== 0) continue;
    if (consoleDests.has("stderr")) process.stderr.write(r.stderr);
  }
  for (const r of failed) {
    log(`\n===== ${r.timedOut ? `TIMED OUT after ${fileTimeoutMs}ms` : "FAILED"}: ${r.file}\n${ownsStdout ? r.stderr : r.output}\n`);
  }
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 10);
  log(`\n${results.length} files in ${((Date.now() - started) / 1000).toFixed(0)}s (concurrency ${concurrency}); slowest:\n`);
  for (const r of slowest) log(`  ${(r.ms / 1000).toFixed(1).padStart(6)}s  ${r.file}\n`);
  const warnings = slowFileWarnings(results, fileWarnMs, process.env.GITHUB_ACTIONS === "true");
  if (warnings.length > 0) log(`\n${warnings.join("\n")}\n`);
  if (files.length === 0 || results.length !== files.length) {
    log(`\nran ${results.length} of ${files.length} file(s) — refusing to pass\n`);
    process.exitCode = 1;
  }
  if (failed.length > 0) {
    log(`\n${failed.length} file(s) failed or timed out: ${failed.map((r) => r.file).join(", ")}\n`);
    process.exitCode = 1;
  }
}

if (isEntryPoint(import.meta)) {
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      killActiveChildren();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  }
  try {
    await main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
