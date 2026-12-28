import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { parseArgs } from "../scripts/stop-gate.ts";
import { agentNodeRepoEnvelope, repoEnvelopeVars } from "./repoEnvelope.ts";
import {
  applyStopGatePrompt,
  defaultExec,
  isStopGatedJobType,
  resolveCheckCommand,
  runStopGate,
  STOP_GATE_PROMPT_LINE,
  STOP_GATED_TASKS,
  stopGateResultFields,
  stopGateSettingFor,
  tailOutput,
} from "./stopGate.ts";

const CLI = new URL("../scripts/stop-gate.ts", import.meta.url).pathname;

function workspace(script: string | null): { ws: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "stop-gate-"));
  const ws = join(root, "ws");
  mkdirSync(join(ws, "scripts"), { recursive: true });
  if (script !== null) writeFileSync(join(ws, "scripts/check.sh"), script);
  return { ws, state: join(root, "state.json") };
}

function cli(ws: string, state: string): { status: number | null; stderr: string } {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", CLI, "--workspace", ws, "--state", state], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}

test("a broken workspace is sent back (exit 2) with the failure tail, then passes (exit 0) once fixed", () => {
  const { ws, state } = workspace("echo 'lint: src/a.ts unused variable'\nexit 1\n");
  const bad = cli(ws, state);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unused variable/);
  assert.match(bad.stderr, /attempt 1\/3/);
  writeFileSync(join(ws, "scripts/check.sh"), "exit 0\n");
  const good = cli(ws, state);
  assert.equal(good.status, 0);
});

test("bounded: after 3 failed attempts the agent may finish with stopGate: exhausted", () => {
  const { ws, state } = workspace("echo boom\nexit 1\n");
  const runs = [1, 2, 3, 4].map(() => runStopGate({ workspace: ws, statePath: state }));
  assert.deepEqual(
    runs.map((r) => r.exitCode),
    [2, 2, 0, 0],
  );
  assert.equal(runs[2].outcome, "exhausted");
  const fields = stopGateResultFields(runs[3].state);
  assert.equal(fields.stopGate, "exhausted");
  assert.equal(fields.stopGateAttempts, 3);
  assert.match(String(fields.stopGateSummary), /boom/);
});

test("infra errors (command not found, timeout) skip — never block — and report friction", () => {
  const { ws, state } = workspace("definitely-not-a-command-xyz\n");
  const r = runStopGate({ workspace: ws, statePath: state });
  assert.equal(r.exitCode, 0);
  assert.equal(r.outcome, "skipped");
  assert.match(String(r.friction), /script exists but a command inside it is not runnable \(exit 127\).*definitely-not-a-command-xyz: command not found/);
  const t = runStopGate({ workspace: ws, statePath: `${state}2`, exec: () => ({ status: null, output: "", error: "timed out" }) });
  assert.equal(t.exitCode, 0);
  assert.equal(t.outcome, "skipped");
});

test("a timeout names the step that was running", () => {
  const { ws, state } = workspace('echo "check.sh: step: lint" >&2\necho "check.sh: step: unit tests (3 files)" >&2\nexec sleep 30\n');
  const r = runStopGate({ workspace: ws, statePath: state, timeoutMs: 2000 });
  assert.equal(r.outcome, "skipped");
  assert.match(String(r.friction), /timed out after 2000ms during step: unit tests \(3 files\)$/);
});

test("a 127 names the first `not found` line, and a missing setting command is not blamed on a repo script", () => {
  const { ws, state } = workspace(null);
  const output = "ls: x: No such file or directory\nsh: 1: biome: not found\nsh: 1: tsc: not found\n";
  const setting = runStopGate({ workspace: ws, statePath: state, setting: "nope", exec: () => ({ status: 127, output }) });
  assert.match(String(setting.friction), /`nope` — check command not runnable \(exit 127\): sh: 1: biome: not found$/);
  writeFileSync(join(ws, "scripts/check.sh"), "exit 0\n");
  const script = runStopGate({ workspace: ws, statePath: state, exec: () => ({ status: 126, output: "" }) });
  assert.match(String(script.friction), /`bash scripts\/check.sh` — the script exists but a command inside it is not runnable \(exit 126\)/);
});

