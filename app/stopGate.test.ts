import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.match(String(r.friction), /not runnable/);
  const t = runStopGate({ workspace: ws, statePath: `${state}2`, exec: () => ({ status: null, output: "", error: "timed out" }) });
  assert.equal(t.exitCode, 0);
  assert.equal(t.outcome, "skipped");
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
