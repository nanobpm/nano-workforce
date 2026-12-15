/**
 * Unit-suite runner with a PER-FILE wall-clock timeout (issue #1255).
 *
 * `node --test` alone has only a per-TEST timeout: a file that never exits (an open handle, a
 * real poll/socket wait at module scope) stalls the whole suite with no name attached. This
 * runner spawns one `node --test` child per file (the same process isolation `node --test` uses),
 * kills any file that exceeds the budget, and reports it BY NAME — so one hanging file fails fast
 * instead of eating a sandbox's 30-minute budget. It also prints the slowest files.
 *
 * Usage: node --experimental-strip-types scripts/run-unit-tests.ts [file ...]
 *   TEST_FILE_TIMEOUT_MS  per-file budget (default 300000 = 5 min; the slowest file is ~2.5 min)
 *   TEST_CONCURRENCY      parallel files (default: available CPUs)
 */
import { execFileSync, spawn } from "node:child_process";
import { availableParallelism } from "node:os";

const fileTimeoutMs = Number(process.env.TEST_FILE_TIMEOUT_MS ?? "300000");
const concurrency = Math.max(1, Number(process.env.TEST_CONCURRENCY ?? availableParallelism()));

/** The default file set: every tracked `*.test.ts` (what bare `node --test` discovers). */
function discover(): string[] {
  return execFileSync("git", ["ls-files", "*.test.ts"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => f.length > 0 && !f.startsWith("node_modules/"));
}

interface FileResult {
  file: string;
  ms: number;
  code: number | null;
  timedOut: boolean;
  output: string;
}

function runFile(file: string): Promise<FileResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, ["--experimental-strip-types", "--test", file], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => {
      output += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      output += d.toString();
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, fileTimeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ file, ms: Date.now() - started, code, timedOut, output });
    });
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const files = args.length > 0 ? args : discover();
  const queue = [...files];
  const results: FileResult[] = [];
  const started = Date.now();
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
        const r = await runFile(f);
        results.push(r);
        const tag = r.timedOut ? "TIMEOUT" : r.code === 0 ? "ok" : "FAIL";
        process.stdout.write(`${tag.padEnd(7)} ${(r.ms / 1000).toFixed(1).padStart(6)}s  ${f}\n`);
      }
    }),
  );
  const failed = results.filter((r) => r.timedOut || r.code !== 0);
  for (const r of failed) {
    process.stdout.write(`\n===== ${r.timedOut ? `TIMED OUT after ${fileTimeoutMs}ms` : "FAILED"}: ${r.file}\n${r.output}\n`);
  }
  const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 10);
  process.stdout.write(`\n${results.length} files in ${((Date.now() - started) / 1000).toFixed(0)}s (concurrency ${concurrency}); slowest:\n`);
  for (const r of slowest) process.stdout.write(`  ${(r.ms / 1000).toFixed(1).padStart(6)}s  ${r.file}\n`);
  if (failed.length > 0) {
    process.stdout.write(`\n${failed.length} file(s) failed or timed out: ${failed.map((r) => r.file).join(", ")}\n`);
    process.exitCode = 1;
  }
}

await main();