/** Run this repo's real check.sh in a bare checkout, with a stub `npm` whose `ci` runs `ciBody`. Its
 * `run` behaves like npm without the tool: `sh: biome: not found`, exit 127. */
function runCheckScript(ciBody: string, installed = false): { status: number | null; stderr: string; calls: string[]; ws: string } {
  const { ws } = workspace(null);
  copyFileSync("scripts/check.sh", join(ws, "scripts/check.sh"));
  const install = "mkdir -p node_modules/.bin; for t in biome tsc urban; do : > node_modules/.bin/$t; chmod +x node_modules/.bin/$t; done";
  if (installed) spawnSync("bash", ["-c", install], { cwd: ws });
  const bin = join(ws, "..", "bin");
  mkdirSync(bin);
  const log = join(bin, "calls.log");
  writeFileSync(
    join(bin, "npm"),
    `#!/usr/bin/env bash
echo "$*" >> "${log}"
install() { ${install}; }
if [[ "$1" == ci ]]; then ${ciBody}; exit; fi
[[ -x node_modules/.bin/biome ]] || { echo "sh: 1: biome: not found" >&2; exit 127; }
`,
  );
  chmodSync(join(bin, "npm"), 0o755);
  const r = spawnSync("bash", ["scripts/check.sh"], { cwd: ws, encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
  return { status: r.status, stderr: r.stderr, calls: readFileSync(log, "utf8").trim().split("\n"), ws };
}

test("check.sh without node_modules installs the locked dependencies, then runs the checks", () => {
  const r = runCheckScript("install");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.calls[0], /^ci /);
  assert.ok(r.calls.some((c) => c.includes("lint")));
  assert.ok(existsSync(join(r.ws, "node_modules/.bin/biome")));
});

test("check.sh with dependencies present does not reinstall", () => {
  const r = runCheckScript("exit 1", true);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.calls.some((c) => c.startsWith("ci")));
});

test("check.sh never exits 127: a failed install or a still-missing tool is a clear exit 2", () => {
  for (const ci of ["exit 1", "exit 127", "exit 0"]) {
    const r = runCheckScript(ci);
    assert.equal(r.status, 2, `npm ci: ${ci}`);
    assert.match(r.stderr, /run `npm ci` and retry/);
  }
});

test("check.sh needs no bash 4 builtin (stock macOS bash is 3.2) and still selects the affected tests", () => {
  const { ws } = workspace(null);
  copyFileSync("scripts/check.sh", join(ws, "scripts/check.sh"));
  for (const f of ["select-tests.ts", "entryPoint.ts"]) copyFileSync(`scripts/${f}`, join(ws, "scripts", f));
  const root = join(ws, "..");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "npm"), 0o755);
  // Make any bash behave like 3.2 here: the builtins it lacks are "command not found".
  writeFileSync(join(root, "bash32.sh"), "enable -n mapfile readarray 2>/dev/null || true\n");
  mkdirSync(join(ws, "node_modules/.bin"), { recursive: true });
  for (const t of ["biome", "tsc", "urban"]) writeFileSync(join(ws, "node_modules/.bin", t), "", { mode: 0o755 });
  writeFileSync(join(ws, ".gitignore"), "node_modules\n");
  writeFileSync(join(ws, "scripts/run-unit-tests.ts"), 'console.log(`selected:${process.argv.slice(2).join(",")}`);\n');
  writeFileSync(join(ws, "a b.ts"), "");
  writeFileSync(join(ws, "a b.test.ts"), "");
  writeFileSync(join(ws, "importer.test.ts"), '// "./a b.ts"\n');
  writeFileSync(join(ws, "unrelated.test.ts"), "");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: ws, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");
  const check = () =>
    spawnSync("bash", ["scripts/check.sh"], {
      cwd: ws,
      encoding: "utf8",
      env: { ...process.env, CHECK_BASE: "HEAD", BASH_ENV: join(root, "bash32.sh"), PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
  const clean = check();
  assert.equal(clean.status, 0, clean.stderr);
  assert.doesNotMatch(clean.stdout, /selected:/);
  writeFileSync(join(ws, "a b.ts"), "export {};\n");
  const changed = check();
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /^selected:a b\.test\.ts,importer\.test\.ts$/m);
  // A broken selector fails the check: it must never read as "no affected tests".
  writeFileSync(join(ws, "scripts/select-tests.ts"), "process.exit(1);\n");
  assert.notEqual(check().status, 0);
});

test("check command derivation: repo script wins, then the setting, then no gate", () => {
  const { ws, state } = workspace(null);
  assert.equal(resolveCheckCommand(ws, null), null);
  assert.equal(runStopGate({ workspace: ws, statePath: state }).outcome, "no-gate");
  assert.deepEqual(resolveCheckCommand(ws, "npm run lint"), { source: "setting", command: "npm run lint" });
  writeFileSync(join(ws, "scripts/check.sh"), "exit 0\n");
  assert.equal(resolveCheckCommand(ws, "npm run lint")?.source, "repo-script");
  assert.equal(stopGateSettingFor("o/r", '{"O/R":"make check"}'), "make check");
  assert.equal(stopGateSettingFor("o/r", "not json"), null);
});

test("tail is capped to 80 lines and 8 KB", () => {
  const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  const t = tailOutput(text);
  assert.equal(t.split("\n").length, 80);
  assert.ok(t.endsWith("line 199"));
  assert.ok(Buffer.byteLength(tailOutput("x".repeat(20000))) <= 8192);
});

test("only code-changing agent job types are gated (the real BPMN job types)", () => {
  for (const t of ["senior:feature", "senior:pr-review", "senior:fix-ci", "senior:rebase"]) assert.ok(isStopGatedJobType(t));
  for (const t of ["senior:adversarial-review", "senior:closer-look-assess", "senior:triage", "senior:plan"]) assert.ok(!isStopGatedJobType(t));
});

test("every gated job type is a real job type in the process models", () => {
  const types = new Set<string>();
  for (const f of readdirSync("resources/processes")) {
    for (const m of readFileSync(join("resources/processes", f), "utf8").matchAll(/type="([a-z]+:[a-z-]+)"/g)) types.add(m[1].split(":")[1]);
  }
  for (const t of STOP_GATED_TASKS) assert.ok(types.has(t), `gated task ${t} has no job type in resources/processes`);
});

test("every dispatch envelope carries the gate: PR paths, the epic seed (no branchCreate) and delivery-graph cells", () => {
  const gated = (env: Record<string, unknown>): boolean => {
    const ns = env["io.nanobpm.agentTask"];
    return ns !== null && typeof ns === "object" && "stopGate" in ns;
  };
  assert.ok(gated(repoEnvelopeVars("o/r", "main", null, null, "feat/x")));
  assert.ok(gated(repoEnvelopeVars("o/r", "main")), "epic seed (startPlan) omits branchCreate yet its implement-cells are gated");
  assert.ok(gated(agentNodeRepoEnvelope("o/r", "main", "feat/n")));
  assert.ok(gated(agentNodeRepoEnvelope("o/r", null)));
});

test("a compound check command's stderr from an EARLY command reaches the agent", () => {
  const ws = mkdtempSync(join(tmpdir(), "sg-"));
  try {
    const r = defaultExec("echo early-diag >&2 && false && echo never", ws, 10_000);
    assert.notEqual(r.status, 0);
    assert.match(r.output, /early-diag/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("a state-persistence failure degrades to a non-blocking skip, never a throw", () => {
  const ws = mkdtempSync(join(tmpdir(), "sg-"));
  try {
    for (const status of [0, 1]) {
      const r = runStopGate({
        workspace: ws,
        statePath: join(ws, "missing-dir", "state.json"),
        setting: "true",
        exec: () => ({ status, output: "x" }),
      });
      assert.equal(r.exitCode, 0);
      assert.equal(r.outcome, "skipped");
      assert.ok(r.friction);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("the CLI has no shared default state path", () => {
  assert.equal(parseArgs(["--workspace", "/tmp/job-a"]).statePath, null);
  assert.equal(parseArgs(["--workspace", "/tmp/job-a", "--state", "/s/a.json"]).statePath, "/s/a.json");
});

test("the gate line is materialised into exactly the gated prompts", () => {
  assert.match(applyStopGatePrompt("feature.md", "# x\n"), new RegExp(STOP_GATE_PROMPT_LINE.slice(0, 30).replace(/\*/g, "\\*")));
  assert.equal(applyStopGatePrompt("triage.md", "# x\n"), "# x\n");
});
